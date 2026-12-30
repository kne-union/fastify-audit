const fp = require('fastify-plugin');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createCollector, createLogStream, genReqId } = require('./libs/core/collector');
const { createStore } = require('./libs/core/store');
const { createRuntime } = require('./libs/core/runtime');
const { createReporter } = require('./libs/core/reporter');
const { createRegistry } = require('./libs/core/registry');
const { createLimiter } = require('./libs/utils/query');
const { fixed } = require('./libs/schema/tables');
const { MINUTE, KB, MB, httpError } = require('./libs/utils/common');

const readPackage = () => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  } catch (e) {
    return {};
  }
};

// 生成 @kne/fastify-sequelize connections 中的独立审计连接配置
const createConnectionConfig = (db, extra = {}) => ({
  ...extra,
  db: Object.assign({ logging: false, pool: { max: 4, min: 0, acquire: 10000, idle: 30000 } }, db),
  modelsPath: false,
  sqlPath: false
});

// 共用 PostgreSQL 业务库时另建小连接池
const clonePool = (Sequelize, source) => {
  const rest = Object.assign({}, source.options);
  delete rest.hooks;
  const { username, password, database } = source.config;
  return new Sequelize(database, username, password, Object.assign({}, rest, { logging: false, define: {}, pool: { max: 4, min: 0, acquire: 10000, idle: 30000 } }));
};

const plugin = fp(
  async (fastify, rawOptions) => {
    const pkg = readPackage();
    const sequelize = fastify.sequelize;
    if (!sequelize && !rawOptions.remote) throw new Error('[audit] 需要先注册 @kne/fastify-sequelize');
    const appName = process.env.APP_NAME || pkg.name || 'app';
    // 未显式指定时，自动使用名为 audit 的连接
    const autoConnection = sequelize && sequelize.listConnections && sequelize.listConnections().includes('audit') ? 'audit' : null;
    const options = Object.assign(
      {
        name: 'audit',
        prefix: '/api/v1/audit',
        dbTableNamePrefix: 't_audit_',
        modelPrefix: 'audit',
        app: appName,
        env: process.env.APP_ENV || process.env.NODE_ENV || 'development',
        release: process.env.APP_RELEASE || pkg.version || null,
        instanceId: process.env.HOSTNAME || os.hostname(),
        allowedApps: [],
        allowedEnvs: [],
        connectionName: autoConnection,
        allowSharedDb: false,
        center: false,
        remote: null,
        captureRequests: null,
        config: {},
        storage: null,
        geo: true,
        resolveActor: null,
        resolveBizId: null,
        parseOutcome: null,
        getAuthenticate: () => {
          const auth = fastify.account && fastify.account.authenticate;
          if (auth && auth.user && auth.admin) return [auth.user, auth.admin];
          const global = fastify.authenticate;
          return global && global.user && global.admin ? [global.user, global.admin] : [];
        },
        actionTemplates: [],
        skipRoutes: [],
        bodyDenyRoutes: [],
        queue: {},
        keepRatio: 0.1,
        bodyInlineLimit: 128 * KB,
        bodyRawLimit: 2 * MB,
        actionBufferLimit: 10000,
        removeActionsOnPrivacyDelete: false,
        rateLimit: {},
        clientConfig: {},
        timezoneOffset: 8,
        exportLimit: 10000,
        queryConcurrency: 2,
        queryTimeout: null,
        cleanupInterval: 5 * MINUTE,
        cleanupBudget: MINUTE,
        sessionInterval: 3000,
        rollupInterval: 10000,
        refreshInterval: 30000,
        shutdownTimeout: 3000,
        handleSignals: false,
        logs: {},
        captureServerErrors: true,
        captureCrash: true,
        crashDir: null,
        fingerprint: null,
        issueDetailPerMinute: 20,
        sourcemap: {},
        alerting: {},
        alertInterval: MINUTE,
        notifiers: {}
      },
      rawOptions
    );
    options.prefix = options.prefix.replace(/\/+$/, '');

    const collector = createCollector(fastify);

    const onSignal = () => {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
      fastify.close().finally(() => process.exit(0));
    };
    const attach = (runtime, beforeStop) => {
      // 独立审计中心默认不采集自身接口
      let detach = null;
      if (options.captureRequests ?? !options.center) {
        collector.sink = runtime.sink;
        if (options.logs !== false) {
          detach = collector.attachLogs();
          runtime.state.logAttached = !!detach;
          if (detach) collector.logs = runtime.logs.tee;
        }
      }
      if (options.handleSignals) {
        process.once('SIGTERM', onSignal);
        process.once('SIGINT', onSignal);
      }
      fastify.addHook('preClose', async () => {
        process.removeListener('SIGTERM', onSignal);
        process.removeListener('SIGINT', onSignal);
        collector.sink = null;
        collector.logs = null;
        if (detach) detach();
        beforeStop && beforeStop();
        await runtime.stop();
      });
    };

    // 远程模式：只采集并上报到独立审计中心，不需要数据库
    if (options.remote) {
      const reporter = createReporter(options.remote);
      const runtime = createRuntime({ fastify, options: Object.assign(options, { center: false, storage: null, geo: false }), store: null, mode: 'remote', reporter });
      const services = {
        action: { record: input => runtime.recordAction(input) },
        error: { capture: (error, opts) => runtime.captureError(error, opts) },
        outbound: { track: (opts, fn) => runtime.trackOutbound(opts, fn) },
        log: { write: input => runtime.logs.write(input) },
        system: { health: runtime.health, flush: runtime.flush }
      };
      await fastify.register(require('@kne/fastify-namespace'), {
        name: options.name,
        options,
        modules: [
          ['runtime', runtime],
          ['services', services]
        ]
      });
      fastify[options.name].ready = runtime.start();
      attach(runtime);
      return;
    }

    const mode = options.connectionName ? 'dedicated' : 'shared';
    if (options.connectionName && !sequelize.connection) throw new Error('[audit] 独立审计库需要 @kne/fastify-sequelize 4 及以上版本');
    const conn = options.connectionName ? sequelize.connection(options.connectionName) : sequelize;

    const CENTER_ONLY = ['application', 'credential', 'reporter', 'segment_usage'];
    const kinds = Object.keys(fixed).filter(kind => options.center || !CENTER_ONLY.includes(kind));
    const registered = await conn.addModels(path.resolve(__dirname, './libs/models'), { prefix: options.dbTableNamePrefix, modelPrefix: options.modelPrefix, pattern: `{${kinds.join(',')}}.js` });
    const models = Object.fromEntries(kinds.map(kind => [kind, registered[kind] || registered[kind.replace(/_(\w)/g, (m, c) => c.toUpperCase())]]));
    const tables = Object.fromEntries(Object.entries(models).map(([kind, model]) => [kind, model.getTableName()]));

    let instance = conn.instance;
    let owned = false;
    if (mode === 'shared' && instance.getDialect() === 'postgres') {
      instance = clonePool(sequelize.Sequelize, instance);
      owned = true;
    }
    const store = createStore({
      sequelize: instance,
      tables,
      prefix: tables.job.replace(/job$/, ''),
      queryTimeout: options.queryTimeout || (mode === 'dedicated' ? 10000 : 3000)
    });
    const runtime = createRuntime({ fastify, options, store, mode });
    const limiter = createLimiter(options.queryConcurrency, 3000);
    const limitQuery = fn => {
      if (runtime.state.status !== 'ready') return Promise.reject(httpError(503, '审计存储暂不可用'));
      return limiter(fn);
    };

    await fastify.register(require('@kne/fastify-namespace'), {
      name: options.name,
      options,
      modules: [
        ['models', models],
        ['runtime', runtime],
        ['limitQuery', limitQuery],
        ['registry', options.center ? createRegistry(runtime) : null],
        ['services', path.resolve(__dirname, './libs/services')],
        ['controllers', path.resolve(__dirname, './libs/controllers/index.js')]
      ]
    });

    let closed = false;
    let retryTimer = null;
    let attempts = 0;
    const init = async () => {
      try {
        if (!store.isPg) {
          if (mode === 'dedicated') await instance.query('PRAGMA auto_vacuum = INCREMENTAL');
          await instance.query('PRAGMA busy_timeout = 5000');
        }
        for (const model of Object.values(models)) {
          try {
            await model.sync();
          } catch (err) {
            // 多实例同时建表
            if (!/already exists|duplicate key/i.test(err.message)) throw err;
            await model.sync();
          }
        }
        if (closed) return;
        await runtime.start();
        if (closed) await runtime.stop();
      } catch (err) {
        if (closed) return;
        runtime.state.status = 'degraded';
        runtime.state.error = err.message;
        runtime.warn(err, '审计库初始化失败，稍后重试');
        if (runtime.alerts) runtime.alerts.reportDown(err).catch(() => {});
        retryTimer = setTimeout(init, Math.min(MINUTE, 2000 * 2 ** Math.min(attempts++, 5)));
        retryTimer.unref();
      }
    };

    // 后台初始化，不阻塞宿主启动
    fastify[options.name].ready = init();
    attach(runtime, () => {
      closed = true;
      clearTimeout(retryTimer);
    });
    if (owned) fastify.addHook('preClose', () => instance.close().catch(() => {}));
  },
  { name: 'fastify-audit' }
);

module.exports = plugin;
module.exports.createCollector = createCollector;
module.exports.createLogStream = createLogStream;
module.exports.genReqId = genReqId;
module.exports.createConnectionConfig = createConnectionConfig;
