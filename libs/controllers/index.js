const fp = require('fastify-plugin');
const zlib = require('node:zlib');
const responses = require('../schema/response');
const { httpError } = require('../utils/common');

const deny = async () => {
  throw httpError(403, '审计管理接口未配置鉴权');
};

module.exports = fp(async (fastify, options) => {
  const { services } = fastify[options.name];
  const { ingest, query, analytics, setting, privacy, app, serverIngest } = services;
  const { registry } = fastify[options.name];

  // scope: view 查看 | sensitive 查看敏感内容 | manage 配置管理
  const authenticate = scope => async (request, reply) => {
    let hooks = (await options.getAuthenticate(scope)) || [];
    hooks = [].concat(hooks).filter(h => typeof h === 'function');
    if (!hooks.length) return deny();
    for (const hook of hooks) {
      if (hook.length >= 3) await new Promise((resolve, reject) => hook.call(fastify, request, reply, err => (err ? reject(err) : resolve())));
      else await hook.call(fastify, request, reply);
      if (reply.sent) return reply;
    }
  };

  const route = (method, path, summary, scope, response, handler, extra = {}) => {
    fastify.route(
      Object.assign(
        {
          method,
          url: `${options.prefix}${path}`,
          config: { audit: false },
          onRequest: scope ? [authenticate(scope)] : [],
          schema: { summary, hide: true, 'x-mcp-deny': true, response: { 200: responses[response] } },
          handler
        },
        extra
      )
    );
  };

  // 独立中心接收跨域的浏览器上报，公开接口不使用 Cookie
  const cors = registry
    ? [
        async (req, reply) => {
          reply.header('access-control-allow-origin', '*');
        }
      ]
    : [];
  route('POST', '/ingest', '浏览器事件上报', null, 'ingest', req => ingest.ingest(req.body, { ip: req.ip, ua: req.headers['user-agent'], origin: req.headers.origin }), { bodyLimit: 64 * 1024, onRequest: cors });
  route(
    'GET',
    '/client-config',
    'SDK 远程配置',
    null,
    'clientConfig',
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return ingest.clientConfig({ clientKey: req.query.clientKey, origin: req.headers.origin });
    },
    { onRequest: cors }
  );

  route('GET', '/overview', '审计概览', 'view', 'overview', req => analytics.overview(req.query));
  route('GET', '/analytics/traffic', '流量分析', 'view', 'traffic', req => analytics.traffic(req.query));
  [
    ['event', 'event', '事件'],
    ['api-call', 'api_call', '接口调用'],
    ['action', 'action', '操作审计']
  ].forEach(([path, kind, label]) => {
    route('GET', `/${path}/list`, `${label}列表`, 'view', `${kind}List`, req => query.list(kind, req.query));
    route('GET', `/${path}/detail`, `${label}详情`, 'view', kind, req => query.detail(kind, req.query.id));
  });
  route('GET', '/api-call/body', '接口请求与响应正文', 'sensitive', 'body', req => query.body(req.query.id, req));
  route('GET', '/trace/detail', '链路详情', 'view', 'trace', req => query.trace(req.query.traceId, req.query.app));
  route('GET', '/session/list', '会话列表', 'view', 'sessionList', req => query.sessionList(req.query));
  route('GET', '/session/detail', '会话详情', 'view', 'session', req => query.sessionDetail(req.query.sessionId));
  route('GET', '/session/timeline', '会话时间线', 'view', 'timeline', req => query.timeline(req.query));
  route('GET', '/export', '导出记录', 'sensitive', 'export', req => query.exportCsv(req.query, req));
  route('GET', '/setting/detail', '审计设置', 'view', 'setting', () => setting.detail());
  route('POST', '/setting/save', '保存审计设置', 'manage', 'setting', req => setting.save(req.body, req));
  route('POST', '/privacy/remove', '删除用户审计数据', 'manage', 'accepted', req => privacy.remove(req.body, req));
  route('GET', '/app/list', '接入应用列表', 'view', 'any', () => app.list());
  if (!registry) return;
  route('POST', '/app/create', '创建接入应用', 'manage', 'any', req => app.create(req.body, req));
  route('POST', '/app/save', '修改接入应用', 'manage', 'any', req => app.save(req.body, req));
  route('POST', '/app/remove', '删除接入应用', 'manage', 'any', req => app.remove(req.body, req));
  route('POST', '/app/key/create', '新建上报密钥', 'manage', 'any', req => app.createKey(req.body, req));
  route('POST', '/app/key/remove', '吊销上报密钥', 'manage', 'any', req => app.removeKey(req.body, req));

  const remote = {
    bodyLimit: 16 * 1024 * 1024,
    onRequest: [
      async req => {
        const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
        req.auditApp = await registry.bySecret(match && match[1]);
      }
    ],
    // bodyLimit 对解压后的内容生效
    preParsing: async (req, reply, payload) => {
      const encoding = req.headers['content-encoding'];
      if (!encoding || encoding === 'identity') return payload;
      if (encoding !== 'gzip') throw httpError(415, '不支持的压缩格式');
      const stream = zlib.createGunzip();
      stream.receivedEncodedLength = 0;
      payload.on('data', chunk => (stream.receivedEncodedLength += chunk.length));
      payload.pipe(stream);
      payload.on('error', err => stream.destroy(err));
      stream.prependListener('error', err => (err.statusCode = 400));
      return stream;
    }
  };
  route('POST', '/server/ingest', '服务端批量上报', null, 'any', req => serverIngest.ingest(req.auditApp, req.body), remote);
  route('POST', '/server/heartbeat', '采集端心跳与配置', null, 'any', req => serverIngest.heartbeat(req.auditApp, req.body), Object.assign({}, remote, { bodyLimit: 64 * 1024 }));
});
