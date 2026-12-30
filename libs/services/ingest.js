const fp = require('fastify-plugin');
const { parseUserAgent, normalizeIp } = require('../utils/client-info');
const { shortHash } = require('../core/store');
const { DEBUG_ID } = require('../core/sourcemaps');
const { redactStack } = require('../utils/stack');
const { scopedId } = require('../core/registry');
const { MINUTE, HOUR, DAY, isValidId, text, num, int, clamp, httpError, safeJson, normalizeRoute, Lru } = require('../utils/common');

const TYPES = new Set(['track', 'error', 'client_api', 'perf', 'presence']);
const ERROR_TYPES = new Set(['js', 'promise', 'react', 'resource', 'api']);
const RESERVED = ['screenWidth', 'screenHeight', 'language', 'systemLanguage', 'referrer', 'utmSource', 'utmMedium', 'utmCampaign', 'label', 'bizId'];

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value, max) => (typeof value === 'string' ? text(value, max) : null);

module.exports = fp(async (fastify, options) => {
  const { runtime, registry } = fastify[options.name];
  // 宿主接口记录的是原始会话 ID，自身页面不按应用散列，前后端才能关联
  const sessionOf = (scope, id) => (scope && scope.id !== options.app ? scopedId(scope.id, id) : id);
  const seen = new Lru(50000);
  const limits = Object.assign({ ip: 3000, session: 600, app: 60000 }, options.rateLimit);
  let currentSlot = 0;
  let counters = new Map();

  // 每分钟事件数限流
  const allow = (key, cost, max) => {
    const current = counters.get(key) || 0;
    if (current + cost > max) return false;
    // 表满后只拒绝新键，已有键继续按各自额度计数
    if (!counters.has(key) && counters.size >= 100000) return false;
    counters.set(key, current + cost);
    return true;
  };

  let day = 0;
  let cardinals = {};
  // 与 @kne/audit-browser 的 isSampled 使用同一算法，SDK 已按配置过滤，服务端兜底
  const perfSampled = (sessionId, rate) => rate >= 1 || (rate > 0 && parseInt(sessionId.slice(0, 8), 16) / 0x100000000 < rate);

  const boundedIn = (scope, group, value, max) => {
    if (!value) return value;
    const key = `${scope}:${group}`;
    const set = cardinals[key] || (cardinals[key] = new Set());
    if (set.has(value)) return value;
    if (set.size >= max) return 'other';
    set.add(value);
    return value;
  };

  const known = (value, fallback, list) => (typeof value === 'string' && (value === fallback || (list || []).includes(value)) ? value : fallback);

  const scalars = (input, skip = []) => {
    const result = {};
    if (!isObject(input)) return result;
    let total = 0;
    for (const key of Object.keys(input)) {
      if (total >= 20) break;
      const value = input[key];
      const name = text(key, 64);
      if (!name || skip.includes(key) || name === '__proto__') continue;
      if (runtime.redactor.isSensitiveKey(name)) result[name] = value == null || value === '' ? null : '[REDACTED]';
      else if (typeof value === 'string') result[name] = runtime.redactor.redactText(text(value, 256) || '');
      else if (typeof value === 'number' && Number.isFinite(value)) result[name] = value;
      else if (typeof value === 'boolean') result[name] = value;
      else continue;
      total++;
    }
    return result;
  };

  const url = (value, max = 1024) => {
    const raw = str(value, max);
    return raw ? text(runtime.redactor.redactUrl(raw), max) : null;
  };
  const clean = (value, max) => {
    const raw = str(value, max);
    return raw ? text(runtime.redactor.redactText(raw), max) : null;
  };
  const intIn = (value, min, max) => {
    const n = int(value);
    return n === null ? null : clamp(n, min, max);
  };
  const apiTemplate = raw => {
    let host = '';
    try {
      if (/^https?:\/\//i.test(raw)) host = new URL(raw).origin;
    } catch (e) {
      return null;
    }
    return text(runtime.redactor.redactUrl(`${host}${normalizeRoute(raw) || ''}`), 300);
  };

  const ingest = async (input, { ip, ua, origin } = {}) => {
    const batch = typeof input === 'string' ? safeJson(input) : input;
    if (!isObject(batch) || !Array.isArray(batch.events)) throw httpError(400, '上报格式不正确');
    if (!isValidId(batch.visitorId) || !isValidId(batch.sessionId)) throw httpError(400, 'visitorId 或 sessionId 不合法');
    if (batch.events.length > 50) throw httpError(400, '单次最多上报 50 条事件');
    const total = batch.events.length;
    const config = runtime.config;
    if (!config.enabled || !config.clientEnabled) return { accepted: 0, rejected: total, resetSession: false };

    const now = Date.now();
    ip = text(normalizeIp(ip), 64);
    ua = str(ua, 512);
    const slot = Math.floor(now / MINUTE);
    if (slot !== currentSlot) {
      currentSlot = slot;
      counters = new Map();
    }
    const cost = Math.max(1, total);
    // 先按 IP 限流，避免随机 clientKey 在查库前打满刷新
    if (!allow(`i:${ip}`, cost, limits.ip)) throw httpError(429, '上报过于频繁');
    const scope = registry ? await registry.byClientKey(batch.clientKey, origin || '') : null;
    const app = scope ? scope.id : known(batch.app, options.app, options.allowedApps);
    const env = scope ? scope.env : known(batch.env, options.env, options.allowedEnvs);
    const bounded = (group, value, max) => boundedIn(app, group, value, max);
    if (Math.floor(now / DAY) !== day) {
      day = Math.floor(now / DAY);
      cardinals = {};
    }
    const batchSession = sessionOf(scope, batch.sessionId);
    if (!allow(`s:${batchSession}`, cost, limits.session) || (!scope && !allow(`a:${app}`, cost, limits.app))) throw httpError(429, '上报过于频繁');
    if (scope) registry.consume(scope, cost);
    if (runtime.state.status === 'degraded') throw httpError(503, '审计存储暂不可用');

    const device = parseUserAgent(ua);
    if (device.bot) return { accepted: 0, rejected: total, resetSession: false };

    const release = bounded('release', str(batch.release, 64) || options.release, 50);
    const context = isObject(batch.context) ? batch.context : {};
    const extra = scalars(context, RESERVED);
    const screen = intIn(context.screenWidth, 0, 20000);
    if (screen) Object.assign(extra, { screenWidth: screen, screenHeight: intIn(context.screenHeight, 0, 20000) });
    if (str(context.language, 32)) extra.language = str(context.language, 32);
    const hasExtra = Object.keys(extra).length > 0;
    const utm = {};
    ['utmSource', 'utmMedium', 'utmCampaign'].forEach(key => (utm[key] = bounded(key, clean(context[key], 100), 500)));
    const firstSeenAt = int(batch.firstSeenAt);
    const geo = { country: 'unknown', province: null, city: null };
    const dev = { browser: device.browser, os: device.os, deviceType: device.deviceType };
    const bizId = text(context.bizId, 128);
    const ctx = Object.assign(
      {
        ip,
        ua,
        ...dev,
        ...geo,
        isp: null,
        language: str(context.language, 32),
        systemLanguage: str(context.systemLanguage, 32),
        browserVersion: device.browserVersion,
        osVersion: device.osVersion,
        referrer: url(context.referrer),
        label: str(context.label, 100),
        bizId,
        firstSeenAt: firstSeenAt && firstSeenAt > 1e12 ? Math.min(firstSeenAt, now) : now
      },
      utm
    );

    let accepted = 0;
    let rejected = 0;
    for (const event of batch.events) {
      if (!isObject(event) || !TYPES.has(event.type) || !isValidId(event.eventId)) {
        rejected++;
        continue;
      }
      const rawSessionId = isValidId(event.sessionId) && event.sessionId !== batch.sessionId ? event.sessionId : batch.sessionId;
      const sessionId = sessionOf(scope, rawSessionId);
      const dedupe = scope ? `${app}:${event.eventId}` : event.eventId;
      if (event.type === 'presence') {
        runtime.touch(sessionId, batch.visitorId);
        accepted++;
        continue;
      }
      if (seen.has(dedupe)) {
        accepted++;
        continue;
      }
      const data = isObject(event.payload) ? event.payload : {};
      let name = str(event.name, 200);
      if (!name && event.type !== 'client_api') {
        rejected++;
        continue;
      }
      let occurredAt = int(event.occurredAt);
      // 允许离线补报 24 小时内的事件，偏差过大按接收时间
      if (!occurredAt || occurredAt > now + MINUTE || occurredAt < now - DAY) occurredAt = now;
      occurredAt = Math.min(occurredAt, now);
      const pageUrl = url(event.pageUrl);
      const rawRoute = str(event.route, 200) || pageUrl;
      const route = bounded('route', rawRoute ? text(runtime.redactor.redactUrl(normalizeRoute(rawRoute) || '/'), 200) : null, 1000) || '/';
      let level = 'info';
      let errorType = null;
      let message = null;
      let payload;
      let metric = null;

      if (event.type === 'error') {
        level = 'error';
        errorType = ERROR_TYPES.has(data.errorType) ? data.errorType : 'js';
        message = clean(data.message, 1000);
        name = bounded('error', clean(name, 100), 500);
        payload = { errorType, message, stack: redactStack(runtime.redactor, str(data.stack, 8000)), source: url(data.source, 500), lineno: intIn(data.lineno, 0, 1e9), colno: intIn(data.colno, 0, 1e9) };
        const fingerprint = clean(data.fingerprint, 200);
        if (fingerprint) payload.fingerprint = fingerprint;
        const componentStack = clean(data.componentStack, 4000);
        if (componentStack) payload.componentStack = componentStack;
        if (isObject(data.debugIds)) {
          const ids = {};
          Object.keys(data.debugIds)
            .slice(0, 10)
            .forEach(key => {
              const script = str(key, 1000);
              const id = data.debugIds[key];
              if (script && /^https?:\/\//i.test(script) && typeof id === 'string' && DEBUG_ID.test(id)) ids[runtime.redactor.redactText(script.split(/[?#]/)[0])] = id.toLowerCase();
            });
          if (Object.keys(ids).length) payload.debugIds = ids;
        }
        metric = 'error';
      } else if (event.type === 'perf') {
        // 性能单独采样，未命中的会话不计数也不存明细；用原始会话 ID，避免中心散列后再采一次
        if (!perfSampled(rawSessionId, runtime.config.perfSampleRate)) {
          accepted++;
          continue;
        }
        if (name === 'navigation') {
          payload = {
            ttfb: intIn(data.ttfb, 0, 600000),
            fp: intIn(data.fp, 0, 600000),
            fcp: intIn(data.fcp, 0, 600000),
            lcp: intIn(data.lcp, 0, 600000),
            domReady: intIn(data.domReady, 0, 600000),
            load: intIn(data.load, 0, 600000)
          };
          runtime.countPage(payload, { app, env, route: bounded('navRoute', route, 1000), time: occurredAt });
        } else if (name === 'resources') {
          const items = (Array.isArray(data.items) ? data.items : [])
            .slice(0, 50)
            .map(item => {
              if (!isObject(item)) return null;
              const resourceUrl = url(item.url, 500);
              if (!resourceUrl) return null;
              return {
                url: bounded('resource', text(resourceUrl.split('?')[0], 200), 1000),
                durationMs: intIn(item.durationMs, 0, 600000) || 0,
                bytes: intIn(item.bytes, 0, 1e9),
                failed: item.failed === true
              };
            })
            .filter(Boolean);
          payload = {
            calls: intIn(data.calls, 0, 5000) || items.length,
            errors: intIn(data.errors, 0, 5000) || 0,
            slow: intIn(data.slow, 0, 5000) || 0,
            durationMs: intIn(data.durationMs, 0, 1e9) || 0,
            items
          };
          runtime.countClientResources(payload, { app, env, time: occurredAt });
        } else {
          rejected++;
          continue;
        }
      } else if (event.type === 'client_api') {
        const method = (str(data.method, 10) || 'GET').toUpperCase();
        const target = apiTemplate(str(data.url, 1024) || '');
        const statusCode = intIn(data.statusCode, 0, 999) || 0;
        const error = clean(data.error, 200);
        name = bounded('name', `${method} ${target || 'unknown'}`, 1000);
        payload = { method, url: target, statusCode, durationMs: intIn(data.durationMs, 0, HOUR), error };
        message = error;
        level = error || statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
      } else if (event.type === 'track' && name === 'pageleave') {
        payload = { durationMs: intIn(num(data.durationMs, 0), 0, 30 * MINUTE) };
      } else if (event.type === 'track' && name === 'pageview') {
        payload = scalars(data);
        metric = 'pv';
      } else {
        payload = scalars(data);
        name = bounded('name', clean(name, 100), 1000);
      }
      if (hasExtra) payload.context = extra;

      const row = {
        // 由 eventId 派生，跨实例重试也幂等
        id: occurredAt.toString(16).padStart(12, '0') + shortHash(dedupe) + event.eventId.slice(-4),
        eventId: event.eventId,
        occurredAt,
        receivedAt: now,
        app,
        env,
        release,
        instanceId: options.instanceId,
        traceId: isValidId(event.traceId) ? event.traceId : null,
        sessionId,
        visitorId: batch.visitorId,
        bizId,
        type: event.type,
        name,
        level,
        errorType,
        message,
        pageUrl,
        route,
        referrer: url(event.referrer),
        payload,
        ...dev,
        ...geo,
        ...utm,
        _session: Object.assign({}, ctx),
        _size: JSON.stringify(payload).length
      };
      if (metric === 'error') runtime.countError(errorType, { app, env, time: occurredAt });
      else if (metric) runtime.count(metric, { app, env, time: occurredAt });
      else if (event.type === 'track' || event.type === 'perf') runtime.stats.count('event', { app, env, time: occurredAt, dim: name });
      if (metric === 'pv') runtime.count('pv_route', { app, env, time: occurredAt, dim: route });
      seen.set(dedupe, 1);
      if (runtime.addEvent(row, ip)) accepted++;
      else rejected++;
    }
    return { accepted, rejected, resetSession: await runtime.isConflicted(batchSession) };
  };

  const clientConfig = async ({ clientKey, origin, ip } = {}) => {
    const slot = Math.floor(Date.now() / MINUTE);
    if (slot !== currentSlot) {
      currentSlot = slot;
      counters = new Map();
    }
    // 配置接口公开，先按 IP 限流，避免随机 clientKey 反复查注册表
    if (!allow(`c:${text(normalizeIp(ip), 64)}`, 1, limits.ip)) throw httpError(429, '请求过于频繁');
    const result = Object.assign({ flushInterval: 5000, batchSize: 20, presenceInterval: MINUTE, sessionTimeout: 30 * MINUTE, configInterval: 5 * MINUTE }, options.clientConfig, {
      enabled: !!(runtime.config.enabled && runtime.config.clientEnabled),
      sampleRate: runtime.config.clientSampleRate,
      perfSampleRate: runtime.config.perfSampleRate
    });
    if (registry) {
      try {
        await registry.byClientKey(clientKey, origin || undefined);
      } catch (err) {
        if (err.statusCode === 503) throw err;
        result.enabled = false;
      }
    }
    return result;
  };

  fastify[options.name].services.ingest = { ingest, clientConfig };
});
