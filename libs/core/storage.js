const fs = require('node:fs');
const path = require('node:path');
const { MINUTE, HOUR } = require('../utils/common');
const { tbl } = require('./store');

const REQUIRED = ['uploadFile', 'downloadFile', 'deleteFile'];

const createLocalAdapter = root => {
  const base = path.resolve(root);
  const resolve = filename => {
    const target = path.resolve(base, filename);
    if (!target.startsWith(base + path.sep)) throw new Error('非法的对象路径');
    return target;
  };
  return {
    async uploadFile({ file, filename }) {
      const target = resolve(filename);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, file, { mode: 0o600 });
    },
    downloadFile: async ({ filename }) => fs.promises.readFile(resolve(filename)),
    deleteFile: async ({ filename }) => fs.promises.rm(resolve(filename), { force: true })
  };
};

const toBuffer = async data => {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data);
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data && typeof data.transformToByteArray === 'function') return Buffer.from(await data.transformToByteArray());
  if (data && (data[Symbol.asyncIterator] || typeof data.on === 'function')) {
    const chunks = [];
    for await (const chunk of data) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  throw new Error('无法识别的 downloadFile 返回值');
};

const resolveAdapter = config => {
  if (!config) return { reason: '未配置对象存储' };
  const { provider } = config;
  if (!provider) return { reason: '未指定 storage.provider' };
  let adapter;
  try {
    if (typeof config.adapter === 'function') adapter = config.adapter();
    else if (config.adapter) adapter = config.adapter;
    else if (provider === 'local') {
      if (!config.root) return { reason: 'local 存储必须指定 storage.root' };
      adapter = createLocalAdapter(config.root);
    }
  } catch (err) {
    return { reason: `获取存储适配器失败: ${err.message}` };
  }
  if (!adapter) return { reason: '未提供存储适配器' };
  const missing = REQUIRED.filter(name => typeof adapter[name] !== 'function');
  if (missing.length) return { reason: `存储适配器缺少方法: ${missing.join(', ')}` };
  return { provider, adapter };
};

const createStorage = (config, store) => {
  const table = store.tables.object;
  const prefix = `${String((config && config.prefix) || 'audit').replace(/^\/+|\/+$/g, '')}/`;
  let current = null;
  const legacy = (config && config.legacy) || {};

  const adapters = () => {
    if (!current || !current.adapter) current = resolveAdapter(config);
    return current;
  };
  const adapterFor = provider => {
    const main = adapters();
    if (main.adapter && main.provider === provider) return main.adapter;
    const old = legacy[provider];
    if (!old) return null;
    // legacy 可以是同结构配置、适配器或返回适配器的函数
    const normalized = typeof old === 'function' || old.downloadFile ? { adapter: old } : old;
    return resolveAdapter(Object.assign({}, normalized, { provider })).adapter || null;
  };

  const status = () => {
    const { adapter, provider, reason } = adapters();
    return { enabled: !!adapter, provider: adapter ? provider : null, reason: adapter ? null : reason };
  };

  // 先登记再上传，崩溃残留由清理任务回收
  const put = async ({ id, kind, data, expiresAt }) => {
    const { adapter, provider } = adapters();
    const day = new Date(expiresAt).toISOString().slice(0, 10).replace(/-/g, '');
    const objectKey = `${prefix}${kind}/${day}/${id}`;
    const now = Date.now();
    await store.insert('object', table, [{ id, provider, objectKey, kind, status: 'pending', bytes: data.length, createdAt: now, expiresAt, attempts: 0, nextRetryAt: 0 }]);
    await adapter.uploadFile({ file: data, filename: objectKey });
    await store.update('object', table, { status: 'ready' }, '"id" = ?', [id]);
    return id;
  };

  const get = async id => {
    const record = await store.findById('object', id);
    if (!record) return null;
    const adapter = adapterFor(record.provider);
    if (!adapter) throw new Error(`存储 ${record.provider} 不可用`);
    return toBuffer(await adapter.downloadFile({ filename: record.objectKey }));
  };

  const expire = async ids => {
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      await store.update('object', table, { expiresAt: 0, nextRetryAt: 0 }, `"id" IN (${chunk.map(() => '?').join(',')})`, chunk);
    }
  };

  const deleteBatch = async (adapter, records) => {
    if (typeof adapter.deleteFiles === 'function') {
      const result = await adapter.deleteFiles({ filenames: records.map(r => r.objectKey) });
      const failed = new Set(((result && result.failed) || []).map(item => (item && item.filename) || item));
      return records.filter(r => !failed.has(r.objectKey));
    }
    const done = [];
    for (const record of records) {
      try {
        await adapter.deleteFile({ filename: record.objectKey });
        done.push(record);
      } catch (e) {}
    }
    return done;
  };

  const DUE = `("expires_at" <= ? OR ("status" = 'pending' AND "created_at" <= ?))`;

  const cleanup = async (now = Date.now(), deadline = Date.now() + 20000) => {
    let removed = 0;
    while (Date.now() < deadline) {
      const records = await store.rawList('object', `WHERE ${DUE} AND "next_retry_at" <= ? LIMIT 500`, [now, now - HOUR, now]);
      if (!records.length) break;
      const groups = {};
      records.forEach(r => (groups[r.provider] = groups[r.provider] || []).push(r));
      for (const [provider, group] of Object.entries(groups)) {
        const adapter = adapterFor(provider);
        let done = [];
        try {
          if (adapter) done = await deleteBatch(adapter, group);
        } catch (e) {}
        const doneIds = done.map(r => r.id);
        if (doneIds.length) await store.remove(`DELETE FROM ${tbl(table)} WHERE "id" IN (${doneIds.map(() => '?').join(',')})`, doneIds);
        removed += doneIds.length;
        const finished = new Set(doneIds);
        for (const record of group.filter(r => !finished.has(r.id))) {
          const attempts = (record.attempts || 0) + 1;
          await store.update('object', table, { attempts, nextRetryAt: now + Math.min(6 * HOUR, 5 * MINUTE * 2 ** Math.min(attempts, 7)) }, '"id" = ?', [record.id]);
        }
      }
    }
    return removed;
  };

  const usage = async (kinds, now = Date.now()) => {
    const [used] = await store.select(`SELECT COALESCE(SUM("bytes"),0) AS bytes FROM ${tbl(table)} WHERE "kind" IN (${kinds.map(() => '?').join(',')})`, kinds);
    const [backlog] = await store.select(`SELECT COUNT(*) AS total FROM ${tbl(table)} WHERE ${DUE}`, [now, now - HOUR]);
    return { bytes: Number(used.bytes), backlog: Number(backlog.total) };
  };

  return { status, put, get, expire, cleanup, usage };
};

module.exports = { createStorage, toBuffer, createLocalAdapter };
