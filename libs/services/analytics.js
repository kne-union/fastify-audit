const fp = require('fastify-plugin');
const { tbl } = require('../core/store');
const { parseRange } = require('../utils/query');
const { MINUTE, HOUR, DAY, text } = require('../utils/common');

const METRICS = { pv: 'pv', api: 'apiCalls', api_error: 'apiErrors', error: 'errors', api_route_slow: 'apiSlow', api_route_ms: 'apiMs' };
const ROUTE_METRICS = { api_route: 'calls', api_route_error: 'errors', api_route_slow: 'slow', api_route_ms: 'ms' };
const RANK_LIMIT = 10;
const BREAKDOWN_LIMIT = 8;
// 键为返回字段，值为会话表表达式
const BREAKDOWN = {
  deviceType: '"device_type"',
  browser: '"browser"',
  os: '"os"',
  region: `COALESCE(NULLIF("province", ''), "country")`,
  source: '"utm_source"'
};

const average = (ms, calls) => (calls > 0 ? Math.round(ms / calls) : null);
const rank = (list, key) =>
  list
    .filter(item => item[key] > 0)
    .sort((a, b) => b[key] - a[key] || b.calls - a.calls || (a.route < b.route ? -1 : 1))
    .slice(0, RANK_LIMIT);

module.exports = fp(async (fastify, options) => {
  const { runtime, services, limitQuery } = fastify[options.name];
  const store = runtime.store;
  const offset = Math.round(options.timezoneOffset * HOUR);

  const collect = async (query, withApi) => {
    const { from, to } = parseRange(query, { max: Math.max(90 * DAY, runtime.limits.retentionDays.rollup * DAY) });
    const app = text(query.app, 128);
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
    const metrics = withApi ? Object.keys(METRICS) : ['pv'];
    const metricSql = metrics.map(m => `'${m}'`).join(',');
    const rollup = tbl(store.tables.rollup);
    const session = tbl(store.tables.session);
    const range = `"bucket" >= ? AND "bucket" < ?${scopeSql}`;
    const sessionRange = `"started_at" >= ? AND "started_at" < ? AND "visitor_id" IS NOT NULL${scopeSql}`;

    const empty = () => Object.assign({ pv: 0, uv: 0, sessions: 0 }, ...metrics.map(m => ({ [METRICS[m]]: 0 })));
    const finish = item => {
      if (!withApi) return item;
      const { apiMs, ...rest } = item;
      return Object.assign(rest, { apiAvgMs: average(apiMs, rest.apiCalls) });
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
      } else {
        result.breakdown = {};
        for (const key of Object.keys(BREAKDOWN)) {
          result.breakdown[key] = await q(`SELECT ${BREAKDOWN[key]} AS "name", COUNT(*) AS "total" FROM ${session} WHERE ${sessionRange} GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT ${BREAKDOWN_LIMIT}`, [start, to]);
        }
      }
      return result;
    }, true);

    data.counts.forEach(row => {
      const key = METRICS[row.metric];
      totals[key] += Number(row.total);
      const point = points.get(align(Number(row.bucket)));
      if (point) point[key] += Number(row.total);
    });
    data.series.forEach(row => {
      const point = points.get(Number(row.t));
      if (point) Object.assign(point, { uv: Number(row.uv), sessions: Number(row.sessions) });
    });
    Object.assign(totals, { uv: Number(data.all.uv), sessions: Number(data.all.sessions) });

    let previous = null;
    if (comparable) {
      previous = empty();
      data.beforeCounts.forEach(row => (previous[METRICS[row.metric]] = Number(row.total)));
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
    if (!withApi) return Object.assign(result, { breakdown: Object.fromEntries(Object.entries(data.breakdown).map(([key, list]) => [key, toNamed(list)])) });

    const dimsOf = metric => toNamed(data.dims.filter(row => row.metric === metric).map(row => ({ name: row.dim, total: row.total })));
    const routes = data.routes.map(row => {
      const calls = Number(row.calls);
      return { route: row.dim, calls, errors: Number(row.errors), slow: Number(row.slow), avgMs: average(Number(row.ms), calls) };
    });
    return Object.assign(result, {
      outcomes: dimsOf('api_outcome'),
      errorTypes: dimsOf('error_type'),
      apis: { errors: rank(routes, 'errors'), slow: rank(routes, 'slow'), calls: rank(routes, 'calls') }
    });
  };

  services.analytics = {
    traffic: (query = {}) => limitQuery(() => collect(query, false)),
    overview: async (query = {}) => {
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
          errors: 0,
          previous: null,
          envs: [],
          trend: [],
          topPages: [],
          outcomes: [],
          errorTypes: [],
          apis: { errors: [], slow: [], calls: [] },
          uvDetailLimited: false,
          health: runtime.health()
        };
      }
      return limitQuery(async () => Object.assign(await collect(query, true), { health: runtime.health() }));
    }
  };
});
