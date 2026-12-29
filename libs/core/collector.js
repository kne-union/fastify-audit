const { createTraceId, isValidId, text, Lru } = require('../utils/common');

const SYMBOL = Symbol.for('kne.audit.collector');
const STATE = Symbol('auditState');

const TRACE_HEADER = 'x-audit-trace-id';
const SESSION_HEADER = 'x-audit-session-id';
const BIZ_HEADER = 'x-audit-biz-id';

const append = (hooks, hook) => (hooks ? [].concat(hooks, hook) : [hook]);

/**
 * 前置采集入口。在任何路由注册前调用，才能覆盖先注册的插件路由。
 * @param {FastifyInstance} fastify
 */
const createCollector = fastify => {
  if (fastify[SYMBOL]) return fastify[SYMBOL];

  const seen = new Lru(20000);
  const collector = { sink: null };

  const pickTraceId = request => {
    const generated = request.raw.auditGeneratedId;
    const incoming = generated || request.headers[TRACE_HEADER];
    // 已使用过的 traceId 不再接受，避免不同请求被串在一起
    if (isValidId(incoming) && !seen.has(incoming)) {
      seen.set(incoming, 1);
      return incoming;
    }
    return createTraceId();
  };

  const begin = (request, reply) => {
    const sink = collector.sink;
    if (!sink) return null;
    let policy;
    try {
      policy = sink.policy(request);
    } catch (e) {
      return null;
    }
    if (!policy) return null;
    const state = {
      traceId: request.auditTraceId,
      startedAt: Date.now(),
      start: process.hrtime.bigint(),
      policy,
      done: false,
      response: null,
      request: null
    };
    request[STATE] = state;
    reply.header(TRACE_HEADER, state.traceId);
    const raw = reply.raw;
    raw.once('close', () => {
      if (!state.done && !raw.writableFinished) finish(request, reply, state, 'aborted');
    });
    return state;
  };

  const finish = (request, reply, state, forced) => {
    if (!state || state.done) return;
    state.done = true;
    const durationMs = Number(process.hrtime.bigint() - state.start) / 1e6;
    try {
      collector.sink && collector.sink.complete(request, reply, state, durationMs, forced);
    } catch (e) {}
    state.request = null;
    state.response = null;
  };

  function onRequest(request, reply, done) {
    request.auditTraceId = pickTraceId(request);
    const sessionId = request.headers[SESSION_HEADER];
    request.auditSessionId = isValidId(sessionId) ? sessionId : null;
    request.auditBizId = text(request.headers[BIZ_HEADER], 128);
    begin(request, reply);
    done();
  }

  function preHandler(request, reply, done) {
    const state = request[STATE];
    if (state && state.policy.body && collector.sink) {
      try {
        state.request = collector.sink.snapshotRequest(request);
      } catch (e) {
        state.request = { skip: 'snapshot_failed' };
      }
    }
    done();
  }

  // 作为路由级 hook 追加在末尾，执行时全局 onSend 已完成包装
  function onSend(request, reply, payload, done) {
    const state = request[STATE];
    if (state && collector.sink) {
      const exposed = reply.getHeader('access-control-expose-headers');
      if (request.headers.origin && exposed !== '*') reply.header('access-control-expose-headers', exposed ? `${exposed}, ${TRACE_HEADER}` : TRACE_HEADER);
      try {
        // 校验失败时 preHandler 不会执行，这里补抓请求
        if (state.policy.body && !state.request) state.request = collector.sink.snapshotRequest(request);
        state.response = collector.sink.snapshotResponse(request, reply, payload, state.policy);
      } catch (e) {
        state.response = { skip: 'snapshot_failed' };
      }
    }
    done(null, payload);
  }

  function onResponse(request, reply, done) {
    finish(request, reply, request[STATE]);
    done();
  }

  function onTimeout(request, reply, done) {
    finish(request, reply, request[STATE], 'timeout');
    done();
  }

  fastify.decorateRequest('auditTraceId', null);
  fastify.decorateRequest('auditSessionId', null);
  fastify.decorateRequest('auditBizId', null);

  fastify.addHook('onRoute', route => {
    if (route.config && route.config.audit === false) return;
    route.onRequest = [onRequest].concat(route.onRequest || []);
    route.preHandler = [preHandler].concat(route.preHandler || []);
    route.onSend = append(route.onSend, onSend);
    route.onResponse = append(route.onResponse, onResponse);
    route.onTimeout = append(route.onTimeout, onTimeout);
  });

  Object.defineProperty(fastify, SYMBOL, { value: collector, enumerable: false });
  return collector;
};

// 传给 Fastify 构造参数 genReqId，使 request.id 与 traceId 一致
const genReqId = req => {
  const incoming = req.headers[TRACE_HEADER];
  req.auditGeneratedId = isValidId(incoming) ? incoming : createTraceId();
  return req.auditGeneratedId;
};

module.exports = { createCollector, genReqId, SYMBOL, TRACE_HEADER, SESSION_HEADER };
