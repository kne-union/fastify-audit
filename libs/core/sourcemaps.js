const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { originalPositionFor, sourceContentFor, isIgnored, AnyMap } = require('@jridgewell/trace-mapping');
const { tbl, shortHash } = require('./store');
const { toBuffer } = require('./storage');
const { pathOf, formatStack, VENDOR } = require('../utils/stack');
const { MINUTE, HOUR, DAY, MB, gzip, createId, text, httpError, Lru } = require('../utils/common');

const unzip = promisify(zlib.gunzip);
const DEBUG_ID = /^[0-9a-f-]{8,64}$/i;
const FOREVER = Date.UTC(2099, 11, 31);

const isGz = data => data.length > 2 && data[0] === 0x1f && data[1] === 0x8b;
const safePath = value => (value && /^[\w@.~+/-]{1,500}$/.test(value) && !value.split('/').some(p => p === '..' || p === '.') ? value : null);

// 默认从 <host>/<pkg>/<version>/<file> 识别包名与版本
const defaultResolve = pathname => {
  const parts = pathname.split('/');
  const i = parts.findIndex((p, idx) => idx > 0 && /^v?\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(p));
  if (i < 1 || i === parts.length - 1) return null;
  const pkg = i > 1 && parts[i - 2].startsWith('@') ? `${parts[i - 2]}/${parts[i - 1]}` : parts[i - 1];
  return { package: pkg, version: parts[i], file: parts.slice(i + 1).join('/') };
};

const cleanSource = source => {
  let file = String(source)
    .replace(/^webpack:\/\/[^/]*/, '')
    .replace(/^\.?\//, '');
  file = file.replace(/^(\.\.\/)+/, '');
  return text(file, 500) || text(source, 500);
};

const originOf = url => {
  try {
    return new URL(url).origin;
  } catch (e) {
    return null;
  }
};

const createSourcemaps = ({ options, store, storage, getConfig, warn }) => {
  const conf = options.sourcemap || {};
  const maxBytes = conf.maxBytes || 100 * MB;
  const cacheLimit = conf.cacheBytes || 200 * MB;
  let source = conf.source || null;
  if (typeof source === 'function') source = { load: source };
  if (source && !source.load && !source.adapter && !source.url && !source.debugUrl) {
    warn(new Error('sourcemap.source 需要提供 load、adapter 或 url'), '共享 Source Map 源未启用');
    source = null;
  }
  const origins = source && source.origins ? [].concat(source.origins).map(originOf) : null;

  const uploadStatus = () => {
    const s = storage.status();
    return { enabled: s.enabled, reason: s.enabled ? null : s.reason };
  };
  const status = () => {
    const up = uploadStatus();
    return { enabled: up.enabled || !!source, uploadEnabled: up.enabled, sharedSource: !!source, reason: source ? null : up.reason, maxBytes, pushEnabled: !!(conf.uploadKey || options.center) };
  };

  const decode = async input => {
    let data = Buffer.isBuffer(input) ? input : input && typeof input === 'object' && input.version ? Buffer.from(JSON.stringify(input)) : await toBuffer(input);
    if (isGz(data)) {
      try {
        data = await unzip(data, { maxOutputLength: maxBytes });
      } catch (err) {
        throw err.code === 'ERR_BUFFER_TOO_LARGE' ? httpError(413, `Source Map 超过 ${Math.round(maxBytes / MB)}MB 上限`) : httpError(400, 'Source Map 解压失败');
      }
    }
    if (data.length > maxBytes) throw httpError(413, `Source Map 超过 ${Math.round(maxBytes / MB)}MB 上限`);
    let json;
    let map;
    try {
      json = JSON.parse(data.toString('utf8'));
      if (!json || (typeof json.mappings !== 'string' && !Array.isArray(json.sections))) throw new Error('invalid');
      map = new AnyMap(json);
    } catch (e) {
      throw httpError(400, '不是有效的 Source Map 文件');
    }
    return { data, json, map };
  };

  // ---------- 缓存 ----------
  const cache = new Map();
  let cached = 0;
  const remember = (key, entry) => {
    forget(key);
    entry.lines = new Lru(50);
    cache.set(key, entry);
    cached += entry.size;
    for (const old of cache.keys()) {
      if (cached <= cacheLimit || cache.size <= 1) break;
      forget(old);
    }
    return entry;
  };
  function forget(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cached -= entry.size;
    cache.delete(key);
  }
  const loading = new Map();
  const load = (key, read) => {
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return Promise.resolve(hit);
    }
    if (!loading.has(key)) {
      loading.set(
        key,
        (async () => {
          try {
            const raw = await read();
            if (!raw) return null;
            const { data, map } = await decode(raw);
            return remember(key, { map, size: data.length * 2 });
          } finally {
            loading.delete(key);
          }
        })()
      );
    }
    return loading.get(key);
  };

  // ---------- 共享源：地址只由配置生成 ----------
  const withTimeout = (task, ms = 8000) => {
    let timer;
    return Promise.race([task, new Promise((r, reject) => (timer = setTimeout(() => reject(new Error('读取 Source Map 超时')), ms)))]).finally(() => clearTimeout(timer));
  };

  const fetchSource = async (template, vars) => {
    const url = template.replace(/\{(debugId|package|version|file)\}/g, (m, k) => vars[k] || '');
    const res = await fetch(url, { headers: source.headers || {}, redirect: 'error', signal: AbortSignal.timeout(source.timeout || 8000) });
    if (res.status === 404) {
      res.body && (await res.body.cancel());
      return null;
    }
    if (!res.ok) throw new Error(`共享 Source Map 源返回 ${res.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('共享 Source Map 超过大小上限');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };

  const readShared = async vars => {
    if (source.load) return source.load(vars);
    if (source.adapter) {
      const prefix = source.prefix ? `${String(source.prefix).replace(/\/+$/, '')}/` : '';
      const keys = [vars.debugId && `${prefix}debug/${vars.debugId}.map`, vars.package && `${prefix}${vars.package}/${vars.version}/${vars.file}.map`].filter(Boolean);
      for (const filename of keys) {
        try {
          const data = await source.adapter.downloadFile({ filename });
          if (data) return data;
        } catch (e) {}
      }
      return null;
    }
    return (vars.debugId && source.debugUrl && (await fetchSource(source.debugUrl, vars))) || (vars.package && source.url ? fetchSource(source.url, vars) : null);
  };

  const missed = new Lru(5000);
  const shared = async (url, debugId) => {
    if (!source) return null;
    if (origins && !origins.includes(originOf(url))) return null;
    let vars;
    try {
      const found = (source.resolve ? source.resolve(url) : defaultResolve(pathOf(url))) || {};
      vars = { url, debugId: debugId || null, package: safePath(found.package), version: safePath(found.version), file: safePath(found.file) };
      if (!vars.package || !vars.version || !vars.file) Object.assign(vars, { package: null, version: null, file: null });
    } catch (e) {
      return null;
    }
    if (!vars.debugId && !vars.package) return null;
    const key = `shared:${vars.debugId || `${vars.package}@${vars.version}/${vars.file}`}`;
    if (Date.now() - (missed.get(key) || 0) < 10 * MINUTE) return null;
    try {
      const entry = await load(key, () => withTimeout(Promise.resolve(readShared(vars)), (source.timeout || 8000) + 500));
      if (!entry) missed.set(key, Date.now());
      return entry;
    } catch (err) {
      missed.set(key, Date.now());
      warn(err, '拉取共享 Source Map 失败');
      return null;
    }
  };

  // ---------- 本地上传 ----------
  const index = new Lru(200);
  const indexed = async (key, where, args) => {
    const hit = index.get(key);
    if (hit && Date.now() - hit.at < MINUTE) return hit.rows;
    const rows = await store.rawList('sourcemap', `WHERE ${where} LIMIT 2000`, args);
    index.set(key, { at: Date.now(), rows });
    return rows;
  };
  // 上传路径与脚本路径按后缀匹配，取重合最长者
  const best = (rows, pathname) => {
    let found = null;
    rows.forEach(row => {
      const [long, short] = row.file.length > pathname.length ? [row.file, pathname] : [pathname, row.file];
      if ((long === short || long.endsWith(`/${short}`)) && (!found || row.file.length > found.file.length)) found = row;
    });
    return found;
  };

  const local = async ({ app, release }, url, debugId) => {
    if (!uploadStatus().enabled) return null;
    let row = debugId && (await indexed(`d|${app}|${debugId}`, '"app" = ? AND "debug_id" = ?', [app, debugId]))[0];
    if (!row && release) row = best(await indexed(`r|${app}|${release}`, '"app" = ? AND "release" = ?', [app, release]), pathOf(url));
    if (!row) return null;
    const now = Date.now();
    if (now - (row.lastUsedAt || 0) > HOUR) {
      row.lastUsedAt = now;
      // 以该版本最后一次出现为起点计算保留期
      store.update('sourcemap', store.tables.sourcemap, { lastUsedAt: now }, '"app" = ? AND "release" = ?', [row.app, row.release]).catch(() => {});
    }
    try {
      return await load(`local:${row.objectId}`, () => withTimeout(storage.get(row.objectId)));
    } catch (err) {
      warn(err, '读取 Source Map 失败');
      return null;
    }
  };

  const contextOf = (entry, file, line) => {
    let lines = entry.lines.get(file);
    if (lines === undefined) {
      const content = sourceContentFor(entry.map, file);
      lines = entry.lines.set(file, content ? content.split('\n') : null);
    }
    if (!lines) return undefined;
    const startLine = Math.max(1, line - 5);
    return { startLine, lines: lines.slice(startLine - 1, line + 5).map(l => l.replace(/\r$/, '').slice(0, 300)) };
  };

  const missing = new Map();
  let missingDay = 0;
  let missingSeen = new Set();
  const noteMissing = ({ app, release }, url, time) => {
    const day = Math.floor(Date.now() / DAY);
    if (day !== missingDay) {
      missingDay = day;
      missingSeen = new Set();
    }
    const file = text(url.split(/[?#]/)[0], 500);
    const id = shortHash(`${app}|${release}|${file}`);
    if (!missingSeen.has(id)) {
      if (missingSeen.size >= 500) return;
      missingSeen.add(id);
    }
    const row = missing.get(id);
    if (row) Object.assign(row, { count: row.count + 1, lastSeenAt: Math.max(row.lastSeenAt, time) });
    else missing.set(id, { id, app, release, file, count: 1, lastSeenAt: time });
  };
  const flushMissing = async () => {
    if (!missing.size) return;
    const rows = [...missing.values()];
    missing.clear();
    await store.accumulate('script', rows, ['count'], ['lastSeenAt']);
  };

  // 只读业务事件，结果写回 payload；返回用于聚合的栈帧
  const symbolicate = async (event, frames, { track = true } = {}) => {
    const payload = event.payload || {};
    const ids = payload.debugIds || {};
    const enabled = status().enabled;
    const maps = new Map();
    const out = [];
    let contexts = 0;
    let mapped = false;
    for (const frame of frames) {
      const script = /^https?:\/\/.+\.m?js$/i.test(frame.file.split(/[?#]/)[0]);
      if (!script) {
        out.push(frame);
        continue;
      }
      if (!maps.has(frame.file)) {
        const debugId = ids[frame.file];
        const entry = maps.size < 8 && enabled ? (await local(event, frame.file, debugId)) || (await shared(frame.file, debugId)) : null;
        maps.set(frame.file, entry);
        if (!entry && track) noteMissing(event, frame.file, event.occurredAt);
      }
      const entry = maps.get(frame.file);
      let pos = null;
      try {
        pos = entry && originalPositionFor(entry.map, { line: frame.line, column: Math.max(0, frame.col - 1) });
      } catch (e) {}
      if (!pos || !pos.source || pos.line == null) {
        out.push(frame);
        continue;
      }
      mapped = true;
      const file = cleanSource(pos.source);
      const inApp = !VENDOR.test(file) && !isIgnored(entry.map, pos.source);
      // Source Map 中的 name 不是所在函数名，沿用原函数名
      const next = { fn: frame.fn, file, line: pos.line, col: (pos.column || 0) + 1, inApp, mapped: true };
      if (inApp && contexts < 3) {
        const context = contextOf(entry, pos.source, pos.line);
        if (context) {
          next.context = context;
          contexts++;
        }
      }
      out.push(next);
    }
    return { frames: out, mappedStack: mapped ? formatStack(out) : null };
  };

  const normalizeFile = value => {
    const raw = text(value, 600);
    const file =
      raw &&
      pathOf(raw.trim())
        .replace(/^~\//, '')
        .replace(/\.map$/i, '');
    if (!file || !/\.(m?js|cjs)$/i.test(file)) throw httpError(400, 'file 需为对应的脚本路径，例如 static/js/main.js');
    return file;
  };

  const drop = async rows => {
    for (const row of rows) {
      await store.remove(`DELETE FROM ${tbl(store.tables.sourcemap)} WHERE "id" = ? AND "object_id" = ?`, [row.id, row.objectId]);
      forget(`local:${row.objectId}`);
    }
    await storage.expire(rows.map(r => r.objectId).filter(Boolean));
    index.clear();
  };

  const usedBytes = async () => Number((await store.select(`SELECT COALESCE(SUM("bytes"),0) AS "b" FROM ${tbl(store.tables.sourcemap)}`))[0].b);
  // 超出容量时淘汰最久未使用的
  const evict = async keep => {
    const limit = getConfig().capacityMB.sourcemap * MB;
    let used = await usedBytes();
    while (used > limit) {
      const rows = await store.rawList('sourcemap', `WHERE "id" <> ? ORDER BY "last_used_at" ASC LIMIT 10`, [keep || '']);
      if (!rows.length) break;
      const victims = [];
      for (const row of rows) {
        if (used <= limit) break;
        victims.push(row);
        used -= row.bytes;
      }
      await drop(victims);
    }
    return used;
  };
  const cleanup = now => store.rawList('sourcemap', 'WHERE "last_used_at" < ? LIMIT 200', [now - getConfig().retentionDays.sourcemap * DAY]).then(rows => rows.length && drop(rows));

  let onUpload = null;
  const upload = async (app, input) => {
    const up = uploadStatus();
    if (!up.enabled) throw httpError(400, `无法上传 Source Map：${up.reason}`);
    const release = text(input.release, 64);
    if (!release) throw httpError(400, 'release 不能为空');
    const file = normalizeFile(input.file);
    let content;
    if (typeof input.contentGzip === 'string' && input.contentGzip) {
      content = Buffer.from(input.contentGzip, 'base64');
      if (!isGz(content)) throw httpError(400, 'contentGzip 不是有效的 gzip 数据');
    } else if ((typeof input.content === 'string' && input.content) || (input.content && typeof input.content === 'object')) content = input.content;
    else throw httpError(400, 'content 不能为空');
    const { data, json, map } = await decode(content);
    const debugId = text(input.debugId || json.debug_id || json.debugId, 100);
    if (debugId && !DEBUG_ID.test(debugId)) throw httpError(400, 'debugId 格式不正确');
    const packed = await gzip(data);
    if (packed.length > getConfig().capacityMB.sourcemap * MB) throw httpError(413, 'Source Map 超过容量上限');
    const now = Date.now();
    const id = shortHash(`${app}|${release}|${file}`);
    const old = await store.findById('sourcemap', id);
    const objectId = await storage.put({ id: createId(now), kind: 'sourcemap', data: packed, expiresAt: FOREVER });
    const row = { id, app, release, file, debugId: debugId && debugId.toLowerCase(), objectId, bytes: packed.length, createdAt: now, lastUsedAt: now };
    await store.upsert(
      'sourcemap',
      [row],
      Object.keys(row).filter(k => k !== 'id')
    );
    if (old) {
      forget(`local:${old.objectId}`);
      await storage.expire([old.objectId]);
    }
    await evict(id);
    index.clear();
    remember(`local:${objectId}`, { map, size: data.length * 2 });
    const scripts = (await store.rawList('script', 'WHERE "app" = ? AND "release" = ? LIMIT 1000', [app, release])).filter(s => best([row], pathOf(s.file)));
    if (scripts.length)
      await store.remove(
        `DELETE FROM ${tbl(store.tables.script)} WHERE "id" IN (${scripts.map(() => '?').join(',')})`,
        scripts.map(s => s.id)
      );
    if (onUpload) onUpload(row);
    return row;
  };

  return { status, upload, drop, evict, cleanup, usedBytes, symbolicate, flushMissing, onUpload: fn => (onUpload = fn) };
};

module.exports = { createSourcemaps, DEBUG_ID };
