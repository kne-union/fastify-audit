### 项目概述

`@kne/fastify-audit` 是 Fastify 5 的审计与可观测插件，负责采集、存储和查询浏览器行为、前后端错误、接口调用、服务端日志与操作审计，并提供错误聚合、接口性能分析、告警和基础流量统计。浏览器端配合 `@kne/audit-browser`，管理界面配合 `components-admin:Audit`。

### 主要特性

- 自动记录接口摘要与请求/响应 body，脱敏规则内置，无需逐个接口声明
- `traceId` 串联前后端记录，身份只取自服务端鉴权结果，并回填到同一会话此前的前端事件
- 声明式与编程式操作审计
- 自动旁路采集 pino 日志，支持中文全文检索和上下文查看
- 前端错误、5xx、任务错误与进程崩溃按指纹聚合为 Issue，跟踪解决状态与回归
- 用 Source Map 还原前端堆栈，支持上传和从共享源拉取
- 接口错误率与 P50 / P95 / P99，分钟级汇总
- 可配置告警规则，通过邮件、Webhook 或自定义通道通知
- 有界分级队列、批量写入与熔断；审计库不可用时不影响宿主启动和业务请求
- 按时间分表整段删除，容量超限时自动淘汰旧数据；所有模型均为物理删除
- 大体量 body 可写入 OSS / COS / S3 或本地目录
- 实时在线、PV、UV、会话数、登录用户数、趋势与热门页面
- 运行时可调的开关、采样率、保留期与容量
- 可作为独立审计中心集中接收多个应用的上报，接入方无需数据库

### 使用场景

- 按用户、会话或 `traceId` 排查线上问题
- 留存关键业务操作记录
- 跟踪线上错误并在异常时收到告警
- 观察站点流量与接口错误情况

### 安装

```bash
npm install @kne/fastify-audit
```

### 快速开始

```javascript
const audit = require('@kne/fastify-audit');

const fastify = require('fastify')({ logger: true, trustProxy: true, genReqId: audit.genReqId });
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

### 独立部署与远程上报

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

采集、脱敏和操作审计的用法与内嵌模式一致。数据先在本地脱敏，再批量压缩上报；采样率等配置由中心下发。远程模式不注册 HTTP 路由，只提供 `action`、`error`、`log`、`outbound` 服务和 `system.health`、`system.flush`。

浏览器端把 `@kne/audit-browser` 的上报地址指向中心，并传入 `clientKey`。其他语言的后端可以直接调用 `/server/ingest`，格式见 API。

接入应用的 `app` 与 `env` 由凭证决定，上报内容中的同名字段会被忽略。查询列表、链路、导出和删除用户数据时必须指定 `app`。

### 部署说明

- 支持 PostgreSQL 与 SQLite。独立审计库需要 `@kne/fastify-sequelize` 4 及以上，并且只有放在独立数据库实例上才能真正隔离负载。
- 未配置独立连接时数据写入业务库，使用更短的保留期和更小的容量，body 和日志默认不采集，需要时设置 `allowSharedDb: true`。
- 位于网关之后需开启 `trustProxy`，否则限流与地区解析使用的是网关 IP。
- 跨域上报时，网关需放行 `x-audit-trace-id`、`x-audit-session-id`、`x-audit-biz-id` 请求头。
- 内置离线 IP 库需要 Node 22.12 及以上，低版本下地区记为 `unknown`。
