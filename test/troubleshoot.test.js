const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Fastify = require('fastify');
const audit = require('..');
const createQueue = require('../libs/core/queue');
const { tokenize } = require('../libs/utils/log');
const { parseStack, describeError } = require('../libs/utils/stack');
const { percentile, blank } = require('../libs/utils/stats');
const { createApp, id, PREFIX } = require('./helper');

// 生成文件第 1 行第 0 列对应 src/a.js 第 3 行
const MAP = JSON.stringify({ version: 3, sources: ['webpack:///./src/a.js'], names: [], mappings: 'AAEA', sourcesContent: ['one\ntwo\nthrow boom()\nfour\n'] });
const sink = { write() {} };
const jsError = (file = 'https://a.com/static/main.abc123.js', extra) => ({ type: 'error', name: 'TypeError', payload: Object.assign({ errorType: 'js', message: 'x is undefined', stack: `TypeError: x is undefined\n    at n (${file}:1:5)` }, extra) });

describe('排障', function () {
  this.timeout(15000);
  let app;
  let dir;
  const open = async opts => (app = await createApp(Object.assign({ release: '1.0.0' }, opts)));
  const data = async (url, body, headers) => {
    const res = await app.api(url, body, headers);
    assert.equal(res.statusCode, 200, res.body);
    return res.data;
  };
  const user = (extra = {}) => Object.assign({ visitorId: id(), sessionId: id() }, extra);
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-t-'))));
  afterEach(async () => {
    if (app) await app.close();
    app = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('分词、堆栈与分位数', () => {
    assert.deepEqual(tokenize('订单失败 /api/User_1'), ['订单', '单失', '失败', 'api', 'user', '1']);
    assert.deepEqual(new Set(tokenize('订单', { index: true })), new Set(['订单', '订', '单']));
    assert.equal(parseStack('fn@https://a.com/b.js:10:20')[0].file, 'https://a.com/b.js');
    const fp = (file, message) => describeError({ errorType: 'js', name: 'E', message }, parseStack(`at n (${file}:1:2)`)).fingerprint;
    assert.equal(fp('https://a.com/1.0.0/main.12ab34cd.js', 'id 12'), fp('https://a.com/1.2.0/main.99ff00ee.js', 'id 34'));
    const row = Object.assign(blank(), { calls: 10, h3: 10 });
    assert.equal(percentile(row, 0.5), 75);
    const q = createQueue({ handler: async () => {}, maxBytes: 100, maxItems: 100 });
    q.push('log', {}, 60);
    q.push('critical', {}, 60);
    assert.equal(q.stats.dropped.log, 1);
  });

  for (const explicit of [false, true]) {
    it(`日志采集与检索（${explicit ? '显式' : '自动'}分流）`, async () => {
      const lines = [];
      const target = { write: l => lines.push(l) };
      await open({
        logger: { level: 'debug', stream: explicit ? audit.createLogStream(target) : target },
        routes: f =>
          f.get('/api/job', { logLevel: 'debug' }, async req => {
            req.log.info({ module: 'job', password: 'p', order: 7 }, '订单创建成功');
            req.log.debug('hidden');
            req.log.error(new Error('payment declined'));
            return {};
          })
      });
      assert.equal((await data('/setting/detail')).capabilities.logsReason, null);
      const res = await app.inject({ url: '/api/job', headers: { 'x-user': 'u1' } });
      const traceId = res.headers['x-audit-trace-id'];
      app.audit.runtime.warn(new Error('self'), '内部');
      await app.flush();
      assert.ok(lines.some(l => l.includes('incoming request')));
      assert.ok(lines.some(l => l.includes('[audit]')));
      const logs = (await data(`/log/list?traceId=${traceId}`)).pageData;
      assert.equal(logs.length, 2);
      const info = logs.find(l => l.level === 'info');
      assert.equal(info.module, 'job');
      assert.equal(info.actorId, 'u1');
      assert.equal(info.payload.password, '[REDACTED]');
      assert.equal(logs[0].level, 'error');
      const search = async k => (await data(`/log/list?keyword=${encodeURIComponent(k)}`)).pageData;
      assert.equal((await search('创建')).length, 1);
      assert.equal((await search('Declined')).length, 1);
      assert.equal((await search('内部')).length, 0);
      assert.equal((await search('request')).filter(l => /request/.test(l.message)).length, 0);
      assert.equal((await data('/log/list?level=warn,error')).pageData.length, 1);
      assert.equal((await data('/log/list?match=substring&keyword=eclin')).pageData.length, 1);
      assert.equal((await app.api(`/log/list?match=substring&keyword=a&from=${Date.now() - 3 * 3600e3}`)).statusCode, 400);
      assert.equal((await data(`/log/detail?id=${info.id}`)).id, info.id);
      const ctx = await data(`/log/context?id=${info.id}`);
      assert.equal(ctx.after[0].message, 'payment declined');
      assert.equal((await data('/export?kind=log&keyword=payment')).rows, 1);
      await app.flush();
      assert.equal((await data('/action/list?action=audit.viewLog')).pageData.length, 1);

      const store = app.audit.runtime.store;
      for (const s of store.findSegments('log')) {
        assert.ok((await store.measureTable('log', s.id)) > 0);
        await store.remove(`DELETE FROM "${s.id}" WHERE "level" = 'info'`);
      }
      assert.equal((await search('创建')).length, 0);
      for (const s of store.findSegments('log')) await store.dropSegment(s, 'expired');
      assert.ok(!('tokens' in info));
    });
  }

  it('共用库不采集日志，超长日志截断', async () => {
    await open({ shared: true });
    assert.equal(app.audit.services.log.write({ message: 'x' }), false);
    assert.equal((await data('/setting/detail')).capabilities.logs, false);
    await app.close();
    await open();
    assert.ok(app.audit.services.log.write({ level: 'warn', message: 'big', payload: { blob: 'a '.repeat(20000) } }));
    await app.flush();
    const [row] = (await data('/log/list')).pageData;
    assert.equal(row.truncated, true);
    assert.ok(JSON.stringify(row.payload).length < 17000);
  });

  it('Issue 聚合、限额与回归', async () => {
    await open({ issueDetailPerMinute: 3 });
    await app.send([jsError(), jsError(), jsError(), jsError(), jsError(), jsError('https://a.com/x.js', { fingerprint: 'custom-1', componentStack: 'at App' })], user({ release: '1.0.0' }));
    await app.inject('/api/fail');
    await app.flush();
    let list = (await data('/issue/list?sort=count')).pageData;
    assert.equal(list.length, 3);
    const [top] = list;
    assert.equal(top.count, 5);
    assert.equal(top.recent, 5);
    assert.equal((await data(`/event/list?issueId=${top.id}`)).pageData.length, 3);
    const detail = await data(`/issue/detail?id=${top.id}`);
    assert.equal(detail.users, 1);
    assert.equal(detail.sessions, 1);
    assert.equal(detail.trend.reduce((s, p) => s + p.count, 0), 5);
    assert.equal(detail.breakdown.browser[0].name, 'Chrome');
    assert.equal(detail.releases[0].name, '1.0.0');
    assert.ok(detail.latest.payload.frames[0]);
    assert.equal((await data('/overview')).topIssues[0].id, top.id);
    assert.equal((await data('/issue/status', { ids: [top.id], status: 'resolved' })).updated, 1);
    await new Promise(r => setTimeout(r, 5));
    await app.send([jsError()], user({ release: '1.0.0' }));
    await app.flush();
    assert.equal((await data(`/issue/detail?id=${top.id}`)).status, 'resolved');
    await app.send([jsError('https://a.com/static/main.def456.js')], user({ release: '1.1.0' }));
    await app.flush();
    [list] = (await data('/issue/list?regression=true&status=open')).pageData;
    assert.equal(list.id, top.id);
    assert.equal(list.count, 7);
    assert.equal(list.lastRelease, '1.1.0');
    const first = await data('/issue/list?sort=count&limit=2');
    assert.equal((await data(`/issue/list?sort=count&limit=2&cursor=${first.nextCursor}`)).pageData.length, 1);
  });

  it('崩溃记录在下次启动补报', async () => {
    const crashDir = path.join(dir, 'crash');
    fs.mkdirSync(crashDir);
    fs.writeFileSync(path.join(crashDir, 'a.json'), JSON.stringify({ time: Date.now() - 1000, name: 'Error', message: 'fatal', stack: 'Error: fatal\n    at run (/srv/app.js:1:1)', origin: 'uncaughtException' }));
    await open({ crashDir });
    await app.flush();
    const [issue] = (await data('/issue/list')).pageData;
    assert.equal(issue.errorType, 'crash');
    assert.equal(fs.readdirSync(crashDir).length, 0);
  });

  it('旧分段补列', async () => {
    await open();
    await app.send([{}], user());
    await app.flush();
    const { store } = app.audit.runtime;
    const [seg] = store.findSegments('event');
    await store.execute(`CREATE TABLE "old_seg" AS SELECT "id" FROM "${seg.id}"`);
    store.getSegments().push({ id: 'old_seg', kind: 'event', startAt: 0, endAt: 1 });
    await store.upgradeSegments();
    await store.select('SELECT "issue_id" FROM "old_seg"');
  });

  it('Source Map 上传、回填与按 debugId 还原', async () => {
    await open({ storage: { provider: 'local', root: dir }, sourcemap: { uploadKey: 'up-key' }, sourcemapBackfillDelay: 10 });
    await app.send([jsError()], user({ release: '1.0.0' }));
    await app.flush();
    assert.equal((await data('/sourcemap/missing')).pageData.length, 1);
    const [before] = (await data('/issue/list')).pageData;
    const body = { release: '1.0.0', file: 'static/main.abc123.js', contentGzip: zlib.gzipSync(MAP).toString('base64') };
    assert.equal((await app.api('/sourcemap/push', body, { authorization: 'Bearer no' })).statusCode, 401);
    await data('/sourcemap/push', body, { authorization: 'Bearer up-key' });
    await new Promise(r => setTimeout(r, 200));
    let detail = await data(`/issue/detail?id=${before.id}`);
    assert.equal(detail.culprit, 'src/a.js');
    assert.equal(detail.latest.payload.frames[0].context.lines[2], 'throw boom()');
    assert.equal((await data('/sourcemap/missing')).pageData.length, 0);

    const debugId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const saved = await data('/sourcemap/upload', { release: 'pkg@2', file: 'other.js', debugId, content: MAP });
    await app.send([jsError('https://b.com/zzz.js', { debugIds: { 'https://b.com/zzz.js': debugId } })], user({ release: '9.9.9' }));
    await app.flush();
    const [event] = (await data('/event/list?release=9.9.9')).pageData;
    assert.match(event.payload.mappedStack, /src\/a\.js:3:1/);
    assert.equal((await app.api('/sourcemap/upload', { release: 'r', file: 'a.js', content: '{}' })).statusCode, 400);
    const list = await data('/sourcemap/list');
    assert.equal(list.pageData.length, 2);
    assert.equal(list.releases.length, 2);
    await data('/sourcemap/remove', { id: saved.id });
    assert.equal((await data('/sourcemap/list')).pageData.length, 1);
    await app.audit.runtime.cleanup({ force: true });
    assert.ok(app.audit.runtime.state.usage.find(u => u.category === 'sourcemap').objectBytes > 0);
  });

  it('共享 Source Map 源只服务配置的来源', async () => {
    const asked = [];
    await open({ sourcemap: { source: { origins: ['https://cdn.com'], load: vars => (asked.push(vars), MAP) } } });
    await app.send([jsError('https://cdn.com/comps/1.2.3/remote.js'), jsError('https://evil.com/comps/1.2.3/remote.js')], user());
    await app.flush();
    assert.equal(asked.length, 1);
    assert.deepEqual([asked[0].package, asked[0].version, asked[0].file], ['comps', '1.2.3', 'remote.js']);
    assert.ok((await data('/issue/list')).pageData.some(i => i.culprit === 'src/a.js'));
  });

  it('接口性能', async () => {
    await open();
    await app.inject('/api/fail');
    await app.inject({ method: 'POST', url: '/api/orders/1', payload: {} });
    await app.audit.services.outbound.track({ service: 'pay', url: 'https://p.com/v1' }, async () => ({ status: 200 }));
    await app.flush();
    for (const span of [3600e3, 86400e3, 7 * 86400e3]) {
      const res = await data(`/analytics/api?from=${Date.now() - span}&sort=p95`);
      assert.equal(res.calls, 2);
      assert.equal(res.serverErrors, 1);
      assert.equal(res.errorRate, 0.5);
      assert.ok(res.p95 >= 0);
      assert.equal(res.trend.reduce((s, p) => s + p.calls, 0), 2);
      assert.deepEqual(res.envs, ['test']);
    }
    assert.equal((await data('/analytics/api?route=GET%20/api/fail')).calls, 1);
    assert.equal((await data('/analytics/api?direction=outbound')).routes[0].route, 'GET pay p.com/v1');
  });

  it('告警评估、静默与恢复', async () => {
    const sent = [];
    await open({ notifiers: { chat: n => sent.push(n), bad: () => Promise.reject(new Error('nope')) }, alerting: { link: 'https://x.com/a/{id}' }, alertInterval: 0 });
    assert.equal((await data('/alert/options')).channels.length, 2);
    const now = Date.now();
    const rule = await data('/alert/rule/save', { name: '错误多', type: 'error_count', threshold: 2, forTimes: 2, silenceMinutes: 10, notifyRecovery: true, channels: [{ name: 'chat' }] });
    app.audit.services.error.capture(new Error('e1'));
    app.audit.services.error.capture(new Error('e2'), { fingerprint: 'other' });
    await app.send([{ name: 'buy' }, jsError()], user());
    await app.inject('/api/fail');
    app.audit.services.log.write({ message: 'deadlock found' });
    app.audit.runtime.queue.stats.dropped.normal += 3;
    await app.flush();
    await app.audit.runtime.measure();
    app.audit.runtime.state.usage.find(u => u.category === 'light').dbBytes = 1e9;
    const rules = [
      ['error_count', 'server', 2],
      ['error_rate', null, 1],
      ['new_issue', null, 3],
      ['regression', null, 1],
      ['api_error_rate', 'GET /api/fail', 1],
      ['api_p95', null, 0.001],
      ['event_count', 'buy', 1],
      ['event_count', 'nothing', 1, 'lt'],
      ['event_spike', 'buy', 1],
      ['log_keyword', 'deadlock', 1],
      ['dropped', null, 3],
      ['capacity', 'light', 0.1]
    ];
    for (const [type, target, threshold, operator] of rules) await data('/alert/rule/save', { name: `${type}-${target}`, type, target, threshold, operator, minSamples: 0, forTimes: 1 });
    const { evaluate } = app.audit.services.alert;
    await evaluate(now);
    let fired = (await data('/alert/list?status=firing&limit=100')).pageData.map(a => a.title);
    assert.deepEqual(rules.map(([t, g]) => `${t}-${g}`).filter(n => !fired.includes(n)), ['regression-null']);
    assert.equal(sent.length, 0);
    await evaluate(now);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].link, `https://x.com/a/${sent[0].id}`);
    await evaluate(now + 1000);
    assert.equal(sent.length, 1);
    assert.ok((await data('/overview')).activeAlertCount > 5);
    await evaluate(now + 20 * 60e3);
    assert.deepEqual(sent.map(n => n.kind), ['fire', 'recover']);
    const alert = await data(`/alert/detail?id=${sent[0].id}`);
    assert.equal(alert.status, 'resolved');
    assert.equal(alert.notifications.length, 2);
    assert.equal((await data('/alert/rule/save', { id: rule.id, enabled: false })).enabled, false);
    await data('/alert/rule/remove', { id: rule.id });
    assert.equal((await data('/alert/rule/list?type=error_count')).pageData.length, 1);
    assert.deepEqual((await data('/alert/rule/test', { channels: [{ name: 'bad' }] })).results, [{ channel: 'bad', ok: false, error: 'nope' }]);
    assert.equal((await app.api('/alert/rule/save', { name: 'x', type: 'error_rate', threshold: 5 })).statusCode, 400);
  });

  it('邮件与 Webhook 通道及存储故障兜底', async () => {
    const mails = [];
    const hooks = [];
    const templates = [];
    await open({
      alertInterval: 0,
      alerting: { webhook: { applicationId: 'w1' }, fallback: [{ name: 'webhook' }], fallbackDelay: 0 },
      routes: f => {
        f.decorate('message', { services: { template: { create: async t => templates.push(t) }, sendMessage: async m => (mails.push(m), { status: m.name.startsWith('bad') ? 1 : 0, error: 'smtp' }) } });
        f.decorate('webhook', { models: { endpoint: {} }, services: { message: { create: async (...args) => hooks.push(args) } } });
      }
    });
    const { results } = await data('/alert/rule/test', { channels: [{ name: 'email', to: ['a@b.com'] }, { name: 'webhook' }] });
    assert.deepEqual(results.map(r => r.ok), [true, true]);
    assert.equal(templates[0].code, mails[0].code);
    assert.equal((await data('/alert/rule/test', { channels: [{ name: 'email', to: ['bad@b.com'] }] })).results[0].error, 'smtp');
    assert.equal(hooks[0][1].type, 'audit.alert.test');
    Object.assign(app.audit.runtime.state, { failing: true, error: 'db down' });
    await app.audit.services.alert.evaluate();
    await app.audit.services.alert.evaluate();
    assert.deepEqual(hooks.map(h => h[1].type), ['audit.alert.test', 'audit.alert.fire']);
    Object.assign(app.audit.runtime.state, { failing: false, error: null });
    await app.audit.services.alert.evaluate();
    assert.equal(hooks[2][1].type, 'audit.alert.recover');
  });

  it('远程模式上报日志与性能数据', async () => {
    await open({ center: true, storage: { provider: 'local', root: dir } });
    const { secret } = await data('/app/create', { app: 'biz', title: 'biz', env: 'prod' });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const biz = Fastify({ logger: { stream: sink } });
    audit.createCollector(biz);
    biz.get('/hello', async req => {
      req.log.warn('remote hello');
      throw new Error('remote boom');
    });
    await biz.register(audit, { remote: { endpoint: address + PREFIX, key: secret } });
    await biz.ready();
    await biz.audit.ready;
    await biz.inject('/hello');
    await biz.audit.services.system.flush();
    await biz.close();
    await app.flush();
    const logs = (await data('/log/list?app=biz&keyword=hello&level=warn')).pageData;
    assert.equal(logs.length, 1);
    assert.ok(logs[0].traceId);
    assert.equal((await data('/analytics/api?app=biz')).calls, 1);
    assert.equal((await data('/issue/list?app=biz')).pageData[0].errorType, 'server');
    const saved = await data('/sourcemap/push', { app: 'evil', release: '1', file: 'a.js', content: MAP }, { authorization: `Bearer ${secret}` });
    assert.equal(saved.app, 'biz');
  });
});
