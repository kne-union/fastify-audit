const fp = require('fastify-plugin');
const { scopedId } = require('../core/registry');
const { shortHash } = require('../core/store');
const logUtil = require('../utils/log');
const { FIELDS } = require('../utils/stats');
const { REQUEST_HEADERS, RESPONSE_HEADERS, normalizeActor, isResourceRequest } = require('../core/runtime');
const { parseUserAgent, normalizeIp } = require('../utils/client-info');
const { DAY, createId, createTraceId, hashRatio, text, int, clamp, httpError, Lru } = require('../utils/common');

const OUTCOMES = ['success', 'biz_error', 'client_error', 'server_error', 'aborted', 'timeout'];
const METRICS = ['api', 'api_error', 'error', 'pv', 'res', 'res_error', 'nav', 'nav_ttfb', 'nav_ttfb_n', 'nav_fp', 'nav_fp_n', 'nav_fcp', 'nav_fcp_n', 'nav_lcp', 'nav_lcp_n', 'nav_dom', 'nav_dom_n', 'nav_load', 'nav_load_n'];
const DIM_METRICS = [
  'pv_route',
  'api_route',
  'api_route_ms',
  'api_route_slow',
  'api_route_error',
  'api_outcome',
  'error_type',
  'res_route',
  'res_route_ms',
  'res_route_slow',
  'res_route_error',
  'res_route_bytes',
  'res_route_bytes_n',
  'nav_route'
].concat(...['ttfb', 'fcp', 'lcp', 'load'].map(key => [`nav_route_${key}`, `nav_route_${key}_n`]));
const MAX_ITEMS = 2000;
const STAT_METRICS = ['pv', 'api', 'api_error', 'error', 'dropped', 'error_type', 'event'];

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const listOf = value => (Array.isArray(value) ? value : []);

module.exports = fp(async (fastify, options) => {
  const { runtime, services, registry } = fastify[options.name];

  const log = (request, action, targetId, payload) => runtime.recordAction({ request, action, targetType: 'app', targetId, payload });
  const ensure = () => {
    if (!registry) throw httpError(400, '仅独立审计中心支持接入应用管理');
    if (runtime.state.status !== 'ready') throw httpError(503, '审计存储暂不可用');
  };

  services.app = {
    list: async () => {
      if (!registry) return { center: false, selfApp: options.app, features: runtime.features, pageData: [] };
      ensure();
      return { center: true, selfApp: options.app, features: runtime.features, pageData: await registry.list() };
    },
    create: async (input = {}, request) => {
      ensure();
      const result = await registry.create(input || {});
      await log(request, 'audit.createApp', result.app.app);
      return result;
    },
    save: async (input, request) => {
      ensure();
      const result = await registry.save(input || {});
      await log(request, 'audit.updateApp', result.app, { changed: Object.keys(input) });
      return result;
    },
    remove: async (input, request) => {
      ensure();
      await registry.remove(input || {});
      await log(request, 'audit.removeApp', input.app);
      return {};
    },
    createKey: async (input, request) => {
      ensure();
      const result = await registry.createKey(input || {});
      await log(request, 'audit.createAppKey', result.app.app);
      return result;
    },
    removeKey: async (input, request) => {
      ensure();
      const result = await registry.removeKey(input || {});
      await log(request, 'audit.removeAppKey', result.app, { keyId: input.keyId });
      return result;
    }
  };

  if (!registry) return;
  const batches = new Lru(50000);
  const versions = new Map();
  let versionDay = 0;
  const releaseOf = (app, value) => {
    const release = text(value, 64);
    if (!release) return null;
    const day = Math.floor(Date.now() / DAY);
    if (day !== versionDay) {
      versionDay = day;
      versions.clear();
    }
    const set = versions.get(app) || new Set();
    versions.set(app, set);
    if (!set.has(release) && set.size >= 50) return 'other';
    set.add(release);
    return release;
  };

  const ingest = (app, batch) => {
    if (!isObject(batch)) throw httpError(400, '上报格式不正确');
    const groups = ['calls', 'events', 'actions', 'binds', 'counters', 'logs', 'stats'].map(k => listOf(batch[k]));
    const total = groups.reduce((sum, g) => sum + g.length, 0);
    if (total > MAX_ITEMS) throw httpError(413, `单批最多 ${MAX_ITEMS} 条`);
    const [calls, events, actions, binds, counters, logs, stats] = groups;
    registry.consume(app, Math.max(1, calls.length + events.length + actions.length + logs.length));

    const batchKey = text(batch.batchId, 64) && `${app.id}:${text(batch.batchId, 64)}`;
    if (batchKey && batches.has(batchKey)) return { accepted: 0, rejected: 0, duplicate: true };
    if (batchKey) batches.set(batchKey, 1);

    const now = Date.now();
    const { redactor, config } = runtime;
    const result = { accepted: 0, rejected: 0 };
    const done = ok => result[ok ? 'accepted' : 'rejected']++;
    const timeOf = (value, maxAge) => {
      const t = int(value);
      return t && t <= now + 5 * 60000 && t >= now - maxAge ? t : now;
    };
    const env = { app: app.id, env: app.env };
    const data = value => (value && typeof value === 'object' ? redactor.redactObject(value, { side: 'data' }) : null);
    const clean = (value, max) => {
      const raw = text(value, max);
      return raw ? text(redactor.redactText(raw), max) : null;
    };
    const size = value => {
      const n = int(value);
      return n === null ? null : clamp(n, 0, 1e12);
    };

    const common = (item, maxAge) => {
      const occurredAt = timeOf(item.occurredAt, maxAge);
      const source = text(item.id, 64) || text(item.eventId, 64);
      const id = source ? occurredAt.toString(16).padStart(12, '0') + scopedId(app.id, source).slice(0, 20) : createId(occurredAt);
      return Object.assign({ actorType: null, actorId: null, tenantId: null }, normalizeActor(item), env, {
        id,
        eventId: text(item.eventId, 64) || id,
        occurredAt,
        receivedAt: now,
        release: releaseOf(app.id, item.release || batch.release),
        instanceId: text(item.instanceId || batch.instanceId, 128),
        sessionId: scopedId(app.id, text(item.sessionId, 64)),
        traceId: text(item.traceId, 64),
        bizId: text(item.bizId, 128)
      });
    };

    const sideOf = (side, part, names, route) => {
      const headers = {};
      const input = isObject(part) && isObject(part.headers) ? part.headers : {};
      names.forEach(name => {
        const value = text(input[name], 512);
        if (value) headers[name] = name === 'referer' || name === 'location' ? redactor.redactUrl(value) : value;
      });
      let body = isObject(part) && part.body !== undefined ? part.body : null;
      if (typeof body === 'string') {
        const trimmed = body.trim();
        if (/^[[{]/.test(trimmed)) {
          // 字符串形式的 JSON 同样按结构脱敏，无法解析则丢弃
          try {
            body = JSON.parse(trimmed);
          } catch (e) {
            if (/^\s*(\{|\[\s*[[{"])/.test(trimmed)) body = null;
          }
        }
      }
      return { headers, body: body === null ? null : redactor.redactObject(body, { side, route: route || '' }) };
    };

    binds.forEach(item => {
      const actor = isObject(item) && normalizeActor(item);
      const sessionId = actor && scopedId(app.id, text(item.sessionId, 64));
      if (!sessionId) return done(false);
      runtime.bindActor(sessionId, actor, text(item.bizId, 128), timeOf(item.time, DAY), app.id);
      done(true);
    });

    actions.forEach(item => {
      const action = isObject(item) && text(item.action, 128);
      if (!action) return done(false);
      done(
        runtime.pushAction(
          Object.assign(common(item, 30 * DAY), {
            action,
            targetType: text(item.targetType, 128),
            targetId: text(item.targetId, 255),
            result: item.result === 'failure' ? 'failure' : 'success',
            changes: data(item.changes),
            payload: data(item.payload),
            ip: text(normalizeIp(item.ip), 64),
            ua: text(item.ua, 512),
            count: 1
          })
        )
      );
    });

    if (!config.enabled) {
      result.rejected += calls.length + events.length + counters.length + logs.length + stats.length;
      return result;
    }

    counters.forEach(item => {
      const value = isObject(item) && int(item.value);
      if (!value || value < 0 || !(METRICS.includes(item.metric) || DIM_METRICS.includes(item.metric))) return done(false);
      const n = Math.min(value, item.metric === 'api_route_ms' || item.metric === 'res_route_ms' || item.metric === 'res_route_bytes' || /^nav_/.test(item.metric) ? 1e12 : 1e9);
      const dim = DIM_METRICS.includes(item.metric) ? text(redactor.redactUrl(text(item.dim, 200) || 'other'), 200) : '';
      const time = timeOf(item.bucket, config.retentionDays.rollup * DAY);
      // 带 minute 标记的采集端单独上报分钟计数
      if (batch.minute === true) runtime.countHourly(item.metric, Object.assign({ dim, value: n, time }, env));
      else runtime.count(item.metric, Object.assign({ dim, value: n, time: Math.floor(time / 3600000) === Math.floor(now / 3600000) ? now : time }, env));
      done(true);
    });

    stats.forEach(item => {
      if (!isObject(item)) return done(false);
      const time = timeOf(item.bucket, 2 * DAY);
      if (item.metric !== undefined) {
        const value = size(item.value);
        if (!value || !STAT_METRICS.includes(item.metric)) return done(false);
        const dim = item.metric === 'error_type' || item.metric === 'event' ? clean(item.dim, 100) || 'other' : '';
        runtime.stats.count(item.metric, Object.assign({ dim, time, value: Math.min(value, 1e9) }, env));
        return done(true);
      }
      if (!size(item.calls)) return done(false);
      const row = Object.assign({ bucket: time, direction: item.direction === 'outbound' ? 'outbound' : 'inbound', dim: text(redactor.redactUrl(text(item.dim, 200) || 'other'), 200) }, env);
      FIELDS.forEach(f => (row[f] = size(item[f]) || 0));
      runtime.stats.addCallStats(row);
      done(true);
    });

    logs.forEach(item => {
      if (!isObject(item) || !config.logEnabled) return done(false);
      const { id, occurredAt, receivedAt, release, instanceId, sessionId, traceId, actorId } = common(item, 2 * DAY);
      const built = logUtil.buildLog(redactor, { level: item.level, message: typeof item.message === 'string' ? item.message : '', module: item.module, payload: isObject(item.payload) ? item.payload : null });
      if (!built.message && !built.payload) return done(false);
      const route = text(redactor.redactUrl(text(item.route, 255) || ''), 255);
      done(runtime.addLog(Object.assign({ id, occurredAt, receivedAt, release, instanceId, sessionId, traceId, actorId, route }, env, built, { truncated: built.truncated || item.truncated === true })));
    });
    // 直接调用接口且未单独上报计数的接入方，按收到的明细计数
    const autoCount = batch.counted !== true && !counters.length;

    calls.forEach(item => {
      if (!isObject(item)) return done(false);
      const base = common(item, 2 * DAY);
      const statusCode = int(item.statusCode);
      const outcome = OUTCOMES.includes(item.outcome) ? item.outcome : statusCode >= 500 ? 'server_error' : statusCode >= 400 ? 'client_error' : 'success';
      const durationMs = size(item.durationMs) || 0;
      const slow = typeof item.slow === 'boolean' ? item.slow : durationMs >= config.slowThresholdMs;
      const critical = outcome !== 'success' || slow;
      const direction = item.direction === 'outbound' ? 'outbound' : 'inbound';
      const route = text(redactor.redactUrl(text(item.route, 255) || ''), 255);
      const path = text(item.path, 1024);
      const ua = text(item.ua, 512);
      const ip = text(normalizeIp(item.ip), 64);
      const traceId = base.traceId || createTraceId();
      const row = Object.assign(base, parseUserAgent(ua), {
        traceId,
        direction,
        method: (text(item.method, 16) || 'GET').toUpperCase(),
        route,
        path: path ? text(redactor.redactPath(path, route), 1024) : null,
        statusCode: statusCode === null ? null : clamp(statusCode, 0, 999),
        bizCode: text(item.bizCode, 64),
        outcome,
        slow,
        durationMs,
        requestSize: size(item.requestSize),
        responseSize: size(item.responseSize),
        ip,
        ua,
        country: 'unknown',
        bodyState: item.bodyState === 'dropped' ? 'dropped' : 'skipped',
        bodyReason: text(item.bodyReason, 64) || 'empty'
      });
      if (direction === 'inbound' && isResourceRequest(route, path)) {
        if (autoCount) runtime.countResource(Object.assign({}, row, { path: row.path || route }), Object.assign({ time: row.occurredAt }, env));
        return done(true);
      }
      if (autoCount && direction === 'inbound') {
        runtime.countCall(row, Object.assign({ time: row.occurredAt }, env));
      } else if (batch.minute !== true) {
        // 旧版采集端不上报耗时分布，按明细近似
        runtime.countStats(row, Object.assign({ time: row.occurredAt }, env));
      }
      if (direction === 'inbound' && row.actorId && row.sessionId && batch.counted !== true) runtime.bindActor(row.sessionId, normalizeActor(row), row.bizId, row.occurredAt, app.id);
      const entry = { kind: 'api_call', row, ip, critical, category: critical ? 'e' : hashRatio(traceId) < options.keepRatio ? 'k' : 'n' };
      let heavy = 0;
      if (isObject(item.body)) {
        if (!config.bodyEnabled) Object.assign(row, { bodyState: 'skipped', bodyReason: 'disabled' });
        else if (redactor.isDeniedRoute(route) || (path && redactor.isDeniedRoute(path.split('?')[0]))) Object.assign(row, { bodyState: 'skipped', bodyReason: 'sensitive_route' });
        else {
          const length = JSON.stringify(item.body).length;
          if (length > options.bodyRawLimit * 2 + 8192) Object.assign(row, { bodyState: 'skipped', bodyReason: 'too_large' });
          else {
            heavy = length;
            entry.body = {
              content: { request: sideOf('request', item.body.request, REQUEST_HEADERS, route), response: sideOf('response', item.body.response, RESPONSE_HEADERS, route) },
              truncated: !!item.body.truncated,
              reason: text(item.body.reason, 64)
            };
          }
        }
      }
      done(runtime.addCall(entry, heavy));
    });

    events.forEach(item => {
      if (!isObject(item) || !['error', 'track', 'perf'].includes(item.type || 'error')) return done(false);
      const type = item.type || 'error';
      const base = common(item, 2 * DAY);
      const payload = data(item.payload);
      const row = Object.assign(base, {
        visitorId: text(item.visitorId, 64),
        type,
        name: clean(item.name, 100) || (type === 'error' ? 'Error' : 'event'),
        level: ['info', 'warn', 'error'].includes(item.level) ? item.level : type === 'error' ? 'error' : 'info',
        errorType: type === 'error' ? text(item.errorType, 32) || 'server' : null,
        message: clean(item.message, 1000),
        pageUrl: text(redactor.redactUrl(text(item.pageUrl, 1024) || ''), 1024),
        route: text(redactor.redactUrl(text(item.route, 255) || ''), 255),
        referrer: text(redactor.redactUrl(text(item.referrer, 1024) || ''), 1024),
        payload: payload && JSON.stringify(payload).length <= 16384 ? payload : null
      });
      if (row.payload && !isObject(row.payload) && type === 'error') row.payload = null;
      if (isObject(row.payload) && type === 'error') {
        delete row.payload.frames;
        delete row.payload.mappedStack;
        if (row.payload.fingerprint) row.payload.fingerprint = text([].concat(row.payload.fingerprint).join('|'), 200);
      }
      if (type !== 'error') runtime.stats.count('event', Object.assign({ time: row.occurredAt, dim: row.name }, env));
      if (autoCount && type === 'error') runtime.countError(row.errorType, Object.assign({ time: row.occurredAt }, env));
      done(runtime.addEvent(row, null));
    });
    return result;
  };

  const heartbeat = async (app, input = {}) => {
    const instanceId = text(input && input.instanceId, 128);
    if (instanceId) {
      const health = isObject(input.health) ? input.health : {};
      const pickNum = k => [k, int(health[k], 0)];
      const dropped = {};
      Object.entries(isObject(health.dropped) ? health.dropped : {})
        .slice(0, 10)
        .forEach(([k, v]) => (dropped[String(k).slice(0, 32)] = int(v, 0)));
      await runtime.store.upsert(
        'reporter',
        [
          {
            id: shortHash(`${app.id}:${instanceId}`),
            app: app.id,
            instanceId,
            release: text(input.release, 64),
            lastSeenAt: Date.now(),
            health: Object.assign(Object.fromEntries(['queued', 'queuedBytes', 'written', 'failed'].map(pickNum)), {
              status: health.error ? 'degraded' : 'ready',
              mode: 'remote',
              error: text(health.error, 300),
              dropped,
              breakerOpen: !!health.breakerOpen,
              lastCleanupAt: null,
              paused: []
            })
          }
        ],
        ['release', 'lastSeenAt', 'health']
      );
    }
    const { enabled, bodyEnabled, logEnabled, apiSampleRate, clientEnabled, clientSampleRate, perfSampleRate, slowThresholdMs, excludeRoutes, countOnlyRoutes, redactKeys } = runtime.config;
    return {
      app: app.id,
      env: app.env,
      features: runtime.features,
      config: { enabled, bodyEnabled, logEnabled, apiSampleRate, clientEnabled, clientSampleRate, perfSampleRate, slowThresholdMs, excludeRoutes, countOnlyRoutes, redactKeys },
      keepRatio: options.keepRatio,
      bodyRawLimit: options.bodyRawLimit
    };
  };

  services.serverIngest = { ingest, heartbeat };
});
