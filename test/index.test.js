const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp, id } = require('./helper');

const DAY = 86400000;
const until = async fn => {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('timeout');
};

describe('@kne/fastify-audit', function () {
  this.timeout(20000);
  let app;
  const setup = async opts => (app = await createApp(opts));
  afterEach(async () => {
    if (app) await app.close();
    app = null;
  });

  describe('接入与鉴权', () => {
    it('所有模型关闭软删除，表前缀生效', async () => {
      const prefix = `t_audit_${id().slice(0, 6)}_`;
      await setup({ dbTableNamePrefix: prefix });
      for (const model of Object.values(app.audit.models)) {
        assert.equal(model.options.paranoid, false);
        assert.ok(model.getTableName().startsWith(prefix));
      }
      assert.equal(app.audit.runtime.mode, 'dedicated');
    });

    it('仅排障与状态查询路由对 MCP 开放', async () => {
      const seen = [];
      await setup({
        routes: instance => {
          instance.addHook('onRoute', route => {
            if (String(route.url).startsWith('/api/v1/audit')) seen.push(route);
          });
        }
      });
      const open = new Set([
        'GET /overview',
        'GET /app/list',
        'GET /setting/detail',
        'GET /alert/list',
        'GET /alert/detail',
        'GET /analytics/api',
        'GET /issue/list',
        'GET /issue/detail',
        'POST /issue/status',
        'GET /log/list',
        'GET /log/detail',
        'GET /log/context',
        'GET /event/list',
        'GET /event/detail',
        'GET /api-call/list',
        'GET /api-call/detail',
        'GET /trace/detail',
        'GET /session/list',
        'GET /session/detail',
        'GET /session/timeline'
      ]);
      const found = new Set();
      seen.forEach(route => {
        const method = Array.isArray(route.method) ? route.method[0] : route.method;
        if (method === 'HEAD') return;
        const key = `${method} ${route.url.slice('/api/v1/audit'.length)}`;
        const schema = route.schema || {};
        if (open.has(key)) {
          found.add(key);
          assert.equal(schema.hide, undefined, key);
          assert.equal(schema['x-mcp-deny'], undefined, key);
          assert.deepEqual(schema['x-mcp-scenarios'], ['审计排障']);
          assert.equal(schema['x-mcp-confirm'], key === 'POST /issue/status' ? true : undefined, key);
          return;
        }
        assert.equal(schema.hide, true, key);
        assert.equal(schema['x-mcp-deny'], true, key);
      });
      assert.deepEqual([...found].sort(), [...open].sort());
      assert.equal((await app.api('/event/list?limit=5')).statusCode, 200);
      assert.equal((await app.api('/issue/status', { status: 'resolved' })).statusCode, 400);
    });

    it('未配置鉴权时拒绝管理接口，公开接口可用', async () => {
      await setup({ getAuthenticate: () => [] });
      assert.equal((await app.api('/overview')).statusCode, 403);
      const res = await app.api('/client-config');
      assert.equal(res.statusCode, 200);
      assert.equal(res.data.enabled, true);
    });

    it('按范围鉴权', async () => {
      await setup({
        getAuthenticate: scope => [
          async () => {
            if (scope !== 'view') throw Object.assign(new Error('no'), { statusCode: 403 });
          }
        ]
      });
      assert.equal((await app.api('/event/list')).statusCode, 200);
      assert.equal((await app.api('/api-call/body?id=1')).statusCode, 403);
      assert.equal((await app.api('/setting/save', { enabled: false })).statusCode, 403);
    });

    it('审计库不可用时不影响业务', async () => {
      const Fastify = require('fastify');
      const audit = require('..');
      app = Fastify();
      await app.register(require('@kne/fastify-sequelize'), { db: { dialect: 'sqlite' }, modelsPath: false, sqlPath: false, connections: { audit: audit.createConnectionConfig({ dialect: 'sqlite', storage: '/nonexistent-dir/x.db' }) } });
      app.get('/biz', async () => ({ ok: 1 }));
      await app.register(audit, { getAuthenticate: () => [async () => {}] });
      await app.ready();
      await app.audit.ready;
      assert.equal((await app.inject('/biz')).statusCode, 200);
      const res = (await app.inject('/api/v1/audit/overview')).json();
      assert.equal(res.health.status, 'degraded');
      assert.equal((await app.inject('/api/v1/audit/event/list')).statusCode, 503);
    });
  });

  describe('接口采集', () => {
    it('记录摘要与脱敏后的 body', async () => {
      await setup();
      const traceId = id();
      const res = await app.inject({ method: 'POST', url: '/api/orders/1?token=zzz', headers: { 'x-audit-trace-id': traceId, 'x-user': 'u1' }, payload: { password: 'p@ss', title: 'hello' } });
      assert.equal(res.headers['x-audit-trace-id'], traceId);
      const again = await app.inject({ method: 'POST', url: '/api/orders/1', headers: { 'x-audit-trace-id': traceId }, payload: {} });
      assert.notEqual(again.headers['x-audit-trace-id'], traceId);
      await app.flush();
      const [call] = (await app.api(`/api-call/list?traceId=${traceId}`)).data.pageData;
      assert.equal(call.route, '/api/orders/:id');
      assert.equal(call.actorId, 'u1');
      assert.equal(call.tenantId, 't1');
      assert.ok(!call.path.includes('zzz'));
      assert.equal(call.bodyState, 'saved');
      assert.equal(call.slow, false);
      assert.equal((await app.api(`/api-call/detail?id=${call.id}`)).data.id, call.id);
      const body = (await app.api(`/api-call/body?id=${call.id}`, null, { 'x-user': 'admin' })).data;
      assert.equal(body.request.body.password, '[REDACTED]');
      assert.equal(body.response.body.echo.title, 'hello');
      await app.api(`/api-call/body?id=${call.id}`, null, { 'x-user': 'admin' });
      await app.flush();
      const views = (await app.api('/action/list?action=audit.viewBody')).data.pageData;
      assert.equal(views.length, 1);
      assert.equal(views[0].count, 2);
    });

    it('前端资源请求单独统计，不进入接口调用', async () => {
      await setup({
        routes: instance => {
          instance.get('/*', async () => 'page');
          instance.get('/api/files/*', async () => 'file');
        }
      });
      await app.inject('/');
      await app.inject('/index.html');
      await app.inject('/dashboard/settings');
      await app.inject('/api/files/app.js');
      await app.inject('/api/files/report');
      await app.inject({ method: 'POST', url: '/api/orders/3', payload: { a: 1 } });
      await app.flush();
      const list = (await app.api('/api-call/list')).data.pageData;
      assert.deepEqual(list.map(item => item.route).sort(), ['/api/files/*', '/api/orders/:id']);
      assert.equal(list.find(item => item.route === '/api/files/*').path, '/api/files/report');
      const overview = (await app.api('/overview')).data;
      assert.equal(overview.apiCalls, 2);
      assert.equal(overview.frontend.calls, 0);
      assert.equal(overview.apis.calls.some(item => item.route === 'GET /*'), false);
      assert.equal((await app.api('/analytics/api')).data.calls, 2);

      const ctx = { visitorId: id(), sessionId: id() };
      await app.send(
        [
          { type: 'perf', name: 'navigation', route: '/slow', payload: { ttfb: 100, fcp: 900, lcp: 5000, load: 6000 } },
          { type: 'perf', name: 'navigation', route: '/orders/12', payload: { ttfb: 40, fp: 90, fcp: 120, lcp: 300, domReady: 180, load: 420 } },
          {
            type: 'perf',
            name: 'resources',
            payload: {
              calls: 3,
              errors: 1,
              slow: 1,
              durationMs: 4200,
              items: [
                { url: 'https://cdn.example.com/app.js?v=1', durationMs: 80, bytes: 20480, failed: false },
                { url: 'https://cdn.example.com/app.css', durationMs: 4000, bytes: 0, failed: false },
                { url: 'https://cdn.example.com/missing.png', durationMs: 0, failed: true }
              ]
            }
          }
        ],
        ctx
      );
      await app.flush();
      const reported = (await app.api('/overview')).data.frontend;
      assert.equal(reported.calls, 3);
      assert.equal(reported.errors, 1);
      assert.equal(reported.slow, 1);
      assert.equal(reported.pages.samples, 2);
      assert.equal(reported.pages.fcp, 510);
      assert.deepEqual(
        reported.byPage.map(item => [item.app, item.route, item.samples, item.lcp]),
        [
          ['demo', '/slow', 1, 5000],
          ['demo', '/orders/:id', 1, 300]
        ]
      );
      assert.deepEqual(reported.byApp, [{ app: 'demo', samples: 2, ttfb: 70, fcp: 510, lcp: 2650, load: 3210 }]);
      const point = reported.trend.find(item => item.samples > 0);
      assert.deepEqual([point.samples, point.lcp, point.calls, point.errors, point.slow], [2, 2650, 3, 1, 1]);
      assert.ok(reported.trend.some(item => item.samples === 0 && item.lcp === null));
      assert.equal(reported.previousPages.samples, 0);
      assert.equal(reported.pages.domReady, 180);
      assert.equal(reported.pages.load, 3210);
      assert.deepEqual(
        reported.resources.size.map(item => [item.route, item.avgBytes]),
        [['https://cdn.example.com/app.js', 20480]]
      );
      assert.equal(reported.resources.slow[0].avgBytes, null);
      assert.ok(reported.resources.calls.some(item => item.route === 'https://cdn.example.com/app.js'));
      assert.ok(reported.resources.errors.some(item => item.route === 'https://cdn.example.com/missing.png'));

      const store = app.audit.runtime.store;
      const { createId } = require('../libs/utils/common');
      const occurredAt = Date.now();
      const start = Math.floor(occurredAt / DAY) * DAY;
      const segment = await store.ensureSegment('api_call', 'n', start, start + DAY);
      await store.insert('api_call', segment.id, [
        { id: createId(occurredAt), app: 'demo', env: 'test', occurredAt, receivedAt: occurredAt, direction: 'inbound', method: 'GET', route: '/*', path: '/old', outcome: 'success', statusCode: 200, durationMs: 2, slow: false }
      ]);
      assert.equal((await app.api('/api-call/list')).data.pageData.some(item => item.route === '/*'), false);
      const kept = (await app.api(`/api-call/list?route=${encodeURIComponent('/*')}`)).data.pageData;
      assert.equal(kept.length, 1);
      assert.equal(kept[0].path, '/old');
    });

    it('前端性能明细单独保留，种类超限与未采样会话不进入排行', async () => {
      await setup();
      const unsampled = Array.from({ length: 50 }, () => id()).find(value => parseInt(value.slice(0, 8), 16) / 0x100000000 >= 0.5);
      const sampled = Array.from({ length: 50 }, () => id()).find(value => parseInt(value.slice(0, 8), 16) / 0x100000000 < 0.5);
      await app.api('/setting/save', { perfSampleRate: 0.5 });
      const items = Array.from({ length: 3 }, (_, i) => ({ url: `https://cdn.example.com/f${i}.js`, durationMs: 10 }));
      for (const sessionId of [sampled, unsampled]) {
        await app.send(
          [
            { type: 'perf', name: 'navigation', route: `/p/${sessionId === sampled ? 1 : 2}`, payload: { lcp: 1000, load: 2000 } },
            { type: 'perf', name: 'resources', payload: { calls: 3, items } }
          ],
          { visitorId: id(), sessionId }
        );
      }
      await app.flush();
      const front = (await app.api('/overview')).data.frontend;
      assert.equal(front.pages.samples, 1);
      assert.equal(front.calls, 3);
      assert.deepEqual((await app.api('/event/list?type=perf')).data.pageData.length, 2);
      const segments = app.audit.runtime.store.getSegments().filter(s => s.kind === 'event' && !s.droppedAt);
      assert.deepEqual(segments.map(s => s.category), ['p']);
      // 8 天前的性能分段已超过 7 天保留期，同一天的事件分段仍保留
      const store = app.audit.runtime.store;
      const start = Math.floor(Date.now() / DAY) * DAY - 8 * DAY;
      const perfSegment = await store.ensureSegment('event', 'p', start, start + DAY);
      const eventSegment = await store.ensureSegment('event', 'n', start, start + DAY);
      await app.audit.services.system.cleanup({ force: true });
      assert.ok(store.getSegments().find(s => s.id === perfSegment.id).droppedAt);
      assert.ok(!store.getSegments().find(s => s.id === eventSegment.id).droppedAt);
    });

    it('前端性能明细单独计量容量，超限只淘汰性能分段', async () => {
      await setup();
      await app.send([{ type: 'perf', name: 'navigation', payload: { lcp: 900 } }], { visitorId: id(), sessionId: id() });
      await app.flush();
      const store = app.audit.runtime.store;
      const start = Math.floor(Date.now() / DAY) * DAY - 2 * DAY;
      const perfSegment = await store.ensureSegment('event', 'p', start, start + DAY);
      const eventSegment = await store.ensureSegment('event', 'n', start, start + DAY);
      await store.insert('event', perfSegment.id, Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, occurredAt: start + i, type: 'perf' })));
      await store.insert('event', eventSegment.id, Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, occurredAt: start + i, type: 'track' })));
      const usage = Object.fromEntries((await app.api('/setting/detail')).data.storage.usage.map(item => [item.category, item]));
      assert.ok(usage.perf.dbBytes > 0);
      assert.equal(usage.perf.limitBytes, 2048 * 1024 * 1024);
      app.audit.runtime.config.capacityMB.perf = 0;
      await app.audit.services.system.cleanup({ force: true });
      assert.ok(store.getSegments().find(s => s.id === perfSegment.id).droppedAt);
      assert.ok(!store.getSegments().find(s => s.id === eventSegment.id).droppedAt);
      assert.ok(app.audit.runtime.health().paused.includes('perf'));
    });

    it('未知性能事件拒绝单条，计数满额后仍保留总量', async () => {
      await setup();
      const ctx = { visitorId: id(), sessionId: id() };
      const bad = await app.send(
        [
          { type: 'perf', name: 'unknown', payload: { lcp: 1 } },
          { type: 'track', name: 'pageview' }
        ],
        ctx
      );
      assert.equal(bad.statusCode, 200);
      assert.equal(bad.data.accepted, 1);
      assert.equal(bad.data.rejected, 1);

      const runtime = app.audit.runtime;
      const time = Date.now();
      for (let i = 0; i < 20000; i++) runtime.countHourly('api_route', { app: 'demo', env: 'test', dim: `GET /r/${i}`, time, value: 1 });
      runtime.count('nav', { app: 'demo', env: 'test', time, value: 1 });
      runtime.count('api_route', { app: 'demo', env: 'test', dim: 'GET /overflow', time, value: 1 });
      await app.flush();
      const overview = (await app.api('/overview')).data;
      assert.equal(overview.frontend.pages.samples, 1);
    });

    it('敏感路由不记 body，错误计入统计', async () => {
      await setup({ config: { apiSampleRate: 0 } });
      await app.inject({ method: 'POST', url: '/api/login', payload: { a: 1 } });
      await app.inject('/api/fail');
      await app.flush();
      const list = (await app.api('/api-call/list')).data.pageData;
      assert.equal(list.length, 1);
      assert.equal(list[0].outcome, 'server_error');
      const overview = (await app.api('/overview')).data;
      assert.equal(overview.apiCalls, 2);
      assert.equal(overview.apiErrors, 1);
      assert.ok(overview.trend.length >= 24);
      assert.deepEqual(overview.outcomes, [{ name: 'server_error', value: 1 }]);
      assert.deepEqual(
        overview.apis.errors.map(({ route, calls, errors }) => ({ route, calls, errors })),
        [{ route: 'GET /api/fail', calls: 1, errors: 1 }]
      );
      assert.equal(overview.apis.calls.length, 2);
      assert.equal(overview.previous.apiCalls, 0);
      assert.equal(overview.envs.length, 1);
      assert.equal((await app.api(`/overview?env=${overview.envs[0]}`)).data.apiCalls, 2);
      assert.equal((await app.api('/overview?env=none')).data.apiCalls, 0);
      await app.api('/setting/save', { ignoredRoutes: ['/api/fail'] });
      const hidden = (await app.api('/overview')).data;
      assert.equal(hidden.apiCalls, 1);
      assert.equal(hidden.apiErrors, 0);
      assert.equal(hidden.apis.errors.length, 0);
      assert.equal((await app.api('/api-call/list')).data.pageData.length, 1);
      await app.api('/setting/save', { ignoredRoutes: [] });
      assert.equal((await app.api('/api-call/list?outcome=failed')).data.pageData.length, 1);
      assert.equal((await app.api('/api-call/list?outcome=success')).data.pageData.length, 0);
    });

    it('识别 kne 包装并返回空 body', async () => {
      await setup({ wrap: true });
      await app.inject({ method: 'POST', url: '/api/login', payload: { a: 1 } });
      await app.inject({ method: 'POST', url: '/api/orders/2', payload: { a: 1 } });
      await app.flush();
      const list = (await app.api('/api-call/list')).data.data.pageData;
      const login = list.find(c => c.route === '/api/login');
      assert.equal(login.bodyReason, 'sensitive_route');
      assert.equal(login.bizCode, '0');
      const body = (await app.api(`/api-call/body?id=${login.id}`)).data.data;
      assert.equal(body.request, null);
      const saved = (await app.api(`/api-call/body?id=${list.find(c => c !== login).id}`)).data.data;
      assert.equal(saved.response.body.code, 0);
    });

    it('共用业务库默认不记 body', async () => {
      await setup({ shared: true });
      await app.inject({ method: 'POST', url: '/api/orders/1', payload: { a: 1 } });
      await app.flush();
      const [call] = (await app.api('/api-call/list')).data.pageData;
      assert.equal(call.bodyReason, 'no_dedicated_db');
    });

    it('大 content-length 不触发 JSON.stringify', async () => {
      await setup({ bodyRawLimit: 32 });
      const body = {
        blob: 'x'.repeat(64),
        toJSON() {
          throw new Error('stringify');
        }
      };
      const skipped = app.audit.runtime.sink.snapshotRequest({
        headers: { 'content-type': 'application/json', 'content-length': '100' },
        body
      });
      assert.equal(skipped.skip, 'too_large');
      assert.equal(skipped.size, 100);
      const chunked = app.audit.runtime.sink.snapshotRequest({
        headers: { 'content-type': 'application/json' },
        body: { blob: 'x'.repeat(64) }
      });
      assert.equal(chunked.skip, 'too_large');
      assert.ok(chunked.size > 32);
    });

    it('大 body 写入对象存储并随分段清理', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
      await setup({ storage: { provider: 'local', root }, bodyInlineLimit: 200 });
      const blob = crypto
        .randomBytes(600)
        .toString('hex')
        .replace(/(.{10})/g, '$1 ');
      await app.inject({ method: 'POST', url: '/api/orders/1', payload: { blob } });
      await app.flush();
      const [call] = (await app.api('/api-call/list')).data.pageData;
      assert.equal((await app.api(`/api-call/body?id=${call.id}`)).data.request.body.blob, blob);
      const setting = (await app.api('/setting/detail')).data;
      assert.ok(setting.storage.usage.find(u => u.category === 'body').objectBytes > 0);

      const store = app.audit.runtime.store;
      app.audit.runtime.config.retentionDays.body = -10;
      await app.audit.services.system.cleanup({ force: true });
      const after = (await app.api(`/api-call/detail?id=${call.id}`)).data;
      assert.equal(after.bodyState, 'forgotten');
      assert.ok(after.forgottenAt > 0);
      assert.equal((await store.rawList('object', '')).length, 0);
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('出站调用与服务端错误', async () => {
      await setup();
      await app.audit.services.outbound.track({ service: 'pay', url: 'https://pay.com/v1/charge/123' }, async () => ({ status: 200 }));
      await assert.rejects(app.audit.services.outbound.track({ service: 'pay' }, async () => Promise.reject(new Error('x'))));
      app.audit.services.error.capture(new Error('job failed'), { errorType: 'task' });
      await app.flush();
      const calls = (await app.api('/api-call/list?outcome=success')).data.pageData;
      assert.equal(calls[0].direction, 'outbound');
      assert.equal(calls[0].route, 'pay pay.com/v1/charge/:id');
      assert.equal((await app.api('/event/list?errorType=task')).data.pageData[0].message, 'job failed');
    });
  });

  describe('操作审计', () => {
    it('声明式与编程式记录', async () => {
      await setup();
      await app.inject({ method: 'POST', url: '/api/orders-del', headers: { 'x-user': 'u1' }, payload: { orderId: 'o1' } });
      await app.audit.services.action.record({ action: 'role.update', actorId: 'u2', changes: { code: 'r1', secret: 's' } });
      await app.flush();
      const [a] = (await app.api('/action/list?action=order.delete&keyword=O1')).data.pageData;
      assert.equal(a.targetId, 'o1');
      assert.equal(a.result, 'success');
      const [b] = (await app.api('/action/list?actorId=u2')).data.pageData;
      assert.deepEqual(b.changes, { code: 'r1', secret: '[REDACTED]' });
      assert.equal((await app.api(`/action/detail?id=${b.id}`)).data.payload, null);
      assert.equal((await app.api(`/trace/detail?traceId=${a.traceId}`)).data.apiCalls.length, 1);
    });
  });

  describe('上报、身份与统计', () => {
    it('身份回填、去重与会话时间线', async () => {
      await setup();
      const ctx = { visitorId: id(), sessionId: id(), context: { utmSource: 'g', actorId: 'fake', plan: 'pro', language: 'zh-CN', systemLanguage: 'zh-Hans-CN' } };
      const eventId = id();
      const res = await app.send([{ eventId, pageUrl: 'https://a.com/u/123?email=a%40b.com' }, { eventId }, { type: 'nope' }], ctx);
      assert.deepEqual(res.data, { accepted: 2, rejected: 1, resetSession: false });
      await app.flush();
      let events = (await app.api('/event/list')).data.pageData;
      assert.equal(events.length, 1);
      assert.equal(events[0].actorId, null);
      assert.equal(events[0].route, '/u/:id');
      assert.equal(events[0].browser, 'Chrome');
      assert.equal(events[0].country, 'CN');
      assert.equal(events[0].payload.context.plan, 'pro');

      const traceId = id();
      await app.inject({ method: 'POST', url: '/api/orders/1', headers: { 'x-user': 'u1', 'x-audit-session-id': ctx.sessionId, 'x-audit-trace-id': traceId }, payload: {} });
      await app.flush();
      events = (await app.api('/event/list?actorId=u1')).data.pageData;
      assert.equal(events[0].actorId, 'u1');

      await app.send(
        [
          { type: 'error', name: 'TypeError', traceId, payload: { errorType: 'js', message: 'bad' } },
          { name: 'pageleave', payload: { durationMs: 1200 } }
        ],
        ctx
      );
      await app.send([{ type: 'error', name: 'X', traceId, payload: { message: 'other' } }], { visitorId: id(), sessionId: id() });
      await app.flush();
      const trace = (await app.api(`/trace/detail?traceId=${traceId}`)).data;
      assert.equal(trace.events.length, 1);

      const session = (await app.api(`/session/detail?sessionId=${ctx.sessionId}`)).data;
      assert.equal(session.pvCount, 1);
      assert.equal(session.durationMs, 1200);
      assert.equal(session.utmSource, 'g');
      assert.equal(session.language, 'zh-CN');
      assert.equal(session.systemLanguage, 'zh-Hans-CN');
      assert.deepEqual(session.identities, [{ actorType: 'user', actorId: 'u1' }]);
      assert.equal((await app.api('/session/list?actorId=u1')).data.pageData.length, 1);

      const first = (await app.api(`/session/timeline?sessionId=${ctx.sessionId}&limit=3`)).data;
      const rest = (await app.api(`/session/timeline?sessionId=${ctx.sessionId}&limit=3&cursor=${first.nextCursor}`)).data;
      assert.equal(first.pageData.length + rest.pageData.length, 4);
      assert.equal(rest.nextCursor, null);

      const traffic = (await app.api('/analytics/traffic')).data;
      assert.equal(traffic.pv, 1);
      assert.equal(traffic.uv, 2);
      assert.equal(traffic.loginUsers, 1);
      assert.equal(traffic.online, 2);
      assert.deepEqual(traffic.topPages, [{ route: '/u/:id', pv: 1, uv: 1 }]);
      assert.equal(
        traffic.breakdown.browser.reduce((s, item) => s + item.value, 0),
        2
      );
      assert.ok(traffic.breakdown.source.some(item => item.name === 'g'));
      assert.ok(traffic.breakdown.language.some(item => item.name === 'zh-CN'));
      assert.ok(traffic.breakdown.systemLanguage.some(item => item.name === 'zh-Hans-CN'));
      const chrome = traffic.breakdown.browser.find(item => item.name === 'Chrome');
      const detail = (await app.api('/analytics/traffic/detail?dimension=browser&name=Chrome')).data;
      assert.equal(detail.value, chrome.value);
      assert.equal(detail.sessions, traffic.sessions);
      assert.deepEqual(
        detail.parts.map(part => part.key),
        traffic.breakdownParts.browser
      );
      assert.ok(detail.parts[0].items[0].name.startsWith('130'));
      detail.parts.forEach(part =>
        assert.equal(
          part.items.reduce((s, item) => s + item.value, 0),
          detail.value
        )
      );
      for (const [dimension, keys] of Object.entries(traffic.breakdownParts)) {
        const res = await app.api(`/analytics/traffic/detail?dimension=${dimension}`);
        assert.equal(res.data.parts.length, keys.length);
        assert.equal(res.data.value, (traffic.breakdown[dimension].find(item => item.name === null) || { value: 0 }).value);
      }
      assert.equal((await app.api('/analytics/traffic/detail?dimension=constructor')).statusCode, 400);
      assert.equal(traffic.previous.uv, 0);
      assert.equal(
        traffic.trend.reduce((s, p) => s + p.sessions, 0),
        2
      );
      const now = Date.now();
      const long = (await app.api(`/analytics/traffic?from=${now - 60 * DAY}&to=${now + 1000}&app=demo`)).data;
      assert.equal(long.granularity, 'day');
      assert.equal(long.uvDetailLimited, true);
      assert.equal(long.topPages[0].uv, null);
      assert.equal(
        long.trend.reduce((s, p) => s + p.pv, 0),
        1
      );
      const overview = (await app.api('/overview')).data;
      assert.equal(overview.errors, 2);
      assert.equal(
        overview.errorTypes.reduce((s, item) => s + item.value, 0),
        2
      );

      await app.inject({ method: 'POST', url: '/api/orders/1', headers: { 'x-user': 'u2', 'x-audit-session-id': ctx.sessionId }, payload: {} });
      await app.flush();
      assert.equal((await app.send([{ type: 'presence', name: 'presence' }], ctx)).data.resetSession, true);
    });

    it('限流、爬虫与非法请求', async () => {
      await setup({ rateLimit: { session: 2 } });
      const ctx = { visitorId: id(), sessionId: id() };
      assert.equal((await app.send([{}], { ...ctx, ua: 'Googlebot/2.1' })).data.rejected, 1);
      assert.equal((await app.send([{}], ctx)).statusCode, 200);
      assert.equal((await app.send([{}], ctx)).statusCode, 429);
      await app.close();
      await setup({ rateLimit: { ip: 2 } });
      assert.equal((await app.api('/client-config')).statusCode, 200);
      assert.equal((await app.api('/client-config')).statusCode, 200);
      assert.equal((await app.api('/client-config')).statusCode, 429);
      assert.equal((await app.send([{}], {})).statusCode, 400);
      assert.equal((await app.api('/event/list?cursor=bad')).statusCode, 400);
      assert.equal((await app.api('/event/detail?id=none')).statusCode, 404);
    });
  });

  describe('管理', () => {
    it('运行时配置受静态上限约束', async () => {
      await setup({ config: { apiSampleRate: 0.5 } });
      const res = (await app.api('/setting/save', { apiSampleRate: 0.9, clientEnabled: false, retentionDays: { event: 10 }, excludeRoutes: ['/api/orders'] })).data;
      assert.equal(res.config.apiSampleRate, 0.5);
      assert.equal(res.config.retentionDays.event, 10);
      assert.equal(res.limits.retentionDays.event, 60);
      assert.equal((await app.api('/setting/save', { retentionDays: { event: 90 } })).data.config.retentionDays.event, 60);
      assert.equal((await app.api('/client-config')).data.enabled, false);
      await app.flush();
      assert.equal((await app.api('/action/list?action=audit.updateSetting')).data.pageData.length, 2);
    });

    it('导出转义公式', async () => {
      await setup();
      await app.audit.services.action.record({ action: '=cmd()', targetId: 'a,b' });
      await app.flush();
      const res = (await app.api('/export?kind=action')).data;
      assert.equal(res.rows, 1);
      assert.ok(res.content.includes("'=cmd()"));
      assert.ok(res.content.includes('"a,b"'));
    });

    it('删除用户数据', async () => {
      await setup();
      const ctx = { visitorId: id(), sessionId: id() };
      await app.inject({ method: 'POST', url: '/api/orders/1', headers: { 'x-user': 'u1', 'x-audit-session-id': ctx.sessionId }, payload: { a: 1 } });
      await app.send([{}], ctx);
      await app.flush();
      assert.equal((await app.api('/privacy/remove', {})).statusCode, 400);
      assert.equal((await app.api('/privacy/remove', { actorId: 'u1' })).data.accepted, true);
      await until(async () => (await app.api('/session/list')).data.pageData.length === 0);
      assert.equal((await app.api('/event/list')).data.pageData.length, 0);
      assert.equal((await app.api('/api-call/list')).data.pageData.length, 0);
    });

    it('超容量淘汰旧分段', async () => {
      await setup();
      const store = app.audit.runtime.store;
      const start = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
      const seg = await store.ensureSegment('event', 'n', start, start + DAY);
      await store.insert(
        'event',
        seg.id,
        Array.from({ length: 50 }, (_, i) => ({ id: `x${i}`, occurredAt: start + i }))
      );
      app.audit.runtime.config.capacityMB.light = 0;
      await app.audit.services.system.cleanup({ force: true });
      assert.ok(store.getSegments().find(s => s.id === seg.id).droppedAt);
      await app.flush();
      assert.equal((await app.api('/action/list?action=audit.evict')).data.pageData.length, 1);
    });

    it('自动执行定时清理', async () => {
      await setup({ cleanupInterval: 60000 });
      await until(() => app.audit.runtime.state.lastCleanupAt);
    });
  });
});
