const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const Fastify = require('fastify');
const audit = require('..');
const { createApp, id, PREFIX } = require('./helper');

describe('独立审计中心与远程上报', function () {
  this.timeout(10000);
  let center;
  let clients = [];
  const register = async (app, extra) => (await center.api('/app/create', Object.assign({ app, title: app, env: 'prod' }, extra))).data;
  const push = async (secret, payload, path = 'ingest') => {
    const res = await center.inject({ method: 'POST', url: `${PREFIX}/server/${path}`, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'content-encoding': 'gzip' }, payload: zlib.gzipSync(JSON.stringify(payload)) });
    return Object.assign(res, { data: res.json() });
  };
  const client = async (key, extra) => {
    const address = await center.listen({ port: 0, host: '127.0.0.1' });
    const app = Fastify();
    audit.createCollector(app);
    app.post('/orders', async req => {
      req.userInfo = { id: 'u1' };
      return { ok: true };
    });
    await app.register(audit, Object.assign({ remote: { endpoint: address + PREFIX, key }, instanceId: 'i-1', queue: { retryDelay: 10 } }, extra));
    await app.ready();
    await app.audit.ready;
    clients.push(app);
    return app;
  };
  beforeEach(async () => {
    center = await createApp({ center: true });
  });
  afterEach(async () => {
    for (const c of clients) await c.close();
    clients = [];
    await center.close();
  });

  it('应用与密钥管理', async () => {
    const { app, secret } = await register('shop', { allowedOrigins: ['https://shop.com/path'] });
    assert.deepEqual(app.allowedOrigins, ['https://shop.com']);
    assert.ok(!JSON.stringify((await center.api('/app/list')).data).includes(secret));
    assert.equal((await center.api('/app/create', { app: 'shop' })).statusCode, 409);
    const second = (await center.api('/app/key/create', { app: 'shop' })).data;
    assert.equal((await center.api('/app/key/create', { app: 'shop' })).statusCode, 400);
    await center.api('/app/key/remove', { app: 'shop', keyId: app.keys[0].id });
    assert.equal((await push(secret, {})).statusCode, 401);
    assert.equal((await push(second.secret, {})).statusCode, 200);
    await center.api('/app/save', { app: 'shop', enabled: false });
    assert.equal((await push(second.secret, {})).statusCode, 403);
    assert.equal((await center.api(`/client-config?clientKey=${app.clientKey}`)).data.enabled, false);
    assert.equal((await push(app.clientKey, {})).statusCode, 401);
  });

  it('HTTP 上报按应用隔离、去重并再次脱敏', async () => {
    const a = await register('a');
    const b = await register('b');
    const sessionId = id();
    const traceId = id();
    const batch = { batchId: 'x1', calls: [{ id: 'same', occurredAt: Date.now(), app: 'b', method: 'POST', route: '/x', statusCode: 200, sessionId, traceId, actorId: 'u1', body: { request: { body: { password: '1', n: 2 } } } }], actions: [{ action: 'do', actorId: 'u1' }] };
    assert.equal((await push(a.secret, batch)).data.accepted, 2);
    assert.equal((await push(a.secret, batch)).data.duplicate, true);
    await push(b.secret, batch);
    await center.flush();
    assert.equal((await center.api('/api-call/list')).statusCode, 400);
    const [ca] = (await center.api('/api-call/list?app=a')).data.pageData;
    const [cb] = (await center.api('/api-call/list?app=b')).data.pageData;
    assert.equal(ca.app, 'a');
    assert.notEqual(ca.id, cb.id);
    assert.notEqual(ca.sessionId, cb.sessionId);
    assert.equal((await center.api(`/api-call/body?id=${ca.id}`)).data.request.body.password, '[REDACTED]');
    assert.equal((await center.api(`/trace/detail?app=a&traceId=${traceId}`)).data.apiCalls.length, 1);
    assert.equal((await center.api('/overview?app=a')).data.apiCalls, 1);
    assert.equal((await center.api('/overview?app=b')).data.apiCalls, 1);
    assert.equal((await center.api('/overview')).statusCode, 400);
    assert.equal((await center.api('/analytics/api')).statusCode, 400);
    assert.equal((await center.api('/alert/list')).statusCode, 400);
    assert.equal((await center.api('/setting/detail')).statusCode, 400);
    assert.equal((await center.api('/setting/detail?app=a')).statusCode, 200);
    assert.equal((await center.api('/analytics/traffic')).statusCode, 400);
    assert.ok((await center.api('/app/list')).data.pageData.find(item => item.app === 'a').usedBytes > 0);

    await center.api('/privacy/remove', { app: 'a', actorId: 'u1' });
    for (let i = 0; i < 50 && (await center.api('/session/list?app=a')).data.pageData.length; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal((await center.api('/api-call/list?app=a')).data.pageData.length, 0);
    assert.equal((await center.api('/api-call/list?app=b')).data.pageData.length, 1);
  });

  it('浏览器上报校验 clientKey 与来源', async () => {
    const { app } = await register('web', { allowedOrigins: ['https://web.com'] });
    const ctx = { visitorId: id(), sessionId: id() };
    const self = (await center.api('/app/list')).data.pageData.find(item => item.app === 'demo');
    assert.equal(self.title, 'demo');
    assert.equal(self.reporters.length, 1);
    assert.equal(self.reporters[0].health.status, 'ready');
    assert.ok(Date.now() - self.reporters[0].lastSeenAt < 60000);
    assert.equal((await center.send([{}], ctx)).data.accepted, 1);
    await center.flush();
    const [own] = (await center.api('/event/list?app=demo')).data.pageData;
    // 宿主接口记录原始会话 ID，自身页面上报须一致才能关联
    assert.equal(own.sessionId, ctx.sessionId);
    assert.equal((await center.api('/app/remove', { app: 'demo' })).statusCode, 400);
    assert.equal((await center.send([{}], { ...ctx, clientKey: 'pub_missing' })).statusCode, 401);
    assert.equal((await center.send([{}], { ...ctx, clientKey: app.clientKey })).statusCode, 403);
    const res = await center.inject({
      method: 'POST',
      url: `${PREFIX}/ingest`,
      headers: { origin: 'https://web.com', 'user-agent': 'Mozilla/5.0 Chrome/130.0 Safari/537.36' },
      payload: Object.assign({ clientKey: app.clientKey, app: 'other', events: [{ eventId: id(), type: 'track', name: 'pageview', pageUrl: 'https://web.com/' }] }, ctx)
    });
    assert.equal(res.json().accepted, 1);
    await center.flush();
    assert.equal((await center.api('/event/list?app=web')).data.pageData[0].env, 'prod');
    assert.notEqual((await center.api('/event/list?app=web')).data.pageData[0].sessionId, ctx.sessionId);
    assert.equal((await center.api('/event/list?app=web&env=prod')).data.pageData.length, (await center.api('/event/list?app=web')).data.pageData.length);
    assert.equal((await center.api('/event/list?app=web&env=other')).data.pageData.length, 0);
    assert.equal((await center.api('/session/list?app=web&env=other')).data.pageData.length, 0);
  });

  it('中心模式按原始会话采样前端性能', async () => {
    const { app } = await register('web', { allowedOrigins: ['https://web.com'] });
    const ratio = value => parseInt(value.slice(0, 8), 16) / 0x100000000;
    const scoped = sessionId => crypto.createHash('md5').update(`web:${sessionId}`).digest('hex');
    let sessionId;
    for (let i = 0; i < 400 && !sessionId; i++) {
      const candidate = id();
      if (ratio(candidate) < 0.5 && ratio(scoped(candidate)) >= 0.5) sessionId = candidate;
    }
    assert.ok(sessionId);
    await center.api('/setting/save', { perfSampleRate: 0.5 });
    const res = await center.inject({
      method: 'POST',
      url: `${PREFIX}/ingest`,
      headers: { origin: 'https://web.com', 'user-agent': 'Mozilla/5.0 Chrome/130.0 Safari/537.36', 'content-type': 'text/plain;charset=UTF-8' },
      payload: JSON.stringify({
        clientKey: app.clientKey,
        visitorId: id(),
        sessionId,
        events: [{ eventId: id(), type: 'perf', name: 'navigation', occurredAt: Date.now(), pageUrl: 'https://web.com/', route: '/home', payload: { lcp: 800, load: 1200 } }]
      })
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().accepted, 1);
    await center.flush();
    assert.equal((await center.api('/overview?app=web')).data.frontend.pages.samples, 1);
  });

  it('配额用尽后丢弃明细', async () => {
    const { secret } = await register('q', { quotaMB: 1 });
    await push(secret, { calls: Array.from({ length: 1400 }, () => ({ route: '/a', statusCode: 200, occurredAt: Date.now() })) });
    await center.flush();
    await push(secret, { events: [{ type: 'error', message: 'late' }] });
    await center.flush();
    assert.equal((await center.api('/event/list?app=q')).data.pageData.length, 0);
  });

  it('fastify 远程模式', async () => {
    const { app, secret } = await register('biz');
    await center.api('/setting/save', { slowThresholdMs: 1234 });
    const biz = await client(secret);
    assert.equal(biz.audit.runtime.config.slowThresholdMs, 1234);
    const ctx = { visitorId: id(), sessionId: id(), clientKey: app.clientKey };
    await center.send([{}], ctx);
    const traceId = id();
    await biz.inject({ method: 'POST', url: '/orders', headers: { 'x-audit-trace-id': traceId, 'x-audit-session-id': ctx.sessionId }, payload: { token: 't', a: 1 } });
    biz.audit.services.action.record({ action: 'biz.op', actorId: 'u1' });
    biz.audit.services.error.capture(new Error('oops'));
    await biz.audit.services.system.flush();
    await center.flush();
    const [s] = (await center.api('/session/list?app=biz&actorId=u1')).data.pageData;
    assert.equal(s.pvCount, 1);
    const [call] = (await center.api(`/trace/detail?app=biz&traceId=${traceId}`)).data.apiCalls;
    assert.equal(call.instanceId, 'i-1');
    assert.deepEqual((await center.api(`/api-call/body?id=${call.id}`)).data.request.body, { token: '[REDACTED]', a: 1 });
    assert.equal((await center.api('/action/list?app=biz')).data.pageData[0].action, 'biz.op');
    const o = (await center.api('/overview?app=biz')).data;
    assert.equal(o.apiCalls, 1);
    assert.equal(o.errors, 1);
    assert.equal(o.apis.calls[0].route, 'POST /orders');
    assert.deepEqual(o.errorTypes, [{ name: 'server', value: 1 }]);
    assert.equal((await center.api('/app/list')).data.pageData.find(item => item.app === 'biz').reporters[0].instanceId, 'i-1');
  });

  it('包装响应下正常上报，清理分段后释放用量', async () => {
    await center.close();
    center = await createApp({ center: true, wrap: true });
    const { secret } = (await center.api('/app/create', { app: 'c' })).data.data;
    const biz = await client(secret);
    await biz.inject({ method: 'POST', url: '/orders', payload: { a: 1 } });
    await biz.audit.services.system.flush();
    await center.flush();
    const { runtime } = center.audit;
    assert.ok(runtime.appUsage('c') > 0);
    for (const segment of runtime.store.getSegments()) await runtime.store.dropSegment(segment, 'test');
    await runtime.loadUsage();
    assert.equal(runtime.appUsage('c'), 0);
  });

  it('注册表刷新失败后冷却 1 秒', async () => {
    const store = center.audit.runtime.store;
    const orig = store.rawList.bind(store);
    let calls = 0;
    store.rawList = async (...args) => {
      calls += 1;
      throw new Error('down');
    };
    try {
      await new Promise(r => setTimeout(r, 2100));
      const ctx = () => ({ visitorId: id(), sessionId: id() });
      assert.equal((await center.send([{}], { ...ctx(), clientKey: 'pub_miss_a' })).statusCode, 401);
      const afterFirst = calls;
      assert.ok(afterFirst >= 2);
      assert.equal((await center.send([{}], { ...ctx(), clientKey: 'pub_miss_b' })).statusCode, 401);
      assert.equal(calls, afterFirst);
      await new Promise(r => setTimeout(r, 1100));
      assert.equal((await center.send([{}], { ...ctx(), clientKey: 'pub_miss_c' })).statusCode, 401);
      assert.ok(calls > afterFirst);
    } finally {
      store.rawList = orig;
    }
  });

  it('中心不可达时不影响业务', async () => {
    const biz = Fastify();
    audit.createCollector(biz);
    biz.get('/x', async () => 'ok');
    await biz.register(audit, { remote: { endpoint: 'http://127.0.0.1:9/api', key: 'k' }, queue: { retries: 0 } });
    await biz.audit.ready;
    assert.equal((await biz.inject('/x')).statusCode, 200);
    await biz.audit.services.system.flush();
    assert.equal(biz.audit.services.system.health().failed, 1);
    await biz.close();
  });
});
