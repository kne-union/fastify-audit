const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixed } = require('../schema/tables');
const { createStats } = require('./stats');
const { createLogs } = require('./logs');
const { createSourcemaps } = require('./sourcemaps');
const { createIssues } = require('./issues');
const { createNotifiers } = require('./notifiers');
const { createAlerts } = require('./alerts');
const { tokensOf, isSevere } = require('../utils/log');
const { buildLimits, sanitize, resolve, presentLimits } = require('./config');
const { tbl, shortHash } = require('./store');
const createQueue = require('./queue');
const { createStorage } = require('./storage');
const { createRedactor } = require('../utils/redact');
const { parseUserAgent, createGeoResolver } = require('../utils/client-info');
const { MINUTE, HOUR, DAY, MB, gzip, createId, createTraceId, hashRatio, text, num, Lru, safeJson, matchRoute, normalizeRoute, httpError } = require('../utils/common');

const REQUEST_HEADERS = ['content-type', 'content-length', 'accept-language', 'origin', 'referer'];
const RESPONSE_HEADERS = ['content-type', 'content-length', 'location'];
const { pathOf, isResourceRequest } = require('../utils/resource');
const SKIP = [/^\/(health|healthz|ready|livez|readyz|ping)$/, /^\/(documentation|docs|swagger)(\/|$)/, /(openapi|open-api|api-docs|swagger)[\w-]*\.json$/];
const requestPath = request => pathOf(request && request.url);
const TEXTY = /json|text\/plain|x-www-form-urlencoded|xml|graphql/i;

const defaultResolveActor = request => {
  const user = request.userInfo;
  if (user && user.id != null) return { actorType: 'user', actorId: user.id, tenantId: user.tenantId };
  return null;
};

// 识别 @kne/fastify-response-data-format 的外层 code
const defaultParseOutcome = head => {
  if (!head) return null;
  const match = /^\s*\{\s*"code"\s*:\s*(-?\d+)\s*[,}]/.exec(head);
  if (!match) return null;
  const code = Number(match[1]);
  return { bizCode: code, failed: code !== 0 };
};

// kne 内置操作审计模板
const ACTION_TEMPLATES = {
  account: [
    [/\/account\/login$/, 'account.login'],
    [/\/account\/register$/, 'account.register'],
    [/\/account\/(modifyPassword|resetPassword)$/, 'account.password'],
    [/\/admin\/resetUserPassword$/, 'user.resetPassword'],
    [/\/admin\/addUser$/, 'user.create'],
    [/\/admin\/saveUser$/, 'user.save'],
    [/\/admin\/(setSuperAdmin|initSuperAdmin)$/, 'user.grantSuperAdmin'],
    [/\/admin\/(setUserClose|setUserNormal)$/, 'user.setStatus']
  ],
  export: [[/(^|[/_-])export([/_-]|$)|\/export[-_A-Za-z]*$/i, 'data.export']],
  permission: [[/(role|permission|grant)/i, 'permission.change', true]],
  signature: [[/(signature|api-?keys?|mcp-keys|secret)\/.*(create|remove|update|rotate|revoke|delete)|(rotate-secret)/i, 'secret.change']]
};

const createActionMatcher = templates => {
  const rules = [];
  [].concat(templates || []).forEach(item => {
    if (typeof item === 'string') rules.push(...(ACTION_TEMPLATES[item] || []));
    else if (item && item.pattern && item.action) rules.push([item.pattern instanceof RegExp ? item.pattern : new RegExp(item.pattern), item.action, !!item.writeOnly]);
  });
  return (method, route) => {
    for (const [regex, action, writeOnly] of rules) if (regex.test(route) && !(writeOnly && method === 'GET')) return { action };
    return null;
  };
};

const pluginDenyPrefixes = fastify => {
  const result = [];
  const modules = (fastify.namespace && fastify.namespace.modules) || {};
  const add = (prefix, pattern) => typeof prefix === 'string' && prefix.length > 1 && result.push({ prefix: prefix.replace(/\/$/, ''), pattern });
  Object.entries(modules).forEach(([name, mod]) => {
    const opts = (mod && mod.options) || {};
    const models = (mod && mod.models) || {};
    if (name === 'oidc') {
      add(opts.prefix);
      add(opts.mountPath);
    }
    if (name === 'signature') add(opts.prefix);
    if (name === 'message' || (models.record && models.template)) add(opts.prefix, /^\/(?!statistics)/);
    if (name === 'task' || (models.task && models.log)) add(opts.prefix, /^\/(?!statistics)/);
  });
  return result;
};

const createRuntime = ({ fastify, options, store, mode, reporter }) => {
  const log = fastify.log;
  const bodyAllowed = mode === 'dedicated' || mode === 'remote' || options.allowSharedDb === true;
  const logAllowed = bodyAllowed && options.logs !== false;
  const limits = buildLimits(mode, options.config || {}, bodyAllowed, logAllowed);
  let overrides = {};
  let config = resolve(limits);
  let redactor = createRedactor();
  const spans = mode === 'dedicated' ? { body: 6 * HOUR, log: DAY, light: DAY, perf: DAY } : { body: DAY, log: DAY, light: 7 * DAY, perf: 7 * DAY };
  const owner = text(`${options.instanceId}:${createTraceId().slice(0, 8)}`, 128);
  const geo = createGeoResolver(options.geo, log);
  const storage = createStorage(options.storage, store || { tables: {} });
  const matchAction = createActionMatcher(options.actionTemplates);
  const resolveActorFn = options.resolveActor || defaultResolveActor;
  let wrapped = null;
  const parseOutcome =
    options.parseOutcome ||
    ((request, reply, head) => {
      // 仅在宿主使用 kne 响应包装时识别 code
      if (wrapped === null) wrapped = fastify.hasPlugin('fastify-response-data-format');
      return wrapped ? defaultParseOutcome(head) : null;
    });
  const state = { status: 'starting', error: null, lastCleanupAt: null, paused: new Set(), usage: [] };
  const timers = [];
  const base = { app: options.app, env: options.env, release: options.release, instanceId: options.instanceId };

  const warn = (err, message) => log.warn({ err: { message: err && err.message } }, `[audit] ${message}`);

  // ---------- 配置 ----------
  const policyCache = new Lru(5000);
  const applyConfig = next => {
    overrides = sanitize(limits, next || {});
    config = resolve(limits, overrides);
    redactor = createRedactor({ extraKeys: config.redactKeys, extraDenyPrefixes: pluginDenyPrefixes(fastify) });
    policyCache.clear();
  };
  let refreshed = false;
  const refreshConfig = async () => {
    const row = await store.findById('setting', 'runtime');
    const next = (row && row.value) || {};
    if (JSON.stringify(next) !== JSON.stringify(overrides) || !refreshed) applyConfig(next);
    refreshed = true;
  };
  const saveConfig = async input => {
    const clean = sanitize(limits, input);
    const merged = Object.assign({}, overrides, clean);
    ['retentionDays', 'capacityMB'].forEach(key => (merged[key] = Object.assign({}, overrides[key], clean[key])));
    await store.upsert('setting', [{ id: 'runtime', value: merged, updatedAt: Date.now() }], ['value', 'updatedAt']);
    applyConfig(merged);
    return config;
  };

  // ---------- 分段策略 ----------
  const retentionOf = (kind, category) => {
    const r = config.retentionDays;
    if (kind === 'api_body') return (category === 'e' ? r.bodyError : r.body) * DAY;
    if (kind === 'log') return (category === 'e' ? r.logError : r.log) * DAY;
    if (kind === 'api_call') return (category === 'n' ? r.apiCall : r.apiCallKept) * DAY;
    // 性能明细量大且概览只读汇总，单独按更短的保留期清理
    if (kind === 'event' && category === 'p') return r.perfEvent * DAY;
    return r.event * DAY;
  };
  const capacityOf = (kind, category) => (kind === 'api_body' ? 'body' : kind === 'log' ? 'log' : kind === 'event' && category === 'p' ? 'perf' : 'light');
  const spanOf = kind => spans[kind === 'api_body' ? 'body' : kind === 'log' ? 'log' : 'light'];
  const rangeOf = (kind, time) => {
    const span = spanOf(kind);
    const start = Math.floor(time / span) * span;
    return [start, start + span];
  };

  const writeSegmented = async (kind, entries) => {
    const groups = new Map();
    entries.forEach(entry => {
      const [start, end] = rangeOf(kind, entry.row.occurredAt);
      const key = `${entry.category}:${start}`;
      if (!groups.has(key)) groups.set(key, { category: entry.category, start, end, rows: [] });
      groups.get(key).rows.push(entry.row);
    });
    for (const group of groups.values()) {
      if (group.end + retentionOf(kind, group.category) < Date.now()) continue;
      const segment = await store.ensureSegment(kind, group.category, group.start, group.end);
      if (segment && !segment.droppedAt) {
        await store.insert(kind, segment.id, group.rows);
        if (options.center) await trackUsage(kind, segment.id, group.rows);
      }
    }
  };

  // ---------- 采样前计数 ----------
  let counters = new Map();
  const stats = createStats({ store });
  let remoteFeatures = [];
  const FEATURES = ['logs', 'issues', 'sourcemap', 'apiStats', 'alerts'].filter(f => f !== 'alerts' || options.alerting !== false);
  const supports = feature => !reporter || remoteFeatures.includes(feature);
  const count = (metric, { app = base.app, env = base.env, dim = '', time = Date.now(), value = 1 } = {}) => {
    stats.count(metric, { app, env, dim, time, value });
    countHourly(metric, { app, env, dim, time, value });
  };
  const countHourly = (metric, { app, env, dim = '', time, value }) => {
    const bucket = Math.floor(time / HOUR) * HOUR;
    const key = `${bucket}|${app}|${env}|${metric}|${dim}`;
    const found = counters.get(key);
    if (found) found.value += value;
    // 无维度总量和 other 即使超过上限也保留，避免静默丢数
    else if (counters.size < 20000 || !dim || dim === 'other') counters.set(key, { id: shortHash(key), app, env, metric, dim, bucket, value });
    else countHourly(metric, { app, env, dim: 'other', time, value });
  };
  const countStats = (call, { app = base.app, env = base.env, time }) => stats.countCall(call, { app, env, time });
  // 接口调用按总量、结果和路由计数，不受明细采样影响
  const countCall = ({ method, route, outcome, slow, durationMs }, at = {}) => {
    countStats({ method, route, outcome, slow, durationMs }, at);
    const dim = text(`${method} ${route || 'unknown'}`, 200);
    count('api', at);
    count('api_route', Object.assign({ dim }, at));
    if (durationMs > 0) count('api_route_ms', Object.assign({ dim, value: Math.round(durationMs) }, at));
    if (slow) count('api_route_slow', Object.assign({ dim }, at));
    if (outcome === 'success') return;
    count('api_error', at);
    count('api_outcome', Object.assign({ dim: outcome }, at));
    count('api_route_error', Object.assign({ dim }, at));
  };
  // 静态资源与页面回退按真实路径单独计数，不写入接口性能
  const countResource = ({ path, outcome, slow, durationMs, bytes }, at = {}) => {
    const dim = text(path || 'unknown', 200);
    count('res', at);
    count('res_route', Object.assign({ dim }, at));
    if (durationMs > 0) count('res_route_ms', Object.assign({ dim, value: Math.round(durationMs) }, at));
    if (slow) count('res_route_slow', Object.assign({ dim }, at));
    // 大小未知的请求不计入样本，避免拉低平均值
    if (bytes > 0) {
      count('res_route_bytes', Object.assign({ dim, value: bytes }, at));
      count('res_route_bytes_n', Object.assign({ dim }, at));
    }
    if (outcome === 'success') return;
    count('res_error', at);
    count('res_route_error', Object.assign({ dim }, at));
  };
  const PAGE_METRICS = [
    ['ttfb', 'nav_ttfb'],
    ['fp', 'nav_fp'],
    ['fcp', 'nav_fcp'],
    ['lcp', 'nav_lcp'],
    ['domReady', 'nav_dom'],
    ['load', 'nav_load']
  ];
  const PAGE_ROUTE_KEYS = ['ttfb', 'fcp', 'lcp', 'load'];
  const countPage = (payload, { route, ...at } = {}) => {
    const dim = text(route || '/', 200);
    count('nav', at);
    count('nav_route', Object.assign({ dim }, at));
    PAGE_METRICS.forEach(([key, metric]) => {
      const value = payload && payload[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      count(metric, Object.assign({ value: Math.round(value) }, at));
      count(`${metric}_n`, at);
      if (!PAGE_ROUTE_KEYS.includes(key)) return;
      count(`nav_route_${key}`, Object.assign({ dim, value: Math.round(value) }, at));
      count(`nav_route_${key}_n`, Object.assign({ dim }, at));
    });
  };
  const countClientResources = (payload, at = {}) => {
    const items = Array.isArray(payload && payload.items) ? payload.items : [];
    items.forEach(item => {
      if (!item || typeof item !== 'object') return;
      const durationMs = Math.max(0, Math.round(Number(item.durationMs) || 0));
      const failed = item.failed === true;
      countResource(
        {
          path: item.url,
          outcome: failed ? 'client_error' : 'success',
          slow: durationMs >= config.slowThresholdMs,
          durationMs,
          bytes: item.bytes
        },
        at
      );
    });
    const counted = items.length;
    const calls = Math.max(counted, Math.round(Number(payload && payload.calls) || 0));
    const extra = calls - counted;
    if (extra > 0) count('res', Object.assign({ value: extra }, at));
    const errors = Math.max(0, Math.round(Number(payload && payload.errors) || 0));
    const countedErrors = items.filter(item => item && item.failed === true).length;
    if (errors > countedErrors) count('res_error', Object.assign({ value: errors - countedErrors }, at));
    const durationMs = Math.max(0, Math.round(Number(payload && payload.durationMs) || 0));
    const countedMs = items.reduce((sum, item) => sum + Math.max(0, Math.round(Number(item && item.durationMs) || 0)), 0);
    if (durationMs > countedMs) count('res_route_ms', Object.assign({ dim: 'other', value: durationMs - countedMs }, at));
  };
  const countError = (errorType, at) => {
    count('error', at);
    count('error_type', Object.assign({ dim: errorType || 'server' }, at));
  };
  // ---------- 中心模式：按应用统计用量 ----------
  const appUsage = new Map();
  let quotaOf = () => Infinity;
  const trackUsage = async (kind, segmentId, rows) => {
    const totals = {};
    rows.forEach(row => (totals[row.app] = (totals[row.app] || 0) + (kind === 'api_body' ? row.bytes || 0 : 800)));
    const list = Object.entries(totals).map(([app, bytes]) => ({ segmentId, app, bytes }));
    list.forEach(({ app, bytes }) => appUsage.set(app, (appUsage.get(app) || 0) + bytes));
    await store.incrementUsage(list).catch(err => warn(err, '用量统计写入失败'));
  };
  const loadUsage = async () => {
    if (!options.center) return;
    const rows = await store.select(`SELECT "app", SUM("bytes") AS "total" FROM ${tbl(store.tables.segment_usage)} GROUP BY "app"`);
    appUsage.clear();
    rows.forEach(row => appUsage.set(row.app, Number(row.total)));
  };
  const overQuota = app => !!options.center && (appUsage.get(app) || 0) >= quotaOf(app);

  let counterBatch = null;
  const pendingStats = [];
  const flushRemoteStats = async () => {
    const fresh = stats.drain();
    if (supports('apiStats')) for (let i = 0; i < fresh.length; i += 1000) pendingStats.push(reporter.newBatch({ stats: fresh.slice(i, i + 1000) }));
    if (pendingStats.length > 100) pendingStats.splice(0, pendingStats.length - 100);
    while (pendingStats.length) {
      try {
        await reporter.send(pendingStats[0]);
      } catch (err) {
        if (!err.permanent) throw err;
      }
      pendingStats.shift();
    }
  };
  const flushRemoteCounters = async () => {
    if (!counterBatch) {
      if (!counters.size) return;
      const part = [...counters.entries()].slice(0, 1000);
      part.forEach(([key]) => counters.delete(key));
      counterBatch = reporter.newBatch({ minute: supports('apiStats') || undefined, counters: part.map(([, { metric, dim, bucket, value }]) => ({ metric, dim, bucket, value })) });
    }
    try {
      await reporter.send(counterBatch);
    } catch (err) {
      if (!err.permanent) throw err;
    }
    counterBatch = null;
    if (counters.size && state.status === 'ready') return flushRemoteCounters();
  };

  let reportedDrops = 0;
  const flushCounters = async () => {
    const drops = Object.values(queue.stats.dropped).reduce((a, b) => a + b, 0);
    if (drops > reportedDrops) {
      stats.count('dropped', { app: base.app, env: base.env, value: drops - reportedDrops });
      reportedDrops = drops;
    }
    if (reporter) {
      await flushRemoteCounters();
      return flushRemoteStats();
    }
    await sourcemaps.flushMissing().catch(err => warn(err, '缺失脚本记录写入失败'));
    if (state.paused.has('rollup')) stats.clear();
    else await stats.flush();
    if (!counters.size || state.paused.has('rollup')) return;
    const pending = counters;
    counters = new Map();
    try {
      await store.incrementRollups([...pending.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
    } catch (err) {
      pending.forEach((row, key) => {
        const found = counters.get(key);
        if (found) found.value += row.value;
        else counters.set(key, row);
      });
      throw err;
    }
  };

  // ---------- 会话与身份 ----------
  const bindings = new Lru(20000); // sessionId -> actor
  const pendingBinds = new Map();
  const presence = new Map();

  const bindActor = (sessionId, actor, bizId, time, app = base.app) => {
    const known = bindings.get(sessionId);
    if (known && !known.conflicted && known.identities.some(i => i.actorType === actor.actorType && i.actorId === actor.actorId) && known.actorId === actor.actorId && known.tenantId === actor.tenantId) return;
    if (known && known.conflicted) return;
    if (pendingBinds.size > 10000) return;
    const list = pendingBinds.get(sessionId) || [];
    if (!list.some(i => i.actor.actorType === actor.actorType && i.actor.actorId === actor.actorId)) list.push({ actor, bizId, time, app });
    pendingBinds.set(sessionId, list);
  };

  const cacheOf = row => ({ at: Date.now(), actorType: row.actorType, actorId: row.actorId, tenantId: row.tenantId, identities: row.identities || [], conflicted: !!row.conflicted });

  const loadSessions = async (ids, opts) => {
    const result = new Map();
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      (await store.rawList('session', `WHERE "id" IN (${chunk.map(() => '?').join(',')})`, chunk, opts)).forEach(row => result.set(row.id, row));
    }
    return result;
  };

  const blankSession = (id, time) => ({ id, sessionId: id, startedAt: time, lastSeenAt: time, lastActiveAt: time, pvCount: 0, durationMs: 0, identities: [], conflicted: false });

  const sessionUpdateFields = Object.keys(fixed.session.columns).filter(f => f !== 'id');

  let sessionSync = Promise.resolve();
  const misses = new Lru(20000);
  // 同一实例内串行合并
  const syncSessions = events => {
    const task = sessionSync.then(() => mergeSessions(events));
    sessionSync = task.catch(() => {});
    return task;
  };

  const mergeSessions = async events => {
    const binds = new Map(pendingBinds);
    pendingBinds.clear();
    const alive = new Map(presence);
    presence.clear();
    const ids = [...new Set([...events.map(e => e.sessionId), ...binds.keys(), ...alive.keys()])].filter(Boolean).sort();
    if (!ids.length) return;
    try {
      const backfill = [];
      const rows = await store.exclusive('session', async opts => mergeInto(await loadSessions(ids, opts), { binds, alive, events, backfill, opts }));
      rows.forEach((row, id) => bindings.set(id, cacheOf(row)));
      // 回填失败只记录
      for (const row of backfill) {
        for (const segment of store.findSegments('event', row.startedAt - 2 * HOUR, Date.now() + HOUR)) {
          await store.update('event', segment.id, { actorType: row.actorType, actorId: row.actorId, tenantId: row.tenantId }, '"session_id" = ? AND "actor_id" IS NULL', [row.id]).catch(err => warn(err, '回填事件身份失败'));
        }
      }
    } catch (err) {
      binds.forEach((list, id) => !pendingBinds.has(id) && pendingBinds.set(id, list));
      throw err;
    }
  };

  const mergeInto = async (rows, { binds, alive, events, backfill, opts }) => {
    const dirty = new Set();
    const ensure = (id, time) => {
      if (!rows.has(id)) rows.set(id, blankSession(id, time));
      dirty.add(id);
      return rows.get(id);
    };

    for (const [id, list] of binds) {
      for (const { actor, bizId, time, app } of list) {
        const row = ensure(id, time);
        if (!row.app) row.app = app;
        const identities = row.identities || [];
        const same = identities.find(i => i.actorType === actor.actorType);
        if (row.conflicted || (same && same.actorId !== actor.actorId)) {
          row.conflicted = true;
          continue;
        }
        if (!same) {
          identities.push({ actorType: actor.actorType, actorId: actor.actorId });
          if (!row.actorId) backfill.push(row);
        }
        Object.assign(row, { identities, actorType: actor.actorType, actorId: actor.actorId, tenantId: actor.tenantId || row.tenantId || null, bizId: row.bizId || bizId || null });
      }
    }

    const ordered = [...events].sort((a, b) => a.occurredAt - b.occurredAt);
    for (const event of ordered) {
      if (!event.sessionId) continue;
      const ctx = event._session;
      const existing = rows.get(event.sessionId);
      // 已归属其他访客的会话不接受冒用
      if (existing && existing.visitorId && existing.visitorId !== event.visitorId) {
        event.sessionId = null;
        continue;
      }
      const row = ensure(event.sessionId, event.occurredAt);
      if (!row.visitorId) {
        Object.assign(row, ctx, { visitorId: event.visitorId, app: event.app, env: event.env, release: event.release, bizId: row.bizId || ctx.bizId || null });
        row.startedAt = Math.min(row.startedAt, event.occurredAt);
      }
      if (ctx.firstSeenAt && (!row.firstSeenAt || ctx.firstSeenAt < row.firstSeenAt)) row.firstSeenAt = ctx.firstSeenAt;
      if (ctx.label) row.label = ctx.label;
      if (!row.language && ctx.language) row.language = ctx.language;
      if (!row.systemLanguage && ctx.systemLanguage) row.systemLanguage = ctx.systemLanguage;
      row.lastSeenAt = Math.max(row.lastSeenAt, event.occurredAt);
      row.lastActiveAt = Math.max(row.lastActiveAt, event.occurredAt);
      if (event.type === 'track' && event.name === 'pageview') {
        row.pvCount = (row.pvCount || 0) + 1;
        if (!row.entryRoute) row.entryRoute = event.route;
        row.exitRoute = event.route;
      }
      if (event.type === 'track' && event.name === 'pageleave') row.durationMs = (row.durationMs || 0) + (num(event.payload && event.payload.durationMs, 0) || 0);
    }

    for (const [id, { visitorId, time }] of alive) {
      const row = rows.get(id);
      if (row && row.visitorId === visitorId && time > row.lastSeenAt) {
        row.lastSeenAt = time;
        dirty.add(id);
      }
    }

    for (const event of events) {
      const row = event.sessionId && rows.get(event.sessionId);
      if (row && row.actorId) Object.assign(event, { actorType: row.actorType, actorId: row.actorId, tenantId: row.tenantId });
    }

    await store.upsert(
      'session',
      [...dirty].sort().map(id => rows.get(id)),
      sessionUpdateFields,
      opts
    );
    return rows;
  };

  const isConflicted = async sessionId => {
    let known = bindings.get(sessionId);
    if (!pendingBinds.has(sessionId) && state.status === 'ready' && (!known || (!known.conflicted && Date.now() - known.at > 60000))) {
      // 其他实例处理的绑定：按会话限频查询
      if (misses.has(sessionId) && Date.now() - misses.get(sessionId) < 30000) return false;
      misses.set(sessionId, Date.now());
      const row = await store.findById('session', sessionId).catch(() => null);
      if (row) known = bindings.set(sessionId, cacheOf(row));
    }
    return !!(known && known.conflicted);
  };

  // ---------- body ----------
  const parseBody = (part, side, route) => {
    if (!part || part.raw === undefined || part.raw === null || part.raw === '') return null;
    if (part.kind === 'form') return redactor.redactObject(Object.fromEntries(new URLSearchParams(part.raw)), { side, route });
    if (part.kind === 'json') {
      try {
        return redactor.redactObject(JSON.parse(part.raw), { side, route });
      } catch (e) {
        // 无法解析的内容不入库，避免绕过脱敏
        return null;
      }
    }
    return redactor.redactText(part.raw);
  };

  const cleanHeaders = headers => {
    const result = {};
    Object.entries(headers || {}).forEach(([key, value]) => (result[key] = key === 'referer' || key === 'location' ? redactor.redactUrl(value) : value));
    return result;
  };

  const redactBody = (summary, body) =>
    body.content || {
      request: { headers: cleanHeaders(body.request && body.request.headers), body: parseBody(body.request, 'request', summary.route) },
      response: { headers: cleanHeaders(body.response && body.response.headers), body: parseBody(body.response, 'response', summary.route) }
    };

  const buildBody = async (summary, body, category) => {
    const content = redactBody(summary, body);
    let serialized = JSON.stringify(content);
    let data = await gzip(serialized);
    let bodyState = body.truncated ? 'truncated' : 'saved';
    let reason = body.truncated ? body.reason || 'size_limit' : null;
    const row = { id: summary.id, app: summary.app, traceId: summary.traceId, sessionId: summary.sessionId, actorId: summary.actorId, occurredAt: summary.occurredAt };
    if (data.length > options.bodyInlineLimit) {
      if (storage.status().enabled) {
        const [, end] = rangeOf('api_body', summary.occurredAt);
        try {
          row.objectId = await storage.put({ id: summary.id, kind: category === 'e' ? 'body-error' : 'body', data, expiresAt: end + retentionOf('api_body', category) });
          row.bytes = data.length;
        } catch (err) {
          warn(err, '对象存储写入失败');
        }
      }
      if (!row.objectId) {
        const half = Math.floor(options.bodyInlineLimit / 2);
        for (const side of ['request', 'response']) {
          const value = content[side].body;
          if (value !== null) content[side].body = (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, half);
        }
        serialized = JSON.stringify(content);
        data = await gzip(serialized);
        bodyState = 'truncated';
        reason = storage.status().enabled ? 'storage_failed' : 'no_storage';
      }
    }
    if (!row.objectId) {
      row.data = data.toString('base64');
      row.bytes = row.data.length;
    }
    row.state = bodyState;
    summary.bodyState = bodyState;
    summary.bodyReason = reason;
    const [, end] = rangeOf('api_body', summary.occurredAt);
    summary.bodyExpiresAt = end + retentionOf('api_body', category);
    return row;
  };

  // ---------- 写入 ----------
  const remoteBatches = new WeakMap();
  const sendBatch = async batch => {
    let payload = remoteBatches.get(batch);
    if (!payload) {
      const calls = [];
      const events = [];
      const logRows = [];
      batch.forEach(({ item }) => {
        if (item.kind === 'log') {
          const row = buildLogRow(item);
          if (row && supports('logs')) logRows.push(row);
        } else if (item.kind === 'event') events.push(item.row);
        else calls.push(item.body ? Object.assign({}, item.row, { body: Object.assign({ truncated: item.body.truncated, reason: item.body.reason }, redactBody(item.row, item.body)) }) : item.row);
      });
      payload = reporter.newBatch(Object.assign({ calls, events, binds: takeBinds(), minute: supports('apiStats') || undefined }, logRows.length ? { logs: logRows } : null));
      remoteBatches.set(batch, payload);
    }
    try {
      await reporter.send(payload);
      state.error = null;
    } catch (err) {
      if (!err.permanent) throw err;
      throw err;
    }
  };
  function takeBinds() {
    const list = [];
    for (const [sessionId, items] of pendingBinds) {
      if (list.length >= 1000) break;
      pendingBinds.delete(sessionId);
      items.forEach(({ actor, bizId, time }) => {
        list.push(Object.assign({ sessionId, bizId, time }, actor));
        bindings.set(sessionId, cacheOf(Object.assign({ identities: [{ actorType: actor.actorType, actorId: actor.actorId }] }, actor)));
      });
    }
    return list;
  }
  const flushRemoteBinds = async () => {
    if (!pendingBinds.size) return;
    await reporter.send(reporter.newBatch({ binds: takeBinds() })).catch(err => {
      bindings.clear();
      warn(err, '上报会话身份失败');
    });
  };

  const keptEvents = new WeakMap();
  const handleBatch = async batch => {
    if (reporter) return sendBatch(batch);
    if (state.status !== 'ready') throw new Error('audit store unavailable');
    const bodies = [];
    const calls = [];
    const events = [];
    const logRows = [];
    for (const { item } of batch) {
      if (item.kind === 'log') {
        const row = buildLogRow(item);
        if (!row) continue;
        if (state.paused.has('log') || overQuota(row.app)) queue.stats.dropped.log++;
        else {
          if (row.tokens === undefined) row.tokens = tokensOf(row);
          logRows.push({ category: isSevere(row.level) ? 'e' : 'n', row });
        }
        continue;
      }
      Object.assign(item.row, item.ip ? pick(await geo.lookup(item.ip)) : null);
      if (item.kind === 'event') {
        const ctx = item.row._session;
        if (ctx && item.ip) Object.assign(ctx, await geo.lookup(item.ip));
        if (state.paused.has(item.row.type === 'perf' ? 'perf' : 'light') || overQuota(item.row.app)) queue.stats.dropped.normal++;
        else events.push(item.row);
        continue;
      }
      const row = item.row;
      if (item.body) {
        const category = item.critical ? 'e' : 'n';
        if ((state.paused.has('body') || overQuota(row.app)) && !item.built) Object.assign(row, { bodyState: 'dropped', bodyReason: 'capacity' });
        else {
          item.built = item.built || (await buildBody(row, item.body, category));
          bodies.push({ category, row: item.built });
        }
      }
      if (state.paused.has('light') || overQuota(row.app)) queue.stats.dropped.normal++;
      else calls.push({ category: item.category, row });
    }
    await writeSegmented('api_body', bodies);
    await writeSegmented('api_call', calls);
    const fresh = events.filter(e => !e._synced && e._session);
    if (fresh.length) await syncSessions(fresh);
    fresh.forEach(e => (e._synced = true));
    // 聚合失败时仍保存明细，重试时不重复累加
    let kept = keptEvents.get(batch);
    if (!kept) {
      kept = await issues.process(events).catch(err => {
        warn(err, '错误聚合失败');
        return events;
      });
      keptEvents.set(batch, kept);
    }
    await writeSegmented(
      'event',
      kept.map(row => ({ category: row.type === 'perf' ? 'p' : 'n', row }))
    );
    await writeSegmented('log', logRows);
    state.failing = false;
    state.error = null;
  };

  const queue = createQueue(
    Object.assign(
      {
        maxBytes: 32 * MB,
        maxItems: 20000,
        handler: handleBatch,
        onShed: (item, reason) => {
          item.body = null;
          Object.assign(item.row, { bodyState: 'dropped', bodyReason: reason });
        },
        onError: err => {
          state.error = err.message;
          state.failing = true;
          warn(err, '批量写入失败');
        }
      },
      reporter ? { retries: 6, retryDelay: 500, backoff: true } : {},
      options.queue
    )
  );

  // ---------- 日志 ----------
  const logsOn = () => !!(config.enabled && config.logEnabled && supports('logs'));
  const logs = createLogs({
    options,
    base,
    getRedactor: () => redactor,
    enabled: logsOn,
    push: (item, bytes) => queue.push(item.critical ? 'normal' : 'log', item, bytes),
    drop: () => queue.stats.dropped.log++,
    link: request => {
      const route = (request.routeOptions && request.routeOptions.url) || null;
      if (route && (matchRoute(route, config.excludeRoutes) || (options.skipRoutes && matchRoute(route, options.skipRoutes)))) return null;
      const actor = request.userInfo ? normalizeActor(safeActor(request)) : null;
      return { traceId: request.auditTraceId || null, sessionId: request.auditSessionId || null, route: text(route), actorId: actor ? actor.actorId : null };
    }
  });
  function buildLogRow(item) {
    try {
      const row = logs.build(item);
      // 敏感路由上的日志只保留错误字段
      if (row && row.payload && row.route && redactor.isDeniedRoute(row.route)) row.payload = row.payload.err ? { err: row.payload.err } : null;
      return row;
    } catch (e) {
      return null;
    }
  }

  // ---------- 接口采集 ----------
  const sizeOf = value => (value == null ? 0 : typeof value === 'string' ? Buffer.byteLength(value) : value.length || 0);

  const snapshotPart = (raw, contentType, keep) => {
    const size = sizeOf(raw);
    const part = { size };
    if (!keep || !size) return part;
    const kind = /json/i.test(contentType) ? 'json' : /x-www-form-urlencoded/i.test(contentType) ? 'form' : 'text';
    part.kind = kind;
    // JSON 必须完整解析后才能安全脱敏，超限的 JSON 不保存
    if (size > options.bodyRawLimit) {
      if (kind === 'json') part.skip = 'too_large';
      else {
        part.raw = String(raw).slice(0, options.bodyRawLimit);
        part.truncated = true;
      }
      return part;
    }
    part.raw = typeof raw === 'string' ? raw : raw.toString('utf8');
    return part;
  };

  const headersOf = (source, names) => {
    const result = {};
    names.forEach(name => {
      const value = typeof source === 'function' ? source(name) : source[name];
      if (value !== undefined) result[name] = String(value).slice(0, 512);
    });
    return result;
  };

  const policyFor = request => {
    if (!config.enabled) return null;
    const method = request.method;
    if (method === 'OPTIONS') return null;
    const routeOptions = request.routeOptions || {};
    const route = routeOptions.url;
    if (!route) return null;
    const path = requestPath(request);
    // 通配路由的真实路径各不相同，不能只按路由模板缓存
    const key = route.includes('*') ? `${method} ${route} ${path}` : `${method} ${route}`;
    let policy = policyCache.get(key);
    if (policy === undefined) {
      policy = null;
      const declared = routeOptions.config && routeOptions.config.audit;
      const resource = isResourceRequest(route, path) && !(declared && declared.action);
      const skipped = !resource && SKIP.some(rule => rule.test(route) || rule.test(path));
      if (
        !(!reporter && route === options.prefix) &&
        !(!reporter && route.startsWith(`${options.prefix}/`)) &&
        !(options.skipRoutes && matchRoute(route, options.skipRoutes)) &&
        (declared || resource || !skipped) &&
        !matchRoute(route, config.excludeRoutes)
      ) {
        const denied = redactor.isDeniedRoute(route) || matchRoute(route, options.bodyDenyRoutes || []) || (declared && declared.body === false);
        const countOnly = resource || matchRoute(route, config.countOnlyRoutes);
        policy = {
          route,
          resource,
          countOnly,
          action: resource ? null : declared && declared.action ? declared : matchAction(method, route),
          body: !resource && config.bodyEnabled && !denied && !countOnly,
          skipReason: resource ? 'resource' : !config.bodyEnabled ? (bodyAllowed ? 'disabled' : 'no_dedicated_db') : denied ? 'sensitive_route' : null
        };
      }
      policyCache.set(key, policy);
    }
    return policy;
  };

  const sink = {
    policy: policyFor,
    snapshotRequest(request) {
      const contentType = String(request.headers['content-type'] || '');
      const headers = headersOf(request.headers, REQUEST_HEADERS);
      const length = num(request.headers['content-length'], 0);
      if (/multipart/i.test(contentType)) return { size: length, headers, skip: 'multipart' };
      const body = request.body;
      if (body === undefined || body === null) return { size: length, headers };
      if (Buffer.isBuffer(body)) return TEXTY.test(contentType) ? Object.assign(snapshotPart(body, contentType, true), { headers }) : { size: body.length, headers, skip: 'binary' };
      if (typeof body === 'object') {
        if (length > options.bodyRawLimit) return { size: length, headers, skip: 'too_large' };
        const serialized = JSON.stringify(body);
        // chunked 请求可能没有 content-length，序列化后再按实际大小判断
        if (!length) {
          const size = Buffer.byteLength(serialized);
          if (size > options.bodyRawLimit) return { size, headers, skip: 'too_large' };
        }
        return Object.assign(snapshotPart(serialized, 'application/json', true), { headers });
      }
      return Object.assign(snapshotPart(String(body), contentType || 'text/plain', true), { headers });
    },
    snapshotResponse(request, reply, payload, policy) {
      const contentType = String(reply.getHeader('content-type') || '');
      const headers = policy.body ? headersOf(name => reply.getHeader(name), RESPONSE_HEADERS) : null;
      if (payload === undefined || payload === null) return { size: 0, headers };
      const isBuffer = Buffer.isBuffer(payload);
      if (typeof payload !== 'string' && !isBuffer) return { size: num(reply.getHeader('content-length'), 0), headers, skip: 'stream' };
      const encoding = reply.getHeader('content-encoding');
      if ((encoding && encoding !== 'identity') || (contentType && !TEXTY.test(contentType)) || (isBuffer && !contentType)) return { size: sizeOf(payload), headers, skip: encoding ? 'encoded' : 'unsupported_type' };
      const head = isBuffer ? payload.subarray(0, 64).toString() : payload.slice(0, 64);
      return Object.assign(snapshotPart(payload, contentType || 'text/plain', policy.body), { headers, head });
    },
    complete(request, reply, audit, durationMs, forced) {
      const { policy, startedAt, traceId } = audit;
      const statusCode = reply.statusCode;
      let parsed = null;
      try {
        parsed = parseOutcome(request, reply, audit.response && audit.response.head);
      } catch (e) {}
      let outcome = 'success';
      if (forced) outcome = forced;
      else if (statusCode >= 500 || (parsed && parsed.serverError)) outcome = 'server_error';
      else if (statusCode >= 400) outcome = 'client_error';
      else if (parsed && parsed.failed) outcome = 'biz_error';
      const failed = outcome !== 'success';
      const slow = durationMs >= config.slowThresholdMs;

      if (policy.resource) return;

      countCall({ method: request.method, route: policy.route, outcome, slow, durationMs }, { time: startedAt });

      let actor = null;
      try {
        actor = normalizeActor(resolveActorFn(request));
      } catch (e) {}
      const sessionId = request.auditSessionId;
      const bizId = text(options.resolveBizId ? options.resolveBizId(request) : request.auditBizId, 128);
      if (actor && sessionId) bindActor(sessionId, actor, bizId, startedAt);
      if (actor) logs.tee.done(request, actor.actorId);
      if (outcome === 'server_error' && options.captureServerErrors !== false && supports('issues')) {
        const error = audit.error;
        audit.error = null;
        const sensitive = redactor.isDeniedRoute(policy.route);
        // 敏感路由的报错信息可能带有凭据，只保留类型与位置
        const source =
          error && !sensitive
            ? error
            : {
                name: (error && error.name) || `HTTP ${statusCode}`,
                message: `${request.method} ${policy.route} 返回 ${statusCode}`,
                stack:
                  error && typeof error.stack === 'string'
                    ? error.stack
                        .split('\n')
                        .filter(l => /^\s+at /.test(l))
                        .join('\n')
                    : null
              };
        try {
          pushError(source, Object.assign({ traceId, sessionId, bizId, route: policy.route, payload: { method: request.method, statusCode } }, actor || {}));
        } catch (e) {}
      }

      const ua = text(request.headers['user-agent'], 512);
      const common = Object.assign({ id: createId(startedAt), eventId: traceId, occurredAt: startedAt, receivedAt: startedAt, traceId, sessionId, bizId }, base, actor || {});

      if (policy.action) {
        try {
          const spec = policy.action;
          const targetId = typeof spec.target === 'function' ? spec.target(request) : spec.target ? readPath(request, spec.target) : (request.body && request.body.id) || (request.query && request.query.id);
          recordAction({
            ...common,
            eventId: undefined,
            action: spec.action,
            targetType: spec.targetType,
            targetId,
            result: failed ? 'failure' : 'success',
            changes: typeof spec.changes === 'function' ? spec.changes(request, reply) : undefined,
            ip: request.ip,
            ua,
            payload: { method: request.method, route: policy.route, statusCode, outcome }
          });
        } catch (err) {
          warn(err, '记录操作审计失败');
        }
      }

      if (policy.countOnly) return;
      const critical = failed || slow;
      const ratio = hashRatio(traceId);
      if (!critical && ratio >= config.apiSampleRate) return;

      const device = parseUserAgent(ua);
      const req = audit.request;
      const res = audit.response;
      const row = Object.assign(common, device, {
        direction: 'inbound',
        method: request.method,
        route: text(policy.route),
        path: text(redactor.redactPath(request.url, policy.route), 1024),
        statusCode,
        bizCode: parsed && parsed.bizCode != null ? text(parsed.bizCode, 64) : null,
        outcome,
        slow,
        durationMs: Math.round(durationMs),
        requestSize: req ? req.size : num(request.headers['content-length'], 0),
        responseSize: res ? res.size : num(reply.getHeader('content-length'), 0),
        ip: request.ip,
        ua,
        bodyState: 'skipped',
        bodyReason: policy.skipReason
      });
      const item = { kind: 'api_call', row, ip: request.ip, critical, category: critical ? 'e' : ratio < options.keepRatio ? 'k' : 'n' };
      let heavy = 0;
      if (policy.body) {
        const parts = [req, res].filter(Boolean);
        const hasContent = parts.some(p => p.raw);
        const skipped = parts.find(p => p.skip);
        const truncated = parts.some(p => p.truncated || p.skip);
        if (!hasContent) row.bodyReason = (skipped && skipped.skip) || (forced ? forced : 'empty');
        else {
          item.body = { request: req, response: res, truncated, reason: skipped ? skipped.skip : null };
          heavy = parts.reduce((sum, p) => sum + (p.raw ? p.raw.length : 0), 0);
        }
      }
      queue.push(critical ? 'critical' : 'normal', item, 800, heavy);
    }
  };

  // 服务端错误
  function captureError(error, opts = {}) {
    return pushError(error, Object.assign({}, opts, { counted: true, time: null }));
  }
  function pushError(error, { request, errorType = 'server', name, payload, fingerprint, traceId, bizId, sessionId, actorId, actorType, tenantId, route, counted, time } = {}) {
    if (!config.enabled) return null;
    const now = time || Date.now();
    const id = createId(now);
    const actor = normalizeActor(actorId != null ? { actorId, actorType, tenantId } : request ? safeActor(request) : null) || {};
    const message = text(redactor.redactText(String((error && error.message) || error || 'Unknown error').slice(0, 2000)), 1000);
    const type = text(errorType, 32);
    if (counted) countError(type, { time: now });
    const row = Object.assign({}, base, actor, {
      id,
      eventId: id,
      occurredAt: now,
      receivedAt: now,
      type: 'error',
      level: 'error',
      name: text(name || (error && error.name) || 'Error', 100),
      errorType: type,
      message,
      route: text(route || (request && request.routeOptions && request.routeOptions.url)),
      traceId: text(traceId || (request && request.auditTraceId), 64),
      sessionId: text(sessionId || (request && request.auditSessionId), 64),
      bizId: text(bizId || (request && request.auditBizId), 128),
      payload: Object.assign(payload ? redactor.redactObject(safeJson(JSON.stringify(payload)), { side: 'data' }) : {}, {
        errorType: type,
        message,
        stack: error && typeof error.stack === 'string' ? redactor.redactText(error.stack.slice(0, 8000)) : null
      })
    });
    delete row.payload.frames;
    delete row.payload.mappedStack;
    if (fingerprint) row.payload.fingerprint = text([].concat(fingerprint).join('|'), 200);
    return queue.push('critical', { kind: 'event', row }, 1500) ? row : null;
  }

  // 崩溃时同步落盘，下次启动补报
  const crashDir = options.crashDir || path.join(os.tmpdir(), `kne-audit-crash-${shortHash(`${process.cwd()}|${options.app}|${options.env}`)}`);
  let crashes = 0;
  // 忽略其他用户预置的目录
  const ownDir = () => !process.getuid || fs.lstatSync(crashDir).uid === process.getuid();
  const onCrash = (error, origin) => {
    try {
      // 宿主自行兜底未捕获异常时限制落盘次数
      if (!config.enabled || crashes++ >= 5) return;
      const clean = (v, max) => text(redactor.redactText(String(v || '').slice(0, max)), max);
      fs.mkdirSync(crashDir, { recursive: true, mode: 0o700 });
      if (!ownDir()) return;
      const info = {
        time: Date.now(),
        release: base.release,
        instanceId: base.instanceId,
        origin,
        name: clean((error && error.name) || 'Error', 100),
        message: clean((error && error.message) || error, 1000),
        stack: clean(error && error.stack, 8000)
      };
      fs.writeFileSync(path.join(crashDir, `${createTraceId()}.json`), JSON.stringify(info), { mode: 0o600 });
    } catch (e) {}
  };
  const recoverCrashes = () => {
    if (options.captureCrash === false) return;
    let files = [];
    try {
      if (!ownDir()) return;
      files = fs
        .readdirSync(crashDir)
        .filter(f => f.endsWith('.json'))
        .slice(0, 50);
    } catch (e) {
      return;
    }
    files.forEach(file => {
      try {
        const target = path.join(crashDir, file);
        const claimed = `${target}.${process.pid}`;
        fs.renameSync(target, claimed);
        const info = safeJson(fs.readFileSync(claimed, 'utf8'));
        fs.unlinkSync(claimed);
        if (!info || !(info.time > Date.now() - 2 * DAY) || info.time > Date.now()) return;
        const row = pushError(info, { errorType: 'crash', counted: true, time: info.time, payload: { origin: info.origin } });
        if (row) Object.assign(row, { release: info.release, instanceId: info.instanceId, receivedAt: Date.now() });
      } catch (e) {}
    });
  };

  // 出站调用：只记录摘要
  const trackOutbound = async ({ service, method = 'GET', url, route, request, getStatus } = {}, fn) => {
    if (!config.enabled) return fn();
    const startedAt = Date.now();
    const record = (statusCode, error) => {
      try {
        const durationMs = Date.now() - startedAt;
        let outcome = 'success';
        if (statusCode >= 500) outcome = 'server_error';
        else if (statusCode >= 400) outcome = 'client_error';
        else if (error) outcome = /timeout|timedout/i.test(`${error.code} ${error.name} ${error.message}`) ? 'timeout' : 'server_error';
        const slow = durationMs >= config.slowThresholdMs;
        const failed = outcome !== 'success';
        const traceId = (request && request.auditTraceId) || createTraceId();
        const ratio = hashRatio(traceId);
        let template = route;
        if (!template && url) {
          try {
            template = new URL(url).host + normalizeRoute(url);
          } catch (e) {
            template = normalizeRoute(url);
          }
        }
        const outMethod = text(String(method).toUpperCase(), 16);
        const outRoute = text([service, redactor.redactUrl(template || '')].filter(Boolean).join(' '));
        countStats({ direction: 'outbound', method: outMethod, route: outRoute, outcome, slow, durationMs }, { time: startedAt });
        if (!failed && !slow && ratio >= config.apiSampleRate) return;
        const id = createId(startedAt);
        const row = Object.assign({}, base, (request && normalizeActor(safeActor(request))) || {}, {
          id,
          eventId: id,
          occurredAt: startedAt,
          receivedAt: startedAt,
          traceId,
          sessionId: request && request.auditSessionId,
          bizId: request && request.auditBizId,
          direction: 'outbound',
          method: outMethod,
          route: outRoute,
          path: url ? text(redactor.redactUrl(String(url)), 1024) : null,
          statusCode,
          outcome,
          slow,
          durationMs,
          bodyState: 'skipped',
          bodyReason: 'outbound'
        });
        const critical = failed || slow;
        queue.push(critical ? 'critical' : 'normal', { kind: 'api_call', row, critical, category: critical ? 'e' : ratio < options.keepRatio ? 'k' : 'n' }, 800);
      } catch (e) {}
    };
    let result;
    try {
      result = await fn();
    } catch (error) {
      record(num((error && ((error.response && (error.response.status || error.response.statusCode)) || error.statusCode || error.status)) || null), error || new Error('failed'));
      throw error;
    }
    let status = null;
    try {
      status = num(getStatus ? getStatus(result) : result && (result.statusCode || result.status));
    } catch (e) {}
    record(status);
    return result;
  };

  // ---------- 操作审计 ----------
  let actionBuffer = [];
  let actionBytes = 0;
  let actionRunning = null;
  const ACTION_BUFFER_BYTES = 8 * MB;
  const ACTION_FIELD = 8000;
  const clipAction = row => {
    ['changes', 'payload'].forEach(key => {
      if (row[key] == null) return;
      if (JSON.stringify(row[key]).length > ACTION_FIELD) row[key] = { truncated: true };
    });
    return row;
  };
  const actionSize = row => JSON.stringify(row).length;
  const viewCache = new Lru(2000);

  const buildAction = input => {
    const request = input.request;
    const actor = normalizeActor(input.actorId ? input : request ? resolveActorFn(request) : null) || {};
    const now = Date.now();
    const id = createId(now);
    return Object.assign({}, base, {
      id,
      eventId: text(input.eventId, 64) || id,
      occurredAt: now,
      receivedAt: now,
      tenantId: text(input.tenantId, 128) || actor.tenantId || null,
      actorType: actor.actorType || null,
      actorId: actor.actorId || null,
      sessionId: text(input.sessionId, 64) || (request && request.auditSessionId) || null,
      traceId: text(input.traceId, 64) || (request && request.auditTraceId) || null,
      bizId: text(input.bizId, 128) || (request && request.auditBizId) || null,
      action: text(input.action, 128),
      targetType: text(input.targetType, 128),
      targetId: text(input.targetId, 255),
      result: input.result === 'failure' ? 'failure' : 'success',
      ip: text(input.ip || (request && request.ip), 64),
      ua: text(input.ua || (request && request.headers['user-agent']), 512),
      changes: input.changes == null ? null : redactor.redactObject(safeJson(JSON.stringify(input.changes)), { side: 'data' }),
      payload: input.payload == null ? null : redactor.redactObject(safeJson(JSON.stringify(input.payload)), { side: 'data' }),
      count: 1
    });
  };

  const flushActions = () => {
    if (actionRunning) return actionRunning;
    if (!actionBuffer.length || state.status !== 'ready') return Promise.resolve();
    actionRunning = (async () => {
      await null;
      try {
        while (actionBuffer.length) {
          const rows = actionBuffer.splice(0, 200);
          rows.forEach(row => (actionBytes -= actionSize(row)));
          try {
            if (reporter) await reporter.send(reporter.newBatch({ actions: rows }));
            else await store.insert('action', store.tables.action, rows);
          } catch (err) {
            if (err.permanent) {
              queue.stats.dropped.critical += rows.length;
              warn(err, '操作审计被审计中心拒绝');
              continue;
            }
            // 操作审计持续重试
            actionBuffer = rows.concat(actionBuffer).slice(0, options.actionBufferLimit);
            actionBytes = actionBuffer.reduce((sum, row) => sum + actionSize(row), 0);
            warn(err, '操作审计写入失败，稍后重试');
            return;
          }
        }
      } finally {
        actionRunning = null;
      }
    })();
    return actionRunning;
  };

  // 一律异步写入，不阻塞业务，也不参与业务事务
  const pushAction = row => {
    clipAction(row);
    const size = actionSize(row);
    if (actionBuffer.length >= options.actionBufferLimit || actionBytes + size > ACTION_BUFFER_BYTES) {
      warn(new Error('action buffer full'), `操作审计缓冲已满，丢弃: ${row.action}`);
      queue.stats.dropped.critical++;
      return null;
    }
    actionBuffer.push(row);
    actionBytes += size;
    if (!reporter && !actionRunning) setImmediate(flushActions);
    return row;
  };

  const recordAction = async input => {
    if (!input || !input.action) throw httpError(400, 'action 不能为空');
    return pushAction(buildAction(input));
  };

  // 同一人短时间重复查看合并为一条
  const recordView = async (request, action, targetType, targetId) => {
    const actor = normalizeActor(safeActor(request)) || {};
    const key = `${actor.actorId}|${action}|${targetType}|${targetId}`;
    const cached = viewCache.get(key);
    if (cached && Date.now() - cached.at < 10 * MINUTE) {
      cached.count++;
      store.update('action', store.tables.action, { count: cached.count }, '"id" = ?', [cached.id]).catch(() => {});
      return;
    }
    const row = await recordAction({ request, ...actor, action, targetType, targetId });
    if (row) viewCache.set(key, { id: row.id, at: Date.now(), count: 1 });
  };
  const safeActor = request => {
    try {
      return resolveActorFn(request);
    } catch (e) {
      return null;
    }
  };

  // ---------- 排障组件 ----------
  const sourcemaps = store && createSourcemaps({ options, store, storage, getConfig: () => config, warn });
  const issues = store && createIssues({ options, store, sourcemaps, stats, warn });
  const notifiers = store && options.alerting !== false ? createNotifiers(fastify, options) : null;
  const alerts = notifiers && createAlerts({ options, store, base, state, notifiers, warn, acquireLease: (name, ttl) => acquireLease(name, ttl) });

  // ---------- 清理 ----------
  const acquireLease = async (name, ttl) => {
    const now = Date.now();
    await store.insert('lease', store.tables.lease, [{ id: name, owner, expiresAt: now + ttl }]);
    const affected = await store.update('lease', store.tables.lease, { owner, expiresAt: now + ttl }, '"id" = ? AND ("owner" = ? OR "expires_at" < ?)', [name, owner, now]);
    return affected > 0;
  };

  const removeInBatches = async (table, where, params, deadline) => {
    let total = 0;
    for (;;) {
      if (Date.now() > deadline) {
        log.warn(`[audit] 清理 ${table} 未在时间预算内完成`);
        break;
      }
      const removed = await store.remove(`DELETE FROM ${tbl(table)} WHERE "id" IN (SELECT "id" FROM ${tbl(table)} WHERE ${where} LIMIT 2000)`, params);
      total += removed;
      if (removed < 2000) break;
    }
    return total;
  };

  const dropSegment = async (segment, reason) => {
    if (segment.kind === 'api_body') {
      const rows = await store.select(`SELECT "object_id" FROM ${tbl(segment.id)} WHERE "object_id" IS NOT NULL`).catch(err => {
        if (store.isMissingTable(err)) return [];
        throw err;
      });
      await storage.expire(rows.map(r => r.object_id));
    }
    await store.dropSegment(segment, reason);
  };

  const measureRollups = async () => (await Promise.all(['rollup', 'rollup_minute', 'api_stat'].map(kind => store.measureTable(kind === 'api_stat' ? kind : 'rollup', store.tables[kind])))).reduce((a, b) => a + b, 0);

  const measure = async () => {
    const usage = { body: 0, log: 0, light: 0, perf: 0, rollup: 0, sourcemap: 0 };
    for (const segment of store.getSegments()) {
      if (segment.droppedAt) continue;
      segment.bytes = await store.measureTable(segment.kind, segment.id).catch(() => 0);
      usage[capacityOf(segment.kind, segment.category)] += segment.bytes;
    }
    usage.rollup = await measureRollups();
    const objects = await storage.usage(['body', 'body-error']);
    const external = { body: objects.bytes, sourcemap: await sourcemaps.usedBytes() };
    state.objectBacklog = objects.backlog;
    state.usage = Object.keys(usage).map(category => ({ category, dbBytes: usage[category], objectBytes: external[category] || 0, limitBytes: config.capacityMB[category] * MB }));
    return state.usage;
  };

  const enforceCapacity = async now => {
    for (const item of await measure()) {
      let used = item.dbBytes + item.objectBytes;
      const { category, limitBytes } = item;
      if (used >= limitBytes * 0.8) log.warn(`[audit] ${category} 存储占用已达 ${Math.round((used / limitBytes) * 100)}%`);
      if (used > limitBytes) {
        if (category === 'sourcemap') used = await sourcemaps.evict();
        else if (category === 'rollup') {
          // 先淘汰一小时前的分钟汇总
          await removeInBatches(store.tables.rollup_minute, '"bucket" < ?', [now - HOUR], Date.now() + 10000);
          await removeInBatches(store.tables.api_stat, `"grain" = 'm' AND "bucket" < ?`, [now - HOUR], Date.now() + 10000);
          used = await measureRollups();
          if (used > limitBytes) {
            const [oldest] = await store.select(`SELECT MIN("bucket") AS b FROM ${tbl(store.tables.rollup)}`);
            const cutoff = Number(oldest.b) + Math.max(HOUR, (now - Number(oldest.b)) * (1 - (limitBytes * 0.9) / used));
            await removeInBatches(store.tables.rollup, '"bucket" < ?', [Math.min(cutoff, now - HOUR)], Date.now() + 20000);
            await removeInBatches(store.tables.api_stat, '"bucket" < ?', [Math.min(cutoff, now - HOUR)], Date.now() + 10000);
            used = await measureRollups();
          }
        } else {
          const rank = s => (s.category === 'e' ? 2 : s.category === 'k' ? 1 : 0);
          const victims = store
            .getSegments()
            .filter(s => !s.droppedAt && capacityOf(s.kind, s.category) === category && s.endAt <= now)
            .sort((a, b) => (rank(a) === 2) - (rank(b) === 2) || a.endAt - b.endAt || rank(a) - rank(b));
          for (const segment of victims) {
            if (used <= limitBytes) break;
            let freed = segment.bytes;
            if (segment.kind === 'api_body') {
              const [row] = await store.select(`SELECT COALESCE(SUM("bytes"),0) AS b FROM ${tbl(segment.id)} WHERE "object_id" IS NOT NULL`);
              freed += Number(row.b);
            }
            await dropSegment(segment, 'capacity');
            used -= freed;
            await recordAction({ actorType: 'system', actorId: 'audit', action: 'audit.evict', targetType: segment.kind, targetId: segment.id, payload: { freedBytes: freed, category } });
          }
        }
      }
      if (used > limitBytes) state.paused.add(category);
      else state.paused.delete(category);
    }
    if (state.paused.has('rollup')) counters.clear();
  };

  const runJobs = async deadline => {
    const jobs = await store.rawList('job', `WHERE "status" = 'pending' ORDER BY "created_at" LIMIT 5`);
    for (const job of jobs) {
      const { actorId, visitorId, app } = job.params;
      const scope = app ? [' AND "app" = ?', [app]] : ['', []];
      const owner = (actorId ? '"actor_id" = ?' : '"visitor_id" = ?') + scope[0];
      const ownerArgs = [actorId || visitorId, ...scope[1]];
      const sessionRows = await store.select(`SELECT "id" FROM ${tbl(store.tables.session)} WHERE ${owner}`, ownerArgs);
      const sessionIds = sessionRows.map(r => r.id);
      const filters = [];
      if (actorId) filters.push([owner, ownerArgs]);
      for (let i = 0; i < sessionIds.length; i += 200) {
        const chunk = sessionIds.slice(i, i + 200);
        // 同一会话内其他身份的服务端记录不在删除范围
        filters.push([`"session_id" IN (${chunk.map(() => '?').join(',')}) AND ("actor_id" IS NULL${actorId ? ' OR "actor_id" = ?' : ''})`, actorId ? [...chunk, actorId] : chunk]);
      }
      for (const segment of store.getSegments().filter(s => !s.droppedAt)) {
        const list = filters.slice();
        if (visitorId && segment.kind === 'event') list.push([owner, ownerArgs]);
        for (const [where, params] of list) {
          if (segment.kind === 'api_body') {
            const rows = await store.select(`SELECT "object_id" FROM ${tbl(segment.id)} WHERE ${where} AND "object_id" IS NOT NULL`, params);
            await storage.expire(rows.map(r => r.object_id));
          }
          await removeInBatches(segment.id, where, params, deadline);
        }
        if (Date.now() > deadline) return;
      }
      await removeInBatches(store.tables.session, owner, ownerArgs, deadline);
      bindings.clear();
      if (options.removeActionsOnPrivacyDelete) {
        for (const [where, params] of filters) await removeInBatches(store.tables.action, where, params, deadline);
      }
      if (Date.now() > deadline) return;
      await store.remove(`DELETE FROM ${tbl(store.tables.job)} WHERE "id" = ?`, [job.id]);
    }
  };

  let cleaning = null;
  const cleanup = ({ force = false } = {}) => {
    if (cleaning) return cleaning;
    cleaning = (async () => {
      await null;
      try {
        if (!force && !(await acquireLease('cleanup', options.cleanupInterval * 2))) {
          // 未持有租约的实例只根据占用情况决定是否暂停写入
          (await measure()).forEach(item => (item.dbBytes + item.objectBytes > item.limitBytes ? state.paused.add(item.category) : state.paused.delete(item.category)));
          return;
        }
        const now = Date.now();
        const deadline = now + options.cleanupBudget;
        await store.loadSegments();
        for (const segment of store.getSegments()) {
          if (!segment.droppedAt && segment.endAt + retentionOf(segment.kind, segment.category) <= now) await dropSegment(segment, 'expired');
        }
        // 预建下一段
        for (const [kind, categories] of [
          ['event', ['n', 'p']],
          ['api_call', ['n', 'k', 'e']],
          ['api_body', config.bodyEnabled ? ['n', 'e'] : []],
          ['log', config.logEnabled ? ['n', 'e'] : []]
        ]) {
          for (const category of categories) {
            const [, end] = rangeOf(kind, now);
            if (end - now <= HOUR) await store.ensureSegment(kind, category, end, end + spanOf(kind));
          }
        }
        const r = config.retentionDays;
        await removeInBatches(store.tables.action, '"occurred_at" < ?', [now - r.action * DAY], deadline);
        await removeInBatches(store.tables.session, '"last_seen_at" < ?', [now - r.session * DAY], deadline);
        await removeInBatches(store.tables.rollup, '"bucket" < ?', [now - r.rollup * DAY], deadline);
        await removeInBatches(store.tables.rollup_minute, '"bucket" < ?', [now - r.minute * DAY], deadline);
        await removeInBatches(store.tables.api_stat, `("grain" = 'm' AND "bucket" < ?) OR "bucket" < ?`, [now - r.minute * DAY, now - r.rollup * DAY], deadline);
        await removeInBatches(store.tables.issue, '"last_seen_at" < ?', [now - r.issue * DAY], deadline);
        await removeInBatches(store.tables.alert, `"status" = 'resolved' AND "resolved_at" < ?`, [now - r.alert * DAY], deadline);
        await removeInBatches(store.tables.script, '"last_seen_at" < ?', [now - 30 * DAY], deadline);
        await sourcemaps.cleanup(now);
        await removeInBatches(store.tables.segment, '"dropped_at" IS NOT NULL AND "dropped_at" < ?', [now - 60 * DAY], deadline);
        await enforceCapacity(now);
        await measure();
        await jobsNow();
        await storage.cleanup(now, Date.now() + Math.min(20000, options.cleanupBudget));
        if (!store.isPg && mode === 'dedicated') await store.execute('PRAGMA incremental_vacuum(2000)').catch(() => {});
        if (options.center) {
          await removeInBatches(store.tables.reporter, '"last_seen_at" < ?', [now - 7 * DAY], deadline);
          await loadUsage();
        }
        state.lastCleanupAt = now;
      } finally {
        cleaning = null;
      }
    })();
    return cleaning;
  };

  let jobsRunning = null;
  const jobsNow = () => {
    if (jobsRunning) return jobsRunning;
    jobsRunning = (async () => {
      await null;
      try {
        if (state.status !== 'ready' || !(await acquireLease('jobs', options.cleanupBudget + MINUTE))) return;
        await flush();
        await store.loadSegments();
        await runJobs(Date.now() + options.cleanupBudget);
      } finally {
        jobsRunning = null;
      }
    })();
    return jobsRunning;
  };

  const scheduleCleanup = () => setImmediate(() => cleanup().catch(err => warn(err, '清理失败')));

  const syncIdleSessions = () => {
    if (reporter) return flushRemoteBinds();
    if (state.status !== 'ready' || (!pendingBinds.size && !presence.size)) return sessionSync;
    return syncSessions([]).catch(err => warn(err, '会话同步失败'));
  };

  const flush = async () => {
    await queue.flush();
    await queue.flush();
    await syncIdleSessions();
    await sessionSync;
    await flushActions();
    await flushCounters().catch(err => warn(err, '汇总写入失败'));
  };

  const every = (ms, fn, message) => {
    const timer = setInterval(
      () =>
        Promise.resolve()
          .then(fn)
          .catch(err => warn(err, message)),
      ms
    );
    timer.unref();
    timers.push(timer);
  };

  let firstBeat = true;
  const heartbeat = async () => {
    const data = await reporter.heartbeat({ instanceId: base.instanceId, release: base.release, health: health() });
    Object.assign(base, { app: data.app, env: data.env });
    remoteFeatures = Array.isArray(data.features) ? data.features : [];
    applyConfig(data.config);
    if (firstBeat) recoverCrashes();
    firstBeat = false;
    if (typeof data.keepRatio === 'number') options.keepRatio = data.keepRatio;
    if (data.bodyRawLimit) options.bodyRawLimit = Math.min(rawLimit, data.bodyRawLimit);
    state.status = 'ready';
    state.error = null;
  };
  const rawLimit = options.bodyRawLimit;
  const hooksForStart = [];

  const start = async () => {
    if (reporter) {
      applyConfig({});
      state.status = 'ready';
      queue.start();
      const beat = () =>
        heartbeat().catch(err => {
          state.error = err.message;
          warn(err, '连接审计中心失败');
        });
      every(options.sessionInterval, syncIdleSessions, '上报会话身份失败');
      every(options.rollupInterval, flushCounters, '上报计数失败');
      every(1000, flushActions, '操作审计上报失败');
      every(options.refreshInterval, beat, '连接审计中心失败');
      return beat();
    }
    await loadUsage();
    for (const hook of hooksForStart) await hook();
    await store.loadSegments();
    await store.upgradeFixed();
    await store.upgradeSegments();
    await refreshConfig();
    state.status = 'ready';
    state.error = null;
    queue.start();
    recoverCrashes();
    if (alerts && options.alertInterval > 0) every(options.alertInterval, () => alerts.evaluateAll(), '告警评估失败');
    every(options.sessionInterval, syncIdleSessions, '会话同步失败');
    every(options.rollupInterval, () => state.status === 'ready' && flushCounters(), '汇总写入失败');
    every(5000, flushActions, '操作审计写入失败');
    every(options.refreshInterval, () => Promise.all([refreshConfig(), store.loadSegments(), loadUsage(), ...hooksForStart.map(hook => hook())]), '刷新配置失败');
    if (options.cleanupInterval > 0) {
      every(options.cleanupInterval, () => cleanup(), '清理失败');
      scheduleCleanup();
    }
  };

  const stop = async () => {
    timers.forEach(clearInterval);
    process.removeListener('uncaughtExceptionMonitor', onCrash);
    if (issues) issues.stop();
    queue.stop();
    let timeout;
    await Promise.race([
      Promise.all([state.status === 'ready' ? flush() : null, cleaning && cleaning.catch(() => {}), jobsRunning && jobsRunning.catch(() => {}), alerts && alerts.settle().catch(() => {})]),
      new Promise(r => (timeout = setTimeout(r, options.shutdownTimeout)))
    ]);
    clearTimeout(timeout);
    state.status = 'stopped';
    if (store && (options.cleanupInterval > 0 || (alerts && options.alertInterval > 0)))
      await Promise.race([store.remove(`DELETE FROM ${tbl(store.tables.lease)} WHERE "owner" = ?`, [owner]).catch(() => {}), new Promise(r => setTimeout(r, 1000).unref())]);
    geo.close();
    if (reporter) reporter.close();
  };

  const health = () => ({
    status: state.status,
    mode,
    error: state.error,
    queued: queue.stats.items,
    queuedBytes: queue.stats.bytes,
    written: queue.stats.written,
    failed: queue.stats.failed,
    dropped: Object.assign({}, queue.stats.dropped),
    breakerOpen: queue.breakerOpen(),
    lastCleanupAt: state.lastCleanupAt,
    paused: [...state.paused]
  });

  if (options.captureCrash !== false && (options.captureRequests ?? !options.center)) process.on('uncaughtExceptionMonitor', onCrash);

  const capabilities = () => {
    const s = storage.status();
    const maps = sourcemaps ? sourcemaps.status() : { enabled: false, reason: null };
    return {
      mode,
      center: !!options.center,
      body: config.bodyEnabled,
      bodyReason: config.bodyEnabled ? null : bodyAllowed ? 'body 采集已关闭' : '未配置独立审计库，body 采集默认关闭',
      storage: s.enabled,
      storageProvider: s.provider,
      storageReason: s.reason,
      logs: logsOn(),
      logsReason: !logAllowed
        ? bodyAllowed
          ? '日志采集未启用'
          : '未配置独立审计库，日志采集默认关闭'
        : !config.logEnabled
          ? '日志采集已关闭'
          : !logsOn()
            ? '日志采集不可用'
            : !state.logAttached && (options.captureRequests ?? !options.center)
              ? '未能接管宿主日志，请确认 Fastify logger 已开启或使用 createLogStream'
              : null,
      issues: true,
      alerts: !!alerts,
      sourcemap: maps.enabled,
      sourcemapReason: maps.enabled ? null : maps.reason,
      replay: false,
      planned: ['replay']
    };
  };

  return {
    options,
    store,
    storage,
    sink,
    base,
    mode,
    state,
    limits,
    queue,
    get config() {
      return config;
    },
    get redactor() {
      return redactor;
    },
    retentionOf,
    logs,
    stats,
    countStats,
    sourcemaps,
    alerts,
    notifiers,
    features: FEATURES,
    addLog: row => queue.push(isSevere(row.level) ? 'normal' : 'log', { kind: 'log', row }, 800),
    bindActor,
    pushAction,
    addCall: (item, heavy) => queue.push(item.critical ? 'critical' : 'normal', item, 800, heavy),
    appUsage: app => appUsage.get(app) || 0,
    loadUsage,
    useRegistry: ({ refresh, quota }) => {
      hooksForStart.push(refresh);
      quotaOf = quota;
    },
    runJobs: () => setImmediate(() => jobsNow().catch(err => warn(err, '删除任务执行失败'))),
    saveConfig,
    count,
    countHourly,
    countCall,
    countResource,
    countPage,
    countClientResources,
    countError,
    addEvent: (event, ip) => queue.push(event.type === 'error' ? 'critical' : 'normal', { kind: 'event', row: event, ip }, 600 + (event._size || 0)),
    touch: (sessionId, visitorId) => presence.size < 50000 && presence.set(sessionId, { visitorId, time: Date.now() }),
    isConflicted,
    recordAction,
    captureError,
    trackOutbound,
    recordView,
    resolveActor: request => normalizeActor(safeActor(request)),
    flush,
    cleanup,
    scheduleCleanup,
    measure,
    start,
    stop,
    health,
    capabilities,
    warn
  };
};

const normalizeActor = actor => {
  if (!actor || actor.actorId == null || actor.actorId === '') return null;
  return { actorType: text(actor.actorType, 64) || 'user', actorId: text(actor.actorId, 128), tenantId: text(actor.tenantId, 128) };
};

const readPath = (source, path) =>
  String(path)
    .split('.')
    .reduce((value, key) => (value == null ? undefined : value[key]), source);

module.exports = { createRuntime, ACTION_TEMPLATES, REQUEST_HEADERS, RESPONSE_HEADERS, normalizeActor, isResourceRequest };

function pick({ country, province, city }) {
  return { country, province, city };
}
