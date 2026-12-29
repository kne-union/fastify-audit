const Fastify = require('fastify');
const fp = require('fastify-plugin');
const crypto = require('node:crypto');
const audit = require('..');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const PREFIX = '/api/v1/audit';
const id = () => crypto.randomBytes(16).toString('hex');

// 设置 AUDIT_TEST_PG=postgres://user:pass@host:port/db 可在 PostgreSQL 上运行
const dbConfig = () => {
  if (process.env.AUDIT_TEST_PG) {
    const u = new URL(process.env.AUDIT_TEST_PG);
    return { dialect: 'postgres', host: u.hostname, port: u.port, username: u.username, password: u.password, database: u.pathname.slice(1), logging: false };
  }
  return { dialect: 'sqlite', storage: ':memory:', logging: false };
};

const wrapper = fp(
  async f => {
    f.addHook('onSend', async (req, reply, payload) => {
      if (!String(reply.getHeader('content-type')).includes('json')) return payload;
      const body = JSON.parse(payload);
      return JSON.stringify(body && body.statusCode && body.message ? { code: body.statusCode, msg: body.message } : { code: 0, data: body });
    });
  },
  { name: 'fastify-response-data-format' }
);

const createApp = async ({ shared = false, wrap = false, routes, logger = false, ...options } = {}) => {
  const app = Fastify({ trustProxy: true, logger });
  audit.createCollector(app);
  const sequelize = { db: dbConfig(), modelsPath: false, sqlPath: false };
  if (!shared) sequelize.connections = { audit: audit.createConnectionConfig(dbConfig()) };
  await app.register(require('@kne/fastify-sequelize'), sequelize);
  if (wrap) await app.register(wrapper);
  app.addHook('preHandler', async req => {
    if (req.headers['x-user']) req.userInfo = { id: req.headers['x-user'], tenantId: 't1' };
  });
  // 先于审计插件注册的路由
  app.post('/api/orders/:id', async req => ({ ok: true, echo: req.body }));
  app.get('/api/fail', async () => {
    throw new Error('boom');
  });
  app.post('/api/login', async () => ({ token: 'abc' }));
  app.post('/api/orders-del', { config: { audit: { action: 'order.delete', targetType: 'order', target: 'body.orderId' } } }, async () => ({}));
  routes && routes(app);
  await app.register(audit, Object.assign({ app: 'demo', env: 'test', dbTableNamePrefix: `t${id().slice(0, 6)}_`, cleanupInterval: 0, geo: ip => ({ country: 'CN', province: 'Beijing' }), getAuthenticate: () => [async () => {}] }, options));
  await app.ready();
  await app.audit.ready;
  app.flush = () => app.audit.services.system.flush();
  app.api = async (path, body, headers = {}) => {
    const res = await app.inject({ method: body ? 'POST' : 'GET', url: PREFIX + path, payload: body, headers });
    return Object.assign(res, { data: res.json() });
  };
  app.send = async (events, { visitorId, sessionId, context, ua = UA, ...rest } = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `${PREFIX}/ingest`,
      headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': ua, 'x-forwarded-for': '8.8.8.8' },
      payload: JSON.stringify({ visitorId, sessionId, context, events: events.map(e => Object.assign({ eventId: id(), type: 'track', name: 'pageview', occurredAt: Date.now(), pageUrl: 'https://a.com/home', payload: {} }, e)), ...rest })
    });
    return Object.assign(res, { data: res.json() });
  };
  return app;
};

module.exports = { createApp, id, UA, PREFIX };
