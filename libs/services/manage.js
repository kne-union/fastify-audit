const fp = require('fastify-plugin');
const { sanitize, presentLimits } = require('../core/config');
const { MINUTE, MB, createId, text, httpError } = require('../utils/common');

module.exports = fp(async (fastify, options) => {
  const { runtime, services } = fastify[options.name];
  const store = runtime.store;
  let measuredAt = 0;

  const assertReady = () => {
    if (runtime.state.status !== 'ready') throw httpError(503, '审计存储暂不可用');
  };

  const diff = (before, after) => {
    const changes = {};
    Object.keys(after).forEach(key => {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = { before: before[key], after: after[key] };
    });
    return changes;
  };

  const detail = async query => {
    if (query && options.center) {
      const app = text(query.app, 64);
      if (!app) throw httpError(400, 'app 不能为空');
      if (app !== options.app && !(await store.findById('application', app))) throw httpError(404, '应用不存在');
    }
    const ready = runtime.state.status === 'ready';
    if (ready && Date.now() - measuredAt > MINUTE) {
      await store.loadSegments();
      await runtime.measure();
      measuredAt = Date.now();
    }
    return {
      config: runtime.config,
      limits: presentLimits(runtime.limits),
      capabilities: runtime.capabilities(),
      health: runtime.health(),
      storage: {
        usage: runtime.state.usage.map(item => Object.assign({}, item, { limitBytes: runtime.config.capacityMB[item.category] * MB })),
        segments: store
          .getSegments()
          .filter(s => !s.droppedAt)
          .map(s => ({ kind: s.kind, category: s.category, tableName: s.id, startAt: s.startAt, endAt: s.endAt, bytes: s.bytes || 0 })),
        objectBacklog: runtime.state.objectBacklog || 0
      }
    };
  };

  const save = async (input, request) => {
    assertReady();
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(sanitize(runtime.limits, input)).length) throw httpError(400, '没有可保存的配置');
    const before = runtime.config;
    const after = await runtime.saveConfig(input);
    const changes = diff(before, after);
    if (Object.keys(changes).length) await runtime.recordAction({ request, action: 'audit.updateSetting', targetType: 'setting', changes });
    if (changes.retentionDays || changes.capacityMB) runtime.scheduleCleanup();
    return detail();
  };

  const remove = async (input, request) => {
    assertReady();
    const actorId = text(input && input.actorId, 128);
    const visitorId = text(input && input.visitorId, 128);
    if (!actorId === !visitorId) throw httpError(400, 'actorId 与 visitorId 需且仅需提供一个');
    const app = options.center ? text(input.app, 64) : undefined;
    if (options.center && !app) throw httpError(400, 'app 不能为空');
    const now = Date.now();
    await runtime.recordAction({ request, action: 'audit.removeUserData', targetType: actorId ? 'actor' : 'visitor', targetId: actorId || visitorId, payload: app ? { app } : undefined });
    await store.insert('job', store.tables.job, [{ id: createId(now), type: 'privacy', status: 'pending', createdAt: now, params: Object.assign(actorId ? { actorId } : { visitorId }, { app }) }]);
    runtime.runJobs();
    return { accepted: true };
  };

  Object.assign(services, {
    setting: { detail, save },
    privacy: { remove },
    action: { record: input => runtime.recordAction(input) },
    error: { capture: (error, opts) => runtime.captureError(error, opts) },
    log: { write: input => runtime.logs.write(input) },
    outbound: { track: (opts, fn) => runtime.trackOutbound(opts, fn) },
    system: {
      health: runtime.health,
      flush: runtime.flush,
      cleanup: opts => runtime.cleanup(opts)
    }
  });
});
