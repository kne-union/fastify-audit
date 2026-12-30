const assert = require('node:assert/strict');
const createQueue = require('../libs/core/queue');
const { createRedactor } = require('../libs/utils/redact');
const { createGeoResolver, parseUserAgent } = require('../libs/utils/client-info');
const { createStorage } = require('../libs/core/storage');
const { normalizeRoute, matchRoute, createId, timeOfId } = require('../libs/utils/common');

describe('核心组件', function () {
  this.timeout(20000);
  it('队列压力下先丢 body 再丢普通条目', async () => {
    const seen = [];
    const q = createQueue({ maxBytes: 1000, maxItems: 3, handler: async b => seen.push(...b), onShed: i => (i.shed = true) });
    const a = {};
    q.push('normal', a, 300, 600);
    q.push('normal', {}, 300);
    assert.equal(a.shed, true);
    q.push('normal', {}, 300);
    assert.equal(q.push('normal', {}, 300), false);
    assert.equal(q.push('critical', {}, 300), true);
    await q.flush();
    assert.equal(seen.length, 3);
    assert.equal(seen[0].tier, 'critical');
    assert.equal(q.stats.bytes, 0);
  });

  it('连续失败触发熔断', async () => {
    const q = createQueue({ maxBytes: 1e6, maxItems: 10, retries: 0, breakerThreshold: 1, handler: async () => Promise.reject(new Error('x')) });
    q.push('normal', {}, 1);
    await q.flush();
    assert.equal(q.breakerOpen(), true);
    assert.equal(q.stats.failed, 1);
    assert.equal(q.push('normal', {}, 1), false);
    assert.equal(q.push('critical', {}, 1), true);
  });

  it('熔断后丢弃已排队条目时计入 body', async () => {
    const q = createQueue({
      maxBytes: 1e6,
      maxItems: 10,
      batchSize: 1,
      retries: 0,
      breakerThreshold: 1,
      handler: async () => Promise.reject(new Error('x')),
      onShed: i => (i.shed = true)
    });
    const first = {};
    const queued = {};
    q.push('normal', first, 100, 50);
    q.push('normal', queued, 100, 50);
    await q.flush();
    assert.equal(q.breakerOpen(), true);
    assert.equal(queued.shed, true);
    assert.equal(q.stats.dropped.body, 1);
    assert.equal(q.stats.dropped.normal, 2);
  });

  it('脱敏超出预算时截断', () => {
    const r = createRedactor();
    const big = { list: Array.from({ length: 3000 }, (_, i) => `item-${i}-xxxxxxxx`) };
    const out = r.redactObject(big);
    assert.equal(out.list[out.list.length - 1], '[REDACTED]');
  });

  it('脱敏', () => {
    const r = createRedactor({ extraKeys: ['nick'] });
    assert.equal(r.redactText('call 13812345678'), 'call 138*****678');
    assert.equal(r.redactObject({ code: 0, nick: 'a' }, { side: 'response' }).code, 0);
    assert.equal(r.redactObject({ code: '1' }).code, '[REDACTED]');
    assert.ok(r.isDeniedRoute('/api/v1/account/login'));
    assert.ok(!r.isDeniedRoute('/api/v1/orders'));
    assert.equal(r.redactPath('/s/abc', '/s/:code'), '/s/[REDACTED]');
  });

  it('路由与 ID', () => {
    assert.equal(normalizeRoute('/a/12?x=1'), '/a/:id');
    assert.equal(normalizeRoute('home'), '/home');
    assert.ok(matchRoute('/a/b', ['/a/*']));
    assert.equal(timeOfId(createId(1.8e12)), 1.8e12);
  });

  it('缺少删除能力的存储视为未配置', () => {
    const s = createStorage({ provider: 'oss', adapter: { uploadFile() {}, downloadFile() {} } }, { tables: {} });
    assert.equal(s.status().enabled, false);
  });

  it('设备与离线 IP 库', async () => {
    assert.equal(parseUserAgent('curl/8.0').bot, true);
    const geo = createGeoResolver(true, { warn() {} });
    assert.equal((await geo.lookup('127.0.0.1')).country, 'unknown');
    if (
      (() => {
        const [a, b] = process.versions.node.split('.').map(Number);
        return a > 22 || (a === 22 && b >= 12);
      })()
    )
      assert.notEqual((await geo.lookup('114.114.114.114')).country, 'unknown');
    geo.close();
  });
});
