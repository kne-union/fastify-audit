const { createTraceId, isValidId, text, Lru } = require('../utils/common');

const SYMBOL = Symbol.for('kne.audit.collector');
const STATE = Symbol('auditState');

const TRACE_HEADER = 'x-audit-trace-id';
const SESSION_HEADER = 'x-audit-session-id';
const BIZ_HEADER = 'x-audit-biz-id';

const append = (hooks, hook) => (hooks ? [].concat(hooks, hook) : [hook]);

const LOG_STREAM = Symbol('kne.audit.logStream');

/**
 * 显式日志分流，传给 Fastify 的 logger.stream。未提供目标时输出到 stdout。
 * createCollector 能自动接管 pino 输出流时无需使用。
 */
const createLogStream = (target = process.stdout) => {
  const taps = new Set();
  return {
    [LOG_STREAM]: taps,
    write(line) {
      target.write(line);
      taps.forEach(tap => tap(line));
    }
  };
};

// 在 pino 输出流上挂一份旁路，返回是否接管成功以及解除函数
const attachLogs = (fastify, collector) => {
  const logger = fastify.log;
  const key = logger && Object.getOwnPropertySymbols(logger).find(s => s.description === 'pino.stream');
  const stream = key && logger[key];
  if (!stream || typeof stream.write !== 'function') return null;
  const tap = line => {
    try {
      if (collector.logs && typeof line === 'string') collector.logs.write(line);
    } catch (e) {}
  };
  if (stream[LOG_STREAM]) {
    stream[LOG_STREAM].add(tap);
    return () => stream[LOG_STREAM].delete(tap);
  }
  const original = stream.write;
  const own = Object.prototype.hasOwnProperty.call(stream, 'write');
  try {
    const wrapped = function (line, ...rest) {
      const result = rest.length ? original.call(this, line, ...rest) : original.call(this, line);
      tap(line);
      return result;
    };
    stream.write = wrapped;
    if (stream.write !== wrapped) return null;
    return () => {
      if (stream.write !== wrapped) return;
      if (own) stream.write = original;
      else delete stream.write;
    };
  } catch (e) {
    return null;
  }
};

/**
 * 前置采集入口。在任何路由注册前调用，才能覆盖先注册的插件路由。
 * @param {FastifyInstance} fastify
 */
const createCollector = fastify => {
  if (fastify[SYMBOL]) return fastify[SYMBOL];

  const seen = new Lru(20000);
  const collector = { sink: null, logs: null };
  collector.attachLogs = () => attachLogs(fastify, collector);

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
    if (collector.logs) collector.logs.request(request);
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

  async function onError(request, reply, error) {
    const state = request[STATE];
    if (state) state.error = error;
  }

  function onResponse(request, reply, done) {
    finish(request, reply, request[STATE]);
    done();
  }

  function onTimeout(request, reply, done) {
    finish(request, reply, request[STATE], 'timeout');
    done();
  }

  function skipLogs(request, reply, done) {
    if (collector.logs) collector.logs.skip(request);
    done();
  }

  fastify.decorateRequest('auditTraceId', null);
  fastify.decorateRequest('auditSessionId', null);
  fastify.decorateRequest('auditBizId', null);

  fastify.addHook('onRoute', route => {
    if (route.config && route.config.audit === false) {
      route.onRequest = [skipLogs].concat(route.onRequest || []);
      return;
    }
    route.onRequest = [onRequest].concat(route.onRequest || []);
    route.preHandler = [preHandler].concat(route.preHandler || []);
    route.onSend = append(route.onSend, onSend);
    route.onError = [onError].concat(route.onError || []);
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

module.exports = { createCollector, createLogStream, genReqId, SYMBOL, TRACE_HEADER, SESSION_HEADER };
