const fp = require('fastify-plugin');
const zlib = require('node:zlib');
const responses = require('../schema/response');
const { httpError } = require('../utils/common');

const deny = async () => {
  throw httpError(403, '审计管理接口未配置鉴权');
};

const str = { type: 'string' };
const querystring = (properties, required) => Object.assign({ type: 'object', additionalProperties: true, properties }, required && required.length ? { required } : null);
const range = { from: str, to: str, app: str, env: str };
const page = { cursor: str, limit: str };
const common = { app: str, env: str, actorId: str, sessionId: str, traceId: str, bizId: str, tenantId: str };

// 仅这些路由进入 swagger / MCP。其余保持 hide 与 x-mcp-deny。
const mcpRoute = (method, path, center) => {
  const key = `${method} ${path}`;
  const needApp = center ? ['app'] : [];
  const schemas = {
    'GET /overview': querystring(range, needApp),
    'GET /app/list': querystring({}),
    'GET /setting/detail': querystring({ app: str }, needApp),
    'GET /alert/list': querystring(Object.assign({ status: str, ruleId: str, severity: str }, range, page), needApp),
    'GET /alert/detail': querystring({ id: str, app: str }, center ? ['id', 'app'] : ['id']),
    'GET /analytics/api': querystring(Object.assign({ direction: str, route: str, sort: str, limit: str }, range), needApp),
    'GET /issue/list': querystring(Object.assign({ status: str, errorType: str, release: str, regression: str, keyword: str, sort: str }, range, page), needApp),
    'GET /issue/detail': querystring(Object.assign({ id: str }, range), ['id']),
    'GET /log/list': querystring(Object.assign({ keyword: str, level: str, match: str, instanceId: str, module: str, release: str }, common, range, page), needApp),
    'GET /log/detail': querystring({ id: str }, ['id']),
    'GET /log/context': querystring({ id: str, size: str }, ['id']),
    'GET /event/list': querystring(Object.assign({ type: str, name: str, level: str, errorType: str, route: str, visitorId: str, issueId: str, release: str, keyword: str }, common, range, page), needApp),
    'GET /event/detail': querystring({ id: str }, ['id']),
    'GET /api-call/list': querystring(Object.assign({ route: str, method: str, outcome: str, statusCode: str, slow: str, direction: str, minDuration: str, keyword: str }, common, range, page), needApp),
    'GET /api-call/detail': querystring({ id: str }, ['id']),
    'GET /trace/detail': querystring({ traceId: str, app: str }, center ? ['traceId', 'app'] : ['traceId']),
    'GET /session/list': querystring(Object.assign({ actorId: str, visitorId: str, sessionId: str, bizId: str, tenantId: str, ip: str }, range, page), needApp),
    'GET /session/detail': querystring({ sessionId: str }, ['sessionId']),
    'GET /session/timeline': querystring(Object.assign({ sessionId: str, kind: str }, page), ['sessionId']),
    'POST /issue/status': null
  };
  if (!Object.prototype.hasOwnProperty.call(schemas, key)) return null;
  if (key === 'POST /issue/status') {
    return {
      body: {
        type: 'object',
        additionalProperties: true,
        required: ['status'],
        properties: { id: str, ids: { type: 'array', items: str }, status: { type: 'string', enum: ['open', 'resolved', 'ignored'] } }
      },
      confirm: true
    };
  }
  return { querystring: schemas[key] };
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
    const open = mcpRoute(method, path, !!options.center);
    const schema = open
      ? Object.assign(
          { summary, tags: ['审计'], 'x-mcp-scenarios': ['审计排障'], response: { 200: responses[response] } },
          open.querystring ? { querystring: open.querystring } : null,
          open.body ? { body: open.body } : null,
          open.confirm ? { 'x-mcp-confirm': true } : null
        )
      : { summary, hide: true, 'x-mcp-deny': true, response: { 200: responses[response] } };
    fastify.route(
      Object.assign(
        {
          method,
          url: `${options.prefix}${path}`,
          config: { audit: false },
          onRequest: scope ? [authenticate(scope)] : [],
          schema,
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
      return ingest.clientConfig({ clientKey: req.query.clientKey, origin: req.headers.origin, ip: req.ip });
    },
    { onRequest: cors }
  );

  route('GET', '/overview', '审计概览', 'view', 'overview', req => analytics.overview(req.query));
  route('GET', '/analytics/traffic', '流量分析', 'view', 'traffic', req => analytics.traffic(req.query));
  route('GET', '/analytics/traffic/detail', '会话构成细分', 'view', 'trafficDetail', req => analytics.trafficDetail(req.query));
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
  route('GET', '/setting/detail', '审计设置', 'view', 'setting', req => setting.detail(req.query));
  route('POST', '/setting/save', '保存审计设置', 'manage', 'setting', req => setting.save(req.body, req));
  route('POST', '/privacy/remove', '删除用户审计数据', 'manage', 'accepted', req => privacy.remove(req.body, req));
  route('GET', '/app/list', '接入应用列表', 'view', 'any', () => app.list());

  const { issue, sourcemap, performance, alert } = services;
  route('GET', '/log/list', '日志列表', 'sensitive', 'logList', req => query.list('log', req.query, req));
  route('GET', '/log/detail', '日志详情', 'sensitive', 'log', req => query.detail('log', req.query.id, req));
  route('GET', '/log/context', '日志上下文', 'sensitive', 'logContext', req => query.context(req.query, req));
  route('GET', '/analytics/api', '接口性能', 'view', 'any', req => performance.api(req.query));
  route('GET', '/issue/list', 'Issue 列表', 'view', 'any', req => issue.list(req.query));
  route('GET', '/issue/detail', 'Issue 详情', 'view', 'any', req => issue.detail(req.query));
  route('POST', '/issue/status', '修改 Issue 状态', 'manage', 'any', req => issue.setStatus(req.body, req));
  const upload = { bodyLimit: Math.max(10, Math.ceil((((options.sourcemap && options.sourcemap.maxBytes) || 100 * 1024 * 1024) * 1.2) / 1048576)) * 1048576 };
  route('GET', '/sourcemap/list', 'Source Map 列表', 'view', 'any', req => sourcemap.list(req.query));
  route('GET', '/sourcemap/missing', '缺少 Source Map 的脚本', 'view', 'any', req => sourcemap.missing(req.query));
  route('POST', '/sourcemap/upload', '上传 Source Map', 'manage', 'any', req => sourcemap.upload(req.body, req), upload);
  route('POST', '/sourcemap/remove', '删除 Source Map', 'manage', 'any', req => sourcemap.remove(req.body, req));
  route(
    'POST',
    '/sourcemap/push',
    '构建流程上传 Source Map',
    null,
    'any',
    req => sourcemap.upload(req.body, req, req.auditUploader),
    Object.assign(
      {
        onRequest: [
          async req => {
            req.auditUploader = await sourcemap.authorize(req.headers.authorization, registry);
          }
        ]
      },
      upload
    )
  );
  if (alert) {
    route('GET', '/alert/options', '告警选项', 'view', 'any', () => alert.options());
    route('GET', '/alert/rule/list', '告警规则列表', 'view', 'any', req => alert.rules(req.query));
    route('POST', '/alert/rule/save', '保存告警规则', 'manage', 'any', req => alert.saveRule(req.body, req));
    route('POST', '/alert/rule/remove', '删除告警规则', 'manage', 'any', req => alert.removeRule(req.body, req));
    route('POST', '/alert/rule/test', '测试告警通知', 'manage', 'any', req => alert.testRule(req.body, req));
    route('GET', '/alert/list', '告警列表', 'view', 'any', req => alert.list(req.query));
    route('GET', '/alert/detail', '告警详情', 'view', 'any', req => alert.detail(req.query));
  }
  if (!registry) return;
  route('POST', '/app/create', '创建接入应用', 'manage', 'any', req => app.create(req.body, req));
  route('POST', '/app/save', '修改接入应用', 'manage', 'any', req => app.save(req.body, req));
  route('POST', '/app/remove', '删除接入应用', 'manage', 'any', req => app.remove(req.body, req));
  route('POST', '/app/key/create', '新建上报密钥', 'manage', 'any', req => app.createKey(req.body, req));
  route('POST', '/app/key/remove', '吊销上报密钥', 'manage', 'any', req => app.removeKey(req.body, req));

  let gunzipActive = 0;
  const gunzipWait = [];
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
      await new Promise(resolve => {
        const acquire = () => {
          if (gunzipActive < 2) {
            gunzipActive++;
            resolve();
          } else gunzipWait.push(acquire);
        };
        acquire();
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        gunzipActive--;
        const next = gunzipWait.shift();
        if (next) next();
      };
      try {
        const stream = zlib.createGunzip();
        stream.receivedEncodedLength = 0;
        let decoded = 0;
        payload.on('data', chunk => {
          stream.receivedEncodedLength += chunk.length;
          if (stream.receivedEncodedLength > 4 * 1024 * 1024) stream.destroy(httpError(413, '压缩请求体过大'));
        });
        stream.on('data', chunk => {
          decoded += chunk.length;
          if (decoded > 16 * 1024 * 1024 || (stream.receivedEncodedLength > 0 && decoded > 1024 * 1024 && decoded / stream.receivedEncodedLength > 100)) {
            stream.destroy(httpError(413, '解压后内容过大'));
          }
        });
        stream.on('close', release);
        payload.pipe(stream);
        payload.on('error', err => stream.destroy(err));
        stream.prependListener('error', err => (err.statusCode = err.statusCode || 400));
        return stream;
      } catch (err) {
        release();
        throw err;
      }
    }
  };
  route('POST', '/server/ingest', '服务端批量上报', null, 'any', req => serverIngest.ingest(req.auditApp, req.body), remote);
  route('POST', '/server/heartbeat', '采集端心跳与配置', null, 'any', req => serverIngest.heartbeat(req.auditApp, req.body), Object.assign({}, remote, { bodyLimit: 64 * 1024 }));
});
