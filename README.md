# fastify-audit

### 描述

Fastify 审计与可观测插件：浏览器打点、错误、接口调用、操作审计与流量统计

### 关键词

fastify, audit, observability, analytics, tracking

### 安装

```shell
npm i --save @kne/fastify-audit
```

### 概述

#### 项目概述

`@kne/fastify-audit` 是 Fastify 5 的审计与可观测插件，负责采集、存储和查询浏览器行为、前端错误、接口调用与操作审计，并提供 PV、UV 等基础流量统计。浏览器端配合 `@kne/audit-browser`，管理界面配合 `components-admin:Audit`。

#### 主要特性

- 自动记录接口摘要与请求/响应 body，脱敏规则内置，无需逐个接口声明
- `traceId` 串联前后端记录，身份只取自服务端鉴权结果，并回填到同一会话此前的前端事件
- 声明式与编程式操作审计
- 有界分级队列、批量写入与熔断；审计库不可用时不影响宿主启动和业务请求
- 按时间分表整段删除，容量超限时自动淘汰旧数据；所有模型均为物理删除
- 大体量 body 可写入 OSS / COS / S3 或本地目录
- 实时在线、PV、UV、会话数、登录用户数、趋势与热门页面
- 运行时可调的开关、采样率、保留期与容量
- 可作为独立审计中心集中接收多个应用的上报，接入方无需数据库

#### 使用场景

- 按用户、会话或 `traceId` 排查线上问题
- 留存关键业务操作记录
- 观察站点流量与接口错误情况

#### 安装

```bash
npm install @kne/fastify-audit
```

#### 快速开始

```javascript
const audit = require('@kne/fastify-audit');

const fastify = require('fastify')({ trustProxy: true, genReqId: audit.genReqId });
// 在注册其他路由之前调用，覆盖全部路由
audit.createCollector(fastify);

fastify.register(require('@kne/fastify-sequelize'), {
  db: mainDb,
  connections: { audit: audit.createConnectionConfig(auditDb) }
});
// ... 注册账号、业务等插件

fastify.register(audit, {
  app: 'my-app',
  storage: { provider: 'oss', adapter: () => fastify.aliyun.services.oss }
});
```

在宿主返回给后台的 `setting` 中加入 `auditEnabled: !!fastify.audit`，即可在 `AdminLayout` 的「平台管理」左栏显示审计菜单。

#### 独立部署与远程上报

审计中心开启 `center: true`，在后台登记接入应用，获得服务端密钥 `aud_...` 和浏览器公开标识 `pub_...`：

```javascript
fastify.register(require('@kne/fastify-sequelize'), {
  db: mainDb,
  connections: { audit: audit.createConnectionConfig(auditDb) }
});
fastify.register(audit, { app: 'audit-center', center: true });
```

Fastify 接入方只需提供中心地址和密钥：

```javascript
const fastify = require('fastify')({ genReqId: audit.genReqId });
audit.createCollector(fastify);
fastify.register(audit, {
  remote: { endpoint: 'https://audit.example.com/api/v1/audit', key: process.env.AUDIT_KEY }
});
```

采集、脱敏和操作审计的用法与内嵌模式一致。数据先在本地脱敏，再批量压缩上报；采样率等配置由中心下发。远程模式不注册 HTTP 路由，只提供 `action`、`error`、`outbound` 服务和 `system.health`、`system.flush`。

浏览器端把 `@kne/audit-browser` 的上报地址指向中心，并传入 `clientKey`。其他语言的后端可以直接调用 `/server/ingest`，格式见 API。

接入应用的 `app` 与 `env` 由凭证决定，上报内容中的同名字段会被忽略。查询列表、链路、导出和删除用户数据时必须指定 `app`。

#### 部署说明

- 支持 PostgreSQL 与 SQLite。独立审计库需要 `@kne/fastify-sequelize` 4 及以上，并且只有放在独立数据库实例上才能真正隔离负载。
- 未配置独立连接时数据写入业务库，使用更短的保留期和更小的容量，body 默认不采集，需要时设置 `allowSharedDb: true`。
- 位于网关之后需开启 `trustProxy`，否则限流与地区解析使用的是网关 IP。
- 跨域上报时，网关需放行 `x-audit-trace-id`、`x-audit-session-id`、`x-audit-biz-id` 请求头。
- 内置离线 IP 库需要 Node 22.12 及以上，低版本下地区记为 `unknown`。


### 示例

### API

#### 配置项

| 属性名 | 类型 | 默认值 | 说明 |
|-----|----|-----|----|
| name | string | `'audit'` | 命名空间 |
| prefix | string | `'/api/v1/audit'` | 路由前缀 |
| dbTableNamePrefix | string | `'t_audit_'` | 表前缀 |
| modelPrefix | string | `'audit'` | 模型名前缀 |
| app / env / release / instanceId | string | 取自环境变量或 package.json | `APP_NAME`、`APP_ENV` 或 `NODE_ENV`、`APP_RELEASE`、`HOSTNAME` |
| allowedApps / allowedEnvs | string[] | `[]` | 允许 SDK 上报的其他应用与环境，未列出的值回落到默认值 |
| connectionName | string | 存在名为 `audit` 的连接时为 `'audit'` | 独立审计库连接名 |
| center | boolean | `false` | 开启审计中心模式，提供接入应用管理和服务端上报接口 |
| remote | object | `null` | `{ endpoint, key, timeout }`，只采集并上报到审计中心，不需要数据库。`endpoint` 含路由前缀，`timeout` 默认 10s |
| captureRequests | boolean | 中心模式 `false`，其余 `true` | 是否采集宿主自身的接口 |
| allowSharedDb | boolean | `false` | 共用业务库时是否开启 body 采集 |
| config | object | `{}` | 运行时配置的默认值与上限，见下文 |
| storage | object | `null` | 对象存储，见下文 |
| getAuthenticate | function | 宿主的 `user` + `admin` 鉴权 | `(scope) => hooks`，scope 为 `view`、`sensitive`、`manage`；返回空则拒绝访问 |
| resolveActor | function | 取 `request.userInfo` | `(request) => ({ actorType, actorId, tenantId })`，同步函数 |
| resolveBizId | function | 取 `x-audit-biz-id` | `(request) => string` |
| parseOutcome | function | 识别 `@kne/fastify-response-data-format` | `(request, reply, head) => ({ bizCode, failed, serverError })`，`head` 为响应前 64 个字符 |
| actionTemplates | array | `[]` | 内置模板 `account`、`export`、`permission`、`signature`，或 `{ pattern, action, writeOnly }` |
| skipRoutes / bodyDenyRoutes | string[] | `[]` | 不采集的路由 / 不记 body 的路由，支持 `*` |
| geo | boolean \| function \| object | `true` | `false` 关闭；`(ip) => ({ country, province, city, isp })`；`{ v4, v6 }` 指定 xdb 文件 |
| queue | object | `{}` | `maxBytes`（32MB）、`maxItems`、`batchSize`、`flushInterval` 等 |
| keepRatio | number | `0.1` | 成功接口摘要进入延长保留的比例 |
| bodyInlineLimit / bodyRawLimit | number | 128KB / 2MB | 压缩后入库阈值 / 单侧原文上限。超过原文上限的 JSON 不保存 |
| actionBufferLimit | number | `10000` | 待写入操作审计的缓冲上限，超出后丢弃新记录 |
| removeActionsOnPrivacyDelete | boolean | `false` | 删除用户数据时是否一并删除操作审计 |
| rateLimit | object | `{ ip: 3000, session: 600, app: 60000 }` | 每实例每分钟接收的事件数上限 |
| clientConfig | object | `{}` | 下发给 SDK 的 `flushInterval`、`batchSize` 等 |
| timezoneOffset | number | `8` | 按天统计使用的时区偏移（小时） |
| exportLimit | number | `10000` | 单次导出最大行数 |
| queryConcurrency / queryTimeout | number | `2` / 独立库 10s、共库 3s | 查询并发与超时（超时仅 PostgreSQL） |
| cleanupInterval | number | 5 分钟 | 清理间隔，`0` 关闭 |
| handleSignals | boolean | `false` | 收到 `SIGTERM` / `SIGINT` 时关闭实例并退出 |

#### 辅助函数

| 函数 | 参数 | 返回值 | 说明 |
|-----|----|-----|----|
| createCollector | fastify | object | 前置采集入口 |
| genReqId | req | string | 使 `request.id` 与 `traceId` 一致 |
| createConnectionConfig | db, extra | object | 独立审计连接配置，不加载宿主模型和 SQL |

#### 运行时配置 config

列表项在后台只能追加，开关、采样率、保留期和容量不能超过静态配置。

| 属性名 | 独立库默认 | 共库默认 | 说明 |
|-----|----|-----|----|
| enabled / clientEnabled | true | true | 采集总开关 / SDK 开关 |
| bodyEnabled | true | false | body 采集 |
| apiSampleRate / clientSampleRate | 1 | 1 | 成功接口采样率（错误与慢请求始终记录）/ SDK 采样率 |
| slowThresholdMs | 3000 | 3000 | 慢请求阈值 |
| excludeRoutes / countOnlyRoutes / redactKeys | [] | [] | 排除路由 / 只计数路由 / 补充脱敏字段 |
| retentionDays.body | 3 | 1 | 普通 body |
| retentionDays.bodyError | 14 | 1 | 错误与慢请求 body |
| retentionDays.apiCall | 7 | 7 | 成功接口摘要 |
| retentionDays.apiCallKept | 30 | 14 | 延长保留、错误与慢请求摘要 |
| retentionDays.event | 30 | 14 | 事件明细 |
| retentionDays.action | 180 | 180 | 操作审计 |
| retentionDays.session / rollup | 90 | 90 | 会话与汇总 |
| capacityMB.body | 5120 | 512 | body 容量 |
| capacityMB.light | 5120 | 512 | 明细容量 |
| capacityMB.rollup | 1024 | 128 | 汇总容量 |

#### 对象存储 storage

| 属性名 | 类型 | 默认值 | 说明 |
|-----|----|-----|----|
| provider | string | - | `local`、`oss`、`cos`、`s3` 或自定义名称 |
| adapter | object \| function | - | 需提供 `uploadFile({ file, filename })`、`downloadFile({ filename })`、`deleteFile({ filename })`，可选 `deleteFiles` |
| root | string | - | `local` 的存放目录 |
| prefix | string | `'audit'` | 对象键前缀 |
| legacy | object | `{}` | `{ [provider]: adapter }`，切换存储后继续读取和清理旧对象 |

#### 路由级配置

```javascript
fastify.get('/internal', { config: { audit: false } }, handler); // 不采集
fastify.post('/orders', {
  config: { audit: { action: 'order.create', targetType: 'order', target: 'body.orderId', body: false } }
}, handler);
```

`target` 可以是 request 上的路径或 `(request) => id`；`changes` 为 `(request, reply) => object`。

#### 服务方法

通过 `fastify.audit.services` 调用。`request.auditTraceId`、`request.auditSessionId` 可在业务中读取。

| 方法 | 参数 | 返回值 | 说明 |
|-----|----|-----|----|
| action.record | `{ action, request, targetType, targetId, result, changes, payload, ... }` | row | 异步记录操作审计，不参与业务事务；缓冲已满时返回 `null` |
| error.capture | error, `{ request, errorType, payload }` | row | 记录服务端或任务错误 |
| outbound.track | `{ service, method, url, route, request, getStatus }`, fn | fn 的结果 | 包装出站调用，只记摘要 |
| privacy.remove | `{ actorId, app }` 或 `{ visitorId, app }` | `{ accepted }` | 后台删除用户数据 |
| system.health / flush / cleanup | - | - | 健康状态 / 立即落库 / 执行清理 |

#### HTTP 接口

前缀为 `{prefix}`。时间和 `from`、`to` 均为毫秒时间戳。列表支持 `cursor` 与 `limit`（默认 20，最大 100），返回 `{ pageData, nextCursor }`。全部路由带 `hide` 与 `x-mcp-deny`。

| 方法 | 路径 | 权限 | 说明 |
|-----|----|----|----|
| POST | /ingest | 公开 | SDK 批量上报，`text/plain` |
| GET | /client-config | 公开 | SDK 远程配置 |
| GET | /overview | view | 概览，支持 `app`、`env` |
| GET | /analytics/traffic | view | 流量统计，支持 `app`、`env` |
| GET | /event/list、/event/detail | view | 事件 |
| GET | /api-call/list、/api-call/detail | view | 接口调用 |
| GET | /api-call/body | sensitive | 请求与响应正文 |
| GET | /action/list、/action/detail | view | 操作审计 |
| GET | /trace/detail | view | 按 `traceId` 查看链路 |
| GET | /session/list、/session/detail、/session/timeline | view | 会话与时间线 |
| GET | /export | sensitive | 导出 CSV |
| GET | /setting/detail | view | 配置、能力与存储占用 |
| POST | /setting/save | manage | 保存运行时配置 |
| POST | /privacy/remove | manage | 删除用户数据 |
| GET | /app/list | view | 接入应用列表，返回 `{ center, selfApp, pageData }` |

`/overview` 与 `/analytics/traffic` 都返回总量、`trend`、`topPages`、可选环境 `envs` 和等长的上一周期总量 `previous`（超出保留期时为 `null`）。接口指标在采样前计数，不受采样率影响。

| 接口 | 字段 | 说明 |
|-----|----|----|
| /overview | apiSlow / apiAvgMs | 慢请求数 / 平均耗时（毫秒） |
| /overview | outcomes / errorTypes | 失败结果与错误类型分布，`[{ name, value }]` |
| /overview | apis | `errors`、`slow`、`calls` 三种排序的前 10 个接口，`[{ route, calls, errors, slow, avgMs }]`，`route` 含请求方法 |
| /analytics/traffic | breakdown | 会话按 `deviceType`、`browser`、`os`、`region`、`source` 的分布 |

`/api-call/list` 与导出的 `outcome=failed` 表示全部非成功结果。三类记录列表、会话列表与导出都支持按 `app`、`env` 筛选。

#### 中心模式接口

仅 `center: true` 时提供。列表、链路、导出和删除用户数据必须带 `app`，`/overview` 与 `/analytics/traffic` 可选。`POST /ingest`（请求体）和 `GET /client-config`（查询参数）需带 `clientKey`。

| 方法 | 路径 | 权限 | 参数 | 说明 |
|-----|----|----|----|----|
| POST | /app/create | manage | `{ app, title, env, allowedOrigins, rateLimit, quotaMB }` | 创建应用，返回 `{ app, secret }`，密钥明文只返回这一次 |
| POST | /app/save | manage | `{ app, title, allowedOrigins, enabled, rateLimit, quotaMB }` | 修改应用 |
| POST | /app/remove | manage | `{ app }` | 删除应用与凭证，历史数据随保留期清理 |
| POST | /app/key/create | manage | `{ app }` | 新增密钥，每个应用最多 2 把 |
| POST | /app/key/remove | manage | `{ app, keyId }` | 吊销密钥 |
| POST | /server/ingest | 服务端密钥 | 见下 | 批量上报，返回 `{ accepted, rejected }` |
| POST | /server/heartbeat | 服务端密钥 | `{ instanceId, release, health }` | 上报实例状态并获取采集配置 |

- `allowedOrigins` 为空时不限制浏览器来源。
- `rateLimit` 为每实例每分钟接收条数，默认 120000；`quotaMB` 为明细与 body 的估算配额，默认 2048，用尽后丢弃新明细，操作审计不受影响。

`/server/*` 使用 `Authorization: Bearer <secret>`，请求体为 JSON，可加 `Content-Encoding: gzip`。解压后最大 16MB，单批最多 2000 条。

```json
{
  "batchId": "b-20261229-0001",
  "release": "1.2.0",
  "instanceId": "host-1",
  "calls": [{ "id": "c1", "occurredAt": 1798520400000, "method": "POST", "route": "/orders", "statusCode": 200, "durationMs": 35, "actorId": "u1", "body": { "request": { "body": {} }, "response": { "body": {} } } }],
  "events": [{ "id": "e1", "type": "error", "name": "TypeError", "message": "failed" }],
  "actions": [{ "id": "a1", "action": "order.create", "targetId": "o1", "actorId": "u1" }]
}
```

重试时保持 `batchId`、记录 `id` 和 `occurredAt` 不变即可去重；`batchId` 只在单个实例的内存中判重。返回 429、401、403 或 5xx 时可退避重试。
