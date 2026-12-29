const { shortHash } = require('./store');
const { MINUTE, HOUR, text } = require('../utils/common');
const { FIELDS, GRAINS, blank, bucketIndex, merge } = require('../utils/stats');

const MINUTE_METRICS = new Set(['pv', 'api', 'api_error', 'error', 'error_type', 'issue', 'event', 'dropped']);
const MAX_ROWS = 20000;

// 内存中累积的分钟计数与接口性能
const createStats = ({ store }) => {
  let counters = new Map();
  let calls = new Map();

  const put = (kind, metric, { app, env, dim = '', time = Date.now(), value = 1 }) => {
    const size = kind === 'm' ? MINUTE : HOUR;
    const bucket = Math.floor(time / size) * size;
    const key = `${bucket}|${app}|${env}|${metric}|${dim}`;
    const mapKey = kind + key;
    const found = counters.get(mapKey);
    if (found) found.value += value;
    else if (counters.size < MAX_ROWS) counters.set(mapKey, { id: shortHash(key), kind, app, env, metric, dim, bucket, value });
  };

  const count = (metric, at) => {
    if (!MINUTE_METRICS.has(metric)) return;
    put('m', metric, at);
    // 其余排障指标只保留分钟级
    if (store && metric === 'issue') put('h', metric, at);
  };

  const add = (grain, row) => {
    const size = GRAINS[grain];
    const bucket = Math.floor(row.bucket / size) * size;
    const key = `${grain}|${bucket}|${row.app}|${row.env}|${row.direction}|${row.dim}`;
    let found = calls.get(key);
    if (!found) {
      if (calls.size >= MAX_ROWS) return;
      found = Object.assign({ id: shortHash(key), app: row.app, env: row.env, grain, direction: row.direction, dim: row.dim, bucket }, blank());
      calls.set(key, found);
    }
    merge(found, row);
  };

  const addCallStats = row => {
    add('m', row);
    if (store) add('h', row);
  };

  const countCall = ({ method, route, outcome, slow, durationMs, direction = 'inbound' }, { app, env, time = Date.now() }) => {
    const ms = Math.max(0, Math.round(durationMs || 0));
    addCallStats({
      app,
      env,
      direction,
      dim: text(`${method} ${route || 'unknown'}`, 200),
      bucket: time,
      calls: 1,
      errors: outcome === 'success' ? 0 : 1,
      serverErrors: outcome === 'server_error' || outcome === 'timeout' ? 1 : 0,
      slow: slow ? 1 : 0,
      ms,
      [`h${bucketIndex(ms)}`]: 1
    });
  };

  const restore = (oldCounters, oldCalls) => {
    oldCounters.forEach((row, key) => {
      const found = counters.get(key);
      if (found) found.value += row.value;
      else counters.set(key, row);
    });
    oldCalls.forEach((row, key) => {
      const found = calls.get(key);
      if (found) merge(found, row);
      else calls.set(key, row);
    });
  };

  const take = () => {
    const taken = [counters, calls];
    counters = new Map();
    calls = new Map();
    return taken;
  };

  const flush = async () => {
    if (!counters.size && !calls.size) return;
    let [c, a] = take();
    try {
      const rows = [...c.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
      await store.incrementRollups(
        rows.filter(r => r.kind === 'h'),
        'rollup'
      );
      c = new Map([...c].filter(([, r]) => r.kind === 'm'));
      await store.incrementRollups(
        rows.filter(r => r.kind === 'm'),
        'rollup_minute'
      );
      c = new Map();
      await store.accumulate('api_stat', [...a.values()], FIELDS);
    } catch (err) {
      restore(c, a);
      throw err;
    }
  };

  // 远程上报格式
  const drain = () => {
    const [c, a] = take();
    return [
      ...[...c.values()].map(({ metric, dim, bucket, value }) => ({ metric, dim, bucket, value })),
      ...[...a.values()].map(row => {
        const out = { direction: row.direction, dim: row.dim, bucket: row.bucket };
        FIELDS.forEach(f => row[f] && (out[f] = row[f]));
        return out;
      })
    ];
  };

  return { count, countCall, addCallStats, flush, drain, clear: take };
};

module.exports = { createStats, MINUTE_METRICS };
