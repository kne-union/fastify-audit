const fp = require('fastify-plugin');
const { tbl } = require('../core/store');
const { parseRange } = require('../utils/query');
const { MINUTE, HOUR, DAY, text, matchRoute, httpError } = require('../utils/common');

const requiredApp = (options, app) => {
  const value = text(app, 128);
  if (options.center && !value) throw httpError(400, 'app 不能为空');
  return value;
};
const { isCatchAllDim, routePath } = require('../utils/resource');

const METRICS = { pv: 'pv', api: 'apiCalls', api_error: 'apiErrors', error: 'errors', api_route_slow: 'apiSlow', api_route_ms: 'apiMs', res: 'resCalls', res_error: 'resErrors', res_route_slow: 'resSlow', res_route_ms: 'resMs' };
const NAV_SUM = { nav_ttfb: 'ttfb', nav_fp: 'fp', nav_fcp: 'fcp', nav_lcp: 'lcp', nav_dom: 'domReady', nav_load: 'load' };
const NAV_METRICS = ['nav'].concat(
  Object.keys(NAV_SUM),
  Object.keys(NAV_SUM).map(key => `${key}_n`)
);
const ROUTE_METRICS = { api_route: 'calls', api_route_error: 'errors', api_route_slow: 'slow', api_route_ms: 'ms' };
const RES_ROUTE_METRICS = { res_route: 'calls', res_route_error: 'errors', res_route_slow: 'slow', res_route_ms: 'ms', res_route_bytes: 'bytes', res_route_bytes_n: 'sized' };
const ROUTE_TOTALS = { api_route: 'apiCalls', api_route_error: 'apiErrors', api_route_slow: 'apiSlow', api_route_ms: 'apiMs' };
const RES_FROM_API = { api_route: 'resCalls', api_route_error: 'resErrors', api_route_slow: 'resSlow', api_route_ms: 'resMs' };
const NAV_ROUTE_KEYS = ['ttfb', 'fcp', 'lcp', 'load'];
const NAV_ROUTE_METRICS = ['nav_route'].concat(...NAV_ROUTE_KEYS.map(key => [`nav_route_${key}`, `nav_route_${key}_n`]));
const RANK_LIMIT = 10;
const BREAKDOWN_LIMIT = 8;
const PART_LIMIT = 20;
// 键为返回字段，值为会话表表达式
const BREAKDOWN = {
  deviceType: '"device_type"',
  browser: '"browser"',
  os: '"os"',
  region: `COALESCE(NULLIF("province", ''), "country")`,
  source: '"utm_source"',
  language: '"language"',
  systemLanguage: '"system_language"'
};
// 各维度的下一级；设备与语言没有下一级
const PARTS = {
  browserVersion: '"browser_version"',
  osVersion: '"os_version"',
  city: '"city"',
  utmCampaign: '"utm_campaign"'
};
const BREAKDOWN_PARTS = {
  browser: ['browserVersion'],
  os: ['osVersion'],
  region: ['city'],
  source: ['utmCampaign']
};

const average = (ms, calls) => (calls > 0 ? Math.round(ms / calls) : null);
const rank = (list, key) =>
  list
    .filter(item => item[key] > 0)
    .sort((a, b) => b[key] - a[key] || b.calls - a.calls || (a.route < b.route ? -1 : 1))
    .slice(0, RANK_LIMIT);

// 打开耗时按应用或页面归组，等待最久的在前；浏览器不支持 LCP 时依次用首屏、全部加载代替
const rankNav = (rows, keyOf, pick, limit) => {
  const groups = new Map();
  rows.forEach(row => {
    // 超出种类上限的页面不参与排行
    if (row.dim === 'other') return;
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, { base: pick(row), sums: {} });
    const { sums } = groups.get(key);
    sums[row.metric] = (sums[row.metric] || 0) + Number(row.total);
  });
  const wait = item => item.lcp ?? item.fcp ?? item.load ?? -1;
  return [...groups.values()]
    .map(({ base, sums }) => Object.assign(base, { samples: sums.nav_route || 0 }, ...NAV_ROUTE_KEYS.map(key => ({ [key]: average(sums[`nav_route_${key}`] || 0, sums[`nav_route_${key}_n`] || 0) }))))
    .sort((a, b) => wait(b) - wait(a) || b.samples - a.samples)
    .slice(0, limit);
};

module.exports = fp(async (fastify, options) => {
  const { runtime, services, limitQuery } = fastify[options.name];
  const store = runtime.store;
  const offset = Math.round(options.timezoneOffset * HOUR);

  const collect = async (query, withApi) => {
    const { from, to } = parseRange(query, { max: Math.max(90 * DAY, runtime.limits.retentionCeiling.rollup * DAY) });
    const app = requiredApp(options, query.app);
    const env = text(query.env, 128);
    const span = to - from;
    const granularity = span <= 2 * DAY ? 'hour' : 'day';
    const step = granularity === 'hour' ? HOUR : DAY;
    const shift = granularity === 'hour' ? 0 : offset;
    // 汇总按整点存储，统计起点对齐到整点
    const start = Math.floor(from / HOUR) * HOUR;
    const align = t => Math.floor((t + shift) / step) * step - shift;
    const bucketOf = column => `(CAST((${column} + ${shift}) / ${step} AS BIGINT) * ${step} - ${shift})`;
    const scopeSql = `${app ? ' AND "app" = ?' : ''}${env ? ' AND "env" = ?' : ''}`;
    const scopeArgs = [app, env].filter(Boolean);
    const metrics = withApi ? Object.keys(METRICS).concat(NAV_METRICS) : ['pv'];
    const metricSql = metrics.map(m => `'${m}'`).join(',');
    const rollup = tbl(store.tables.rollup);
    const session = tbl(store.tables.session);
    const range = `"bucket" >= ? AND "bucket" < ?${scopeSql}`;
    const sessionRange = `"started_at" >= ? AND "started_at" < ? AND "visitor_id" IS NOT NULL${scopeSql}`;

    const empty = () => Object.assign({ pv: 0, uv: 0, sessions: 0 }, ...metrics.map(m => ({ [METRICS[m] || m]: 0 })));
    const finish = item => {
      if (!withApi) return item;
      const next = Object.assign({}, item);
      const apiMs = next.apiMs;
      const resMs = next.resMs;
      delete next.apiMs;
      delete next.resMs;
      NAV_METRICS.forEach(key => delete next[key]);
      return Object.assign(next, { apiAvgMs: average(apiMs, next.apiCalls), resAvgMs: average(resMs, next.resCalls) });
    };
    const pagesOf = item => {
      const pages = { samples: Number(item.nav) || 0 };
      Object.keys(NAV_SUM).forEach(metric => {
        pages[NAV_SUM[metric]] = average(Number(item[metric]) || 0, Number(item[`${metric}_n`]) || 0);
      });
      return pages;
    };
    const points = new Map();
    for (let t = align(start); t < to; t += step) points.set(t, Object.assign({ time: t }, empty()));
    const totals = empty();

    // 上一周期与当前周期等长且首尾相接；已超出保留期时不做对比
    const before = { from: start - (to - start), to: start };
    const now = Date.now();
    const comparable = before.from >= now - Math.min(runtime.config.retentionDays.session, runtime.config.retentionDays.rollup) * DAY;

    const data = await store.guarded(async opts => {
      const q = (sql, args) => store.select(sql, [...args, ...scopeArgs], opts);
      const visitors = args => q(`SELECT COUNT(*) AS "sessions", COUNT(DISTINCT "visitor_id") AS "uv", COUNT(DISTINCT "actor_id") AS "users" FROM ${session} WHERE ${sessionRange}`, args);
      const counts = await q(`SELECT "metric", "bucket", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN (${metricSql}) AND ${range} GROUP BY "metric", "bucket"`, [start, to]);
      const [all] = await visitors([start, to]);
      const series = await q(`SELECT ${bucketOf('"started_at"')} AS "t", COUNT(*) AS "sessions", COUNT(DISTINCT "visitor_id") AS "uv" FROM ${session} WHERE ${sessionRange} GROUP BY 1`, [start, to]);
      const [online] = await q(`SELECT COUNT(DISTINCT "visitor_id") AS "total" FROM ${session} WHERE "last_seen_at" >= ? AND "visitor_id" IS NOT NULL${scopeSql}`, [now - 5 * MINUTE]);
      const pages = await q(`SELECT "dim", SUM("value") AS "total" FROM ${rollup} WHERE "metric" = 'pv_route' AND ${range} GROUP BY "dim" ORDER BY SUM("value") DESC, "dim" LIMIT ${RANK_LIMIT}`, [start, to]);
      // 环境选项不受当前环境筛选影响
      const envs = await store.select(`SELECT DISTINCT "env" FROM ${rollup} WHERE "bucket" >= ? AND "bucket" < ?${app ? ' AND "app" = ?' : ''} ORDER BY "env"`, [start, to, ...(app ? [app] : [])], opts);
      const result = { counts, all, series, online, pages, envs };
      if (comparable) {
        result.beforeCounts = await q(`SELECT "metric", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN (${metricSql}) AND ${range} GROUP BY "metric"`, [before.from, before.to]);
        [result.beforeAll] = await visitors([before.from, before.to]);
      }
      if (withApi) {
        const sums = Object.keys(ROUTE_METRICS).map(m => `SUM(CASE WHEN "metric" = '${m}' THEN "value" ELSE 0 END) AS "${ROUTE_METRICS[m]}"`);
        result.dims = await q(`SELECT "metric", "dim", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN ('api_outcome','error_type') AND ${range} GROUP BY "metric", "dim" ORDER BY SUM("value") DESC, "dim"`, [start, to]);
        result.routes = await q(
          `SELECT "dim", ${sums.join(', ')} FROM ${rollup} WHERE "metric" IN (${Object.keys(ROUTE_METRICS)
            .map(m => `'${m}'`)
            .join(',')}) AND ${range} GROUP BY "dim"`,
          [start, to]
        );
        const resSums = Object.keys(RES_ROUTE_METRICS).map(m => `SUM(CASE WHEN "metric" = '${m}' THEN "value" ELSE 0 END) AS "${RES_ROUTE_METRICS[m]}"`);
        result.resRoutes = await q(
          `SELECT "dim", ${resSums.join(', ')} FROM ${rollup} WHERE "metric" IN (${Object.keys(RES_ROUTE_METRICS)
            .map(m => `'${m}'`)
            .join(',')}) AND ${range} GROUP BY "dim"`,
          [start, to]
        );
        result.navRoutes = await q(`SELECT "app", "dim", "metric", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN (${NAV_ROUTE_METRICS.map(m => `'${m}'`).join(',')}) AND ${range} GROUP BY "app", "dim", "metric"`, [start, to]);
        // 历史通配路由和忽略路由都要从接口总量里扣掉，通配路由再计入前端资源
        const routeSql = Object.keys(ROUTE_METRICS)
          .map(m => `'${m}'`)
          .join(',');
        result.routeBuckets = await q(`SELECT "metric", "dim", "bucket", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN (${routeSql}) AND ${range} GROUP BY "metric", "dim", "bucket"`, [start, to]);
        if (comparable) result.beforeRouteBuckets = await q(`SELECT "metric", "dim", SUM("value") AS "total" FROM ${rollup} WHERE "metric" IN (${routeSql}) AND ${range} GROUP BY "metric", "dim"`, [before.from, before.to]);
      } else {
        result.breakdown = {};
        for (const key of Object.keys(BREAKDOWN)) {
          result.breakdown[key] = await q(`SELECT ${BREAKDOWN[key]} AS "name", COUNT(*) AS "total" FROM ${session} WHERE ${sessionRange} GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT ${BREAKDOWN_LIMIT}`, [start, to]);
        }
      }
      return result;
    }, true);

    const ignoredRoutes = withApi ? runtime.config.ignoredRoutes || [] : [];
    const ignored = dim => isCatchAllDim(dim) || (ignoredRoutes.length > 0 && matchRoute(routePath(dim), ignoredRoutes));
    const drop = (target, metric, value) => {
      const key = ROUTE_TOTALS[metric];
      if (key) target[key] = Math.max(0, (Number(target[key]) || 0) - Number(value));
    };
    const addResource = (target, metric, value) => {
      const key = RES_FROM_API[metric];
      if (key) target[key] = (Number(target[key]) || 0) + Number(value);
    };
    data.counts.forEach(row => {
      const key = METRICS[row.metric] || row.metric;
      totals[key] += Number(row.total);
      const point = points.get(align(Number(row.bucket)));
      if (point) point[key] = (Number(point[key]) || 0) + Number(row.total);
    });
    (data.routeBuckets || []).forEach(row => {
      if (!ignored(row.dim)) return;
      drop(totals, row.metric, row.total);
      const point = points.get(align(Number(row.bucket)));
      if (point) drop(point, row.metric, row.total);
      if (!isCatchAllDim(row.dim)) return;
      addResource(totals, row.metric, row.total);
      if (point) addResource(point, row.metric, row.total);
    });
    data.series.forEach(row => {
      const point = points.get(Number(row.t));
      if (point) Object.assign(point, { uv: Number(row.uv), sessions: Number(row.sessions) });
    });
    Object.assign(totals, { uv: Number(data.all.uv), sessions: Number(data.all.sessions) });

    let previous = null;
    let previousPages = null;
    if (comparable) {
      previous = empty();
      data.beforeCounts.forEach(row => (previous[METRICS[row.metric] || row.metric] = Number(row.total)));
      (data.beforeRouteBuckets || []).forEach(row => {
        if (!ignored(row.dim)) return;
        drop(previous, row.metric, row.total);
        if (isCatchAllDim(row.dim)) addResource(previous, row.metric, row.total);
      });
      previousPages = pagesOf(previous);
      const { uv, sessions, users } = data.beforeAll;
      previous = Object.assign({}, before, finish(Object.assign(previous, { uv: Number(uv), sessions: Number(sessions) })), { loginUsers: Number(users) });
    }

    const uvDetailLimited = from < now - runtime.retentionOf('event', 'n') - HOUR;
    const topPages = data.pages.map(row => ({ route: row.dim, pv: Number(row.total), uv: uvDetailLimited ? null : 0 }));
    if (!uvDetailLimited && topPages.length) {
      const segments = store.findSegments('event', start, to);
      if (segments.length) {
        const args = [];
        const union = segments.map(s => {
          args.push(start, to, ...topPages.map(p => p.route), ...scopeArgs);
          return `SELECT "route", "visitor_id" FROM ${tbl(s.id)} WHERE "occurred_at" >= ? AND "occurred_at" < ? AND "name" = 'pageview' AND "type" = 'track' AND "route" IN (${topPages.map(() => '?').join(',')})${scopeSql}`;
        });
        const rows = await store
          .guarded(opts => store.select(`SELECT "route", COUNT(DISTINCT "visitor_id") AS "uv" FROM (${union.join(' UNION ALL ')}) AS "u" GROUP BY "route"`, args, opts), true)
          .catch(err => {
            if (store.isMissingTable(err)) return [];
            throw err;
          });
        rows.forEach(row => {
          const found = topPages.find(p => p.route === row.route);
          if (found) found.uv = Number(row.uv);
        });
      }
    }

    const result = Object.assign({ from, to, granularity, online: Number(data.online.total) }, finish(totals), {
      loginUsers: Number(data.all.users),
      previous,
      envs: data.envs.map(row => row.env).filter(Boolean),
      trend: [...points.values()].map(finish),
      topPages,
      uvDetailLimited
    });
    const toNamed = list => list.map(row => ({ name: row.name || null, value: Number(row.total) }));
    if (!withApi) {
      return Object.assign(result, { breakdown: Object.fromEntries(Object.entries(data.breakdown).map(([key, list]) => [key, toNamed(list)])), breakdownParts: BREAKDOWN_PARTS });
    }

    const dimsOf = metric => toNamed(data.dims.filter(row => row.metric === metric).map(row => ({ name: row.dim, total: row.total })));
    const routes = data.routes
      .filter(row => !ignored(row.dim))
      .map(row => {
        const calls = Number(row.calls);
        return { route: row.dim, calls, errors: Number(row.errors), slow: Number(row.slow), avgMs: average(Number(row.ms), calls) };
      });
    const resources = (data.resRoutes || [])
      .filter(row => row.dim !== 'other')
      .map(row => {
        const calls = Number(row.calls);
        return { route: row.dim, calls, errors: Number(row.errors), slow: Number(row.slow), avgMs: average(Number(row.ms), calls), avgBytes: average(Number(row.bytes), Number(row.sized)) };
      })
      .concat(
        data.routes
          .filter(row => isCatchAllDim(row.dim))
          .map(row => {
            const calls = Number(row.calls);
            return { route: row.dim, calls, errors: Number(row.errors), slow: Number(row.slow), avgMs: average(Number(row.ms), calls) };
          })
      );
    return Object.assign(result, {
      outcomes: dimsOf('api_outcome'),
      errorTypes: dimsOf('error_type'),
      apis: { errors: rank(routes, 'errors'), slow: rank(routes, 'slow'), calls: rank(routes, 'calls') },
      frontend: {
        calls: result.resCalls,
        errors: result.resErrors,
        slow: result.resSlow,
        avgMs: result.resAvgMs,
        pages: pagesOf(totals),
        previousPages,
        trend: [...points.values()].map(point => Object.assign({ time: point.time }, pagesOf(point), { calls: point.resCalls, errors: point.resErrors, slow: point.resSlow })),
        byApp: rankNav(
          data.navRoutes,
          row => row.app,
          row => ({ app: row.app }),
          50
        ),
        byPage: rankNav(
          data.navRoutes,
          row => `${row.app}|${row.dim}`,
          row => ({ app: row.app, route: row.dim }),
          RANK_LIMIT
        ),
        resources: { errors: rank(resources, 'errors'), slow: rank(resources, 'slow'), calls: rank(resources, 'calls'), size: rank(resources, 'avgBytes') }
      }
    });
  };

  // 某一构成项的细分；未传 name 表示该维度无值的会话
  const trafficDetail = async query => {
    const dimension = text(query.dimension, 32);
    if (!Object.prototype.hasOwnProperty.call(BREAKDOWN_PARTS, dimension)) throw httpError(400, 'dimension 无效');
    const { from, to } = parseRange(query, { max: Math.max(90 * DAY, runtime.limits.retentionCeiling.rollup * DAY) });
    const name = text(query.name, 200) || null;
    const app = requiredApp(options, query.app);
    const env = text(query.env, 128);
    const field = `NULLIF(${BREAKDOWN[dimension]}, '')`;
    const scope = `"started_at" >= ? AND "started_at" < ? AND "visitor_id" IS NOT NULL${app ? ' AND "app" = ?' : ''}${env ? ' AND "env" = ?' : ''}`;
    // 与流量统计使用相同的整点起点，保证两处数字一致
    const args = [Math.floor(from / HOUR) * HOUR, to, app, env].filter(value => value !== null && value !== undefined && value !== '');
    const session = tbl(store.tables.session);
    const where = `${scope} AND ${name ? `${field} = ?` : `${field} IS NULL`}`;
    const whereArgs = name ? [...args, name] : args;
    return store.guarded(async opts => {
      const [all] = await store.select(`SELECT COUNT(*) AS "total" FROM ${session} WHERE ${scope}`, args, opts);
      const [own] = await store.select(`SELECT COUNT(*) AS "total" FROM ${session} WHERE ${where}`, whereArgs, opts);
      const parts = [];
      for (const key of BREAKDOWN_PARTS[dimension]) {
        const rows = await store.select(`SELECT NULLIF(${PARTS[key]}, '') AS "name", COUNT(*) AS "total" FROM ${session} WHERE ${where} GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT ${PART_LIMIT}`, whereArgs, opts);
        parts.push({ key, items: rows.map(row => ({ name: row.name || null, value: Number(row.total) })) });
      }
      return { dimension, name, sessions: Number(all.total), value: Number(own.total), parts };
    }, true);
  };

  services.analytics = {
    traffic: (query = {}) => limitQuery(() => collect(query, false)),
    trafficDetail: (query = {}) => limitQuery(() => trafficDetail(query)),
    overview: async (query = {}) => {
      requiredApp(options, query.app);
      if (runtime.state.status !== 'ready') {
        // 存储不可用时仍返回健康状态
        const { from, to } = parseRange(query, { max: 3650 * DAY });
        return {
          from,
          to,
          granularity: to - from <= 2 * DAY ? 'hour' : 'day',
          online: 0,
          pv: 0,
          uv: 0,
          sessions: 0,
          loginUsers: 0,
          apiCalls: 0,
          apiErrors: 0,
          apiSlow: 0,
          apiAvgMs: null,
          resCalls: 0,
          resErrors: 0,
          resSlow: 0,
          resAvgMs: null,
          errors: 0,
          previous: null,
          envs: [],
          trend: [],
          topPages: [],
          outcomes: [],
          errorTypes: [],
          apis: { errors: [], slow: [], calls: [] },
          frontend: {
            calls: 0,
            errors: 0,
            slow: 0,
            avgMs: null,
            pages: { samples: 0, ttfb: null, fp: null, fcp: null, lcp: null, domReady: null, load: null },
            previousPages: null,
            trend: [],
            byApp: [],
            byPage: [],
            resources: { errors: [], slow: [], calls: [], size: [] }
          },
          uvDetailLimited: false,
          topIssues: [],
          activeAlerts: [],
          activeAlertCount: 0,
          health: runtime.health()
        };
      }
      return limitQuery(async () => {
        const result = await collect(query, true);
        const extra = await services.performance.summary(query, result).catch(err => {
          runtime.warn(err, '读取排障摘要失败');
          return { topIssues: [], activeAlerts: [], activeAlertCount: 0 };
        });
        return Object.assign(result, extra, { health: runtime.health() });
      });
    }
  };
});
