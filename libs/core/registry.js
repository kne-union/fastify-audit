const crypto = require('node:crypto');
const { tbl, shortHash } = require('./store');
const { MINUTE, MB, createId, text, int, clamp, httpError, Lru } = require('../utils/common');

const APP_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_KEYS = 2;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const scopedId = (app, id) => (id ? crypto.createHash('md5').update(`${app}:${id}`).digest('hex') : null);
const random = prefix => `${prefix}${crypto.randomBytes(24).toString('base64url')}`;

const normalizeOrigin = value => {
  try {
    const url = new URL(String(value).trim());
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch (e) {
    return null;
  }
};

// 中心模式下的接入应用与凭证，内存缓存供上报鉴权
const createRegistry = runtime => {
  const { store, options } = runtime;
  let apps = new Map();
  let byClient = new Map();
  let byHash = new Map();
  let slot = 0;
  let used = new Map();
  const touched = new Set();
  const misses = new Lru(5000);
  let refreshing = null;
  let lastRefreshFail = 0;

  const refresh = async () => {
    if (touched.size) {
      const ids = [...touched];
      touched.clear();
      await store.update('credential', store.tables.credential, { lastUsedAt: Date.now() }, `"id" IN (${ids.map(() => '?').join(',')})`, ids);
    }
    const [rows, keys] = await Promise.all([store.rawList('application', ''), store.rawList('credential', '')]);
    apps = new Map(rows.map(row => [row.id, row]));
    byClient = new Map(rows.map(row => [row.clientKey, row]));
    byHash = new Map(keys.map(row => [row.keyHash, row]));
    misses.clear();
    lastRefresh = Date.now();
    lastRefreshFail = 0;
  };
  const refreshOnce = () => {
    if (!refreshing) {
      refreshing = refresh()
        .catch(err => {
          lastRefreshFail = Date.now();
          throw err;
        })
        .finally(() => (refreshing = null));
    }
    return refreshing;
  };
  let lastRefresh = 0;
  // 宿主自身也登记为应用，页面沿用原来的上报方式，不必配置 clientKey
  const ensureSelf = async () => {
    const id = text(options.app, 64);
    const existing = id && (await store.findById('application', id));
    if (existing) {
      // 先前只写了应用标识时，补上宿主给出的显示名
      const title = text(options.title, 100);
      if (title && existing.title === id && title !== id) {
        await store.update('application', store.tables.application, { title }, '"id" = ?', [id]);
      }
      return;
    }
    if (!id) return;
    const row = Object.assign(fields({ title: text(options.title, 100) || id }, true), { id, env: text(options.env, 32) || 'production', clientKey: random('pub_'), createdAt: Date.now() });
    try {
      await store.insert('application', store.tables.application, [row]);
    } catch (err) {
      // 多实例同时启动
      if (!/unique|duplicate/i.test(err.message)) throw err;
    }
  };

  // 宿主直接写库，没有远程心跳，由各实例随配置刷新登记自己
  const reportSelf = async () => {
    const { app, instanceId, release } = runtime.base;
    if (!app || !instanceId) return;
    const health = runtime.health();
    const row = { id: shortHash(`${app}:${instanceId}`), app, instanceId: text(instanceId, 128), release: text(release, 64), lastSeenAt: Date.now(), health: Object.assign(health, { status: health.error ? 'degraded' : 'ready' }) };
    await store.upsert('reporter', [row], ['release', 'lastSeenAt', 'health']);
  };

  runtime.useRegistry({
    refresh: async () => {
      await ensureSelf();
      await reportSelf().catch(err => runtime.warn(err, '登记自身实例失败'));
      await refresh();
    },
    quota: app => (apps.has(app) ? apps.get(app).quotaMB * MB : Infinity)
  });

  // 其他实例新建的凭证，未命中时限频刷新
  const lookup = async (get, value) => {
    if (runtime.state.status !== 'ready') throw httpError(503, '审计存储暂不可用');
    let found = value && get().get(value);
    if (found || !value) return found;
    const missedAt = misses.get(value);
    if (missedAt && Date.now() - missedAt < 2000) return undefined;
    if (Date.now() - lastRefresh > 2000 && Date.now() - lastRefreshFail >= 1000) {
      try {
        await refreshOnce();
        found = get().get(value);
      } catch (e) {}
    }
    if (!found) misses.set(value, Date.now());
    return found;
  };

  const bySecret = async secret => {
    const key = await lookup(() => byHash, secret ? sha256(secret) : null);
    const app = key && apps.get(key.app);
    if (!app) throw httpError(401, '上报密钥无效');
    if (!app.enabled) throw httpError(403, '应用已停用');
    touched.add(key.id);
    return app;
  };

  const byClientKey = async (clientKey, origin) => {
    // 未带标识的是宿主自己的页面
    const app = clientKey ? await lookup(() => byClient, text(clientKey, 64)) : await lookup(() => apps, text(options.app, 64));
    if (!app) throw httpError(401, 'clientKey 无效');
    if (!app.enabled) throw httpError(403, '应用已停用');
    const allowed = app.allowedOrigins || [];
    if (allowed.length && origin !== undefined && !allowed.includes(origin)) throw httpError(403, '来源域名不在白名单内');
    return app;
  };

  const consume = (app, cost) => {
    const now = Math.floor(Date.now() / MINUTE);
    if (now !== slot) {
      slot = now;
      used = new Map();
    }
    const total = (used.get(app.id) || 0) + cost;
    if (total > app.rateLimit) throw httpError(429, '超出应用上报限额');
    used.set(app.id, total);
  };

  const fields = (input, creating) => {
    const out = {};
    if (input.title !== undefined || creating) out.title = text(input.title, 100) || input.app;
    if (input.allowedOrigins !== undefined || creating) {
      out.allowedOrigins = [
        ...new Set(
          []
            .concat(input.allowedOrigins || [])
            .filter(Boolean)
            .map(v => {
              const origin = normalizeOrigin(v);
              if (!origin) throw httpError(400, `来源域名格式不正确: ${v}`);
              return origin;
            })
        )
      ].slice(0, 50);
    }
    if (typeof input.enabled === 'boolean' || creating) out.enabled = creating ? true : input.enabled;
    if (input.rateLimit != null || creating) out.rateLimit = clamp(int(input.rateLimit, 120000), 60, 10000000);
    if (input.quotaMB != null || creating) out.quotaMB = clamp(int(input.quotaMB, 2048), 1, 10000000);
    return out;
  };

  const load = async id => {
    const row = await store.findById('application', text(id, 64) || '');
    if (!row) throw httpError(404, '应用不存在');
    return row;
  };

  const present = (row, keys, reporters) => ({
    app: row.id,
    title: row.title,
    env: row.env,
    enabled: row.enabled,
    clientKey: row.clientKey,
    allowedOrigins: row.allowedOrigins || [],
    rateLimit: row.rateLimit,
    quotaMB: row.quotaMB,
    usedBytes: runtime.appUsage(row.id),
    createdAt: row.createdAt,
    keys: keys.map(({ id, hint, createdAt, lastUsedAt }) => ({ id, hint, createdAt, lastUsedAt })),
    reporters: reporters.map(({ instanceId, release, lastSeenAt, health }) => ({ instanceId, release, lastSeenAt, health }))
  });

  const keysOf = app => store.rawList('credential', 'WHERE "app" = ? ORDER BY "created_at"', [app]);
  const detail = async id => {
    const row = await load(id);
    return present(row, await keysOf(row.id), await store.rawList('reporter', 'WHERE "app" = ? ORDER BY "last_seen_at" DESC LIMIT 50', [row.id]));
  };

  const addKey = async app => {
    const secret = random('aud_');
    await store.insert('credential', store.tables.credential, [{ id: createId(), app, keyHash: sha256(secret), hint: `${secret.slice(0, 8)}…${secret.slice(-4)}`, createdAt: Date.now() }]);
    await refresh();
    return { app: await detail(app), secret };
  };

  return {
    refresh,
    bySecret,
    byClientKey,
    consume,
    async list() {
      const [rows, keys, reporters] = await Promise.all([store.rawList('application', 'ORDER BY "created_at"'), store.rawList('credential', 'ORDER BY "created_at"'), store.rawList('reporter', 'ORDER BY "last_seen_at" DESC LIMIT 1000')]);
      return rows.map(row =>
        present(
          row,
          keys.filter(k => k.app === row.id),
          reporters.filter(r => r.app === row.id).slice(0, 50)
        )
      );
    },
    async create(input = {}) {
      const id = text(input.app, 100);
      if (!id || !APP_PATTERN.test(id)) throw httpError(400, '应用标识只能包含小写字母、数字和 . _ -，最长 64 位');
      if (id === options.app || (await store.findById('application', id))) throw httpError(409, '应用标识已存在');
      const row = Object.assign(fields(input, true), { id, env: text(input.env, 32) || 'production', clientKey: random('pub_'), createdAt: Date.now() });
      await store.insert('application', store.tables.application, [row]);
      return addKey(id);
    },
    async save(input = {}) {
      const row = await load(input.app);
      const values = fields(input, false);
      if (Object.keys(values).length) await store.update('application', store.tables.application, values, '"id" = ?', [row.id]);
      await refresh();
      return detail(row.id);
    },
    async remove({ app } = {}) {
      const row = await load(app);
      if (row.id === options.app) throw httpError(400, '不能删除中心自身应用');
      for (const kind of ['credential', 'reporter', 'alert_rule', 'alert']) await store.remove(`DELETE FROM ${tbl(store.tables[kind])} WHERE "app" = ?`, [row.id]);
      await store.remove(`DELETE FROM ${tbl(store.tables.application)} WHERE "id" = ?`, [row.id]);
      await refresh();
    },
    async createKey({ app } = {}) {
      const row = await load(app);
      if ((await keysOf(row.id)).length >= MAX_KEYS) throw httpError(400, `每个应用最多 ${MAX_KEYS} 把密钥，请先吊销旧密钥`);
      return addKey(row.id);
    },
    async removeKey({ app, keyId } = {}) {
      const row = await load(app);
      const removed = await store.remove(`DELETE FROM ${tbl(store.tables.credential)} WHERE "id" = ? AND "app" = ?`, [text(keyId, 64) || '', row.id]);
      if (!removed) throw httpError(404, '密钥不存在');
      await refresh();
      return detail(row.id);
    }
  };
};

module.exports = { createRegistry, scopedId };
