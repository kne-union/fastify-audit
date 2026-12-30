const fp = require('fastify-plugin');
const crypto = require('node:crypto');
const { col, tbl, decodeCursor, encodeCursor } = require('../core/store');
const { TYPES, specOf } = require('../core/alerts');
const { parseRange, parseLimit } = require('../utils/query');
const { tokenize } = require('../utils/log');
const STATS = require('../utils/stats');
const { MINUTE, HOUR, DAY, createId, text, int, num, clamp, httpError } = require('../utils/common');
const { isCatchAllDim } = require('../utils/resource');

const STATUSES = ['open', 'resolved', 'ignored'];
const ISSUE_SORT = { lastSeen: 'lastSeenAt', firstSeen: 'firstSeenAt', count: 'count' };
const API_SORT = ['calls', 'errors', 'errorRate', 'slow', 'p50', 'p95', 'p99'];
const SUMS = STATS.FIELDS.map(f => `COALESCE(SUM(${col(f)}), 0) AS "${f}"`).join(', ');
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const CATEGORIES = ['body', 'log', 'light', 'perf', 'rollup', 'sourcemap'];
const BREAKDOWN = { release: '"release"', browser: '"browser"', os: '"os"', deviceType: '"device_type"', region: `COALESCE(NULLIF("province", ''), "country")`, route: '"route"' };

const body = input => (input && typeof input === 'object' && !Array.isArray(input) ? input : {});
const required = (value, name) => {
  const result = text(value, 128);
  if (!result) throw httpError(400, `${name} 不能为空`);
  return result;
};
const isTrue = value => value === true || value === 'true' || value === '1';
const marks = list => list.map(() => '?').join(',');
const omit = (row, ...keys) => {
  const out = Object.assign({}, row);
  keys.forEach(k => delete out[k]);
  return out;
};
const page = (rows, limit, field) => {
  const pageData = rows.slice(0, limit);
  const last = pageData[pageData.length - 1];
  return { pageData, nextCursor: rows.length > limit ? encodeCursor(last[field], last.id) : null };
};

module.exports = fp(async (fastify, options) => {
  const { runtime, services, limitQuery } = fastify[options.name];
  const store = runtime.store;
  const offset = Math.round(options.timezoneOffset * HOUR);
  const keepIssues = () => Math.max(90 * DAY, runtime.limits.retentionCeiling.issue * DAY);

  const ready = () => {
    if (runtime.state.status !== 'ready') throw httpError(503, '审计存储暂不可用');
  };
  const scope = app => (options.center ? required(app, 'app') : text(app, 128));
  const owner = app => {
    if (options.center) return required(app, 'app');
    const name = text(app, 128) || options.app;
    if (name !== options.app && !(options.allowedApps || []).includes(name)) throw httpError(400, '未知的应用');
    return name;
  };
  const ownerApp = async app => {
    const name = owner(app);
    if (options.center && name !== options.app && !(await store.findById('application', name))) throw httpError(404, '应用不存在');
    return name;
  };
  const audit = (request, action, targetType, targetId, payload, actor) => runtime.recordAction(Object.assign({ request, action, targetType, targetId, payload }, actor));
  const q = (sql, args) => store.guarded(opts => store.select(sql, args, opts), true);
  const load = async (kind, id, label) => {
    const row = await store.findById(kind, required(id, 'id'));
    if (!row) throw httpError(404, `${label}不存在`);
    return row;
  };

  // 选择分钟、小时或天粒度
  const grid = ({ from, to }) => {
    const minuteOk = from >= Date.now() - runtime.config.retentionDays.minute * DAY;
    const span = to - from;
    const granularity = span <= 3 * HOUR && minuteOk ? 'minute' : span <= 2 * DAY ? 'hour' : 'day';
    const step = { minute: MINUTE, hour: HOUR, day: DAY }[granularity];
    const base = granularity === 'minute' ? MINUTE : HOUR;
    const shift = granularity === 'day' ? offset : 0;
    const start = Math.floor(from / base) * base;
    const align = t => Math.floor((t + shift) / step) * step - shift;
    const points = make => {
      const map = new Map();
      for (let t = align(start); t < to; t += step) map.set(t, make(t));
      return map;
    };
    return {
      granularity,
      step,
      shift,
      start,
      to,
      align,
      points,
      minute: granularity === 'minute',
      expr: column => `(CAST((${column} + ${shift}) / ${step} AS BIGINT) * ${step} - ${shift})`,
      table: tbl(granularity === 'minute' ? store.tables.rollup_minute : store.tables.rollup)
    };
  };
  const scopeSql = (app, env) => ({ sql: `${app ? ' AND "app" = ?' : ''}${env ? ' AND "env" = ?' : ''}`, args: [app, env].filter(Boolean) });

  // ---------- Issue ----------
  const presentIssue = row => Object.assign(omit(row, 'rawFingerprint'), { regression: !!row.regression });

  const list = (query = {}) =>
    limitQuery(async () => {
      const app = scope(query.app);
      const range = parseRange(query, { max: keepIssues() });
      const limit = parseLimit(query.limit);
      const field = ISSUE_SORT[query.sort] || 'lastSeenAt';
      const eq = { app, env: text(query.env), status: text(query.status), errorType: text(query.errorType), lastRelease: text(query.release, 64) };
      if (isTrue(query.regression)) eq.regression = true;
      const extra = [['"first_seen_at" < ? AND "last_seen_at" >= ?', range.to, range.from]];
      const rows = await store.list('issue', { eq, timeField: field, keyword: text(query.keyword, 100), keywordFields: ['title', 'culprit'], cursor: decodeCursor(query.cursor), extra }, limit + 1);
      const result = page(rows, limit, field);
      const counts = {};
      if (result.pageData.length) {
        const g = grid(range);
        const ids = result.pageData.map(r => r.id);
        (await q(`SELECT "dim", SUM("value") AS "v" FROM ${g.table} WHERE "metric" = 'issue' AND "dim" IN (${marks(ids)}) AND "bucket" >= ? AND "bucket" < ? GROUP BY "dim"`, [...ids, g.start, g.to])).forEach(
          r => (counts[r.dim] = Number(r.v))
        );
      }
      result.pageData = result.pageData.map(row => Object.assign(presentIssue(row), { recent: counts[row.id] || 0 }));
      return result;
    });

  const latestOf = async issue =>
    (await store.list('event', { eq: { issueId: issue.id }, from: issue.lastSeenAt - HOUR, to: issue.lastSeenAt + 1 }, 1))[0] ||
    (await store.list('event', { eq: { issueId: issue.id }, from: issue.firstSeenAt, to: issue.lastSeenAt + 1 }, 1))[0] ||
    null;

  const detail = (query = {}) =>
    limitQuery(async () => {
      const issue = await load('issue', query.id, 'Issue');
      const range = parseRange(query, { span: 7 * DAY, max: keepIssues() });
      const g = grid(range);
      const points = g.points(time => ({ time, count: 0 }));
      (await q(`SELECT "bucket", SUM("value") AS "v" FROM ${g.table} WHERE "metric" = 'issue' AND "dim" = ? AND "bucket" >= ? AND "bucket" < ? GROUP BY "bucket"`, [issue.id, g.start, g.to])).forEach(r => {
        const point = points.get(g.align(Number(r.bucket)));
        if (point) point.count += Number(r.v);
      });
      const filters = { eq: { issueId: issue.id }, from: g.start, to: range.to };
      const [totals] = await store.aggregate('event', filters, '"actor_id", "visitor_id", "session_id"', u => `SELECT COUNT(DISTINCT COALESCE("actor_id", "visitor_id")) AS "users", COUNT(DISTINCT "session_id") AS "sessions" FROM ${u}`);
      const groups = {};
      for (const [key, expr] of Object.entries(BREAKDOWN)) {
        const rows = await store.aggregate('event', filters, `${expr} AS "name"`, u => `SELECT "name", COUNT(*) AS "v" FROM ${u} WHERE "name" IS NOT NULL GROUP BY "name" ORDER BY COUNT(*) DESC LIMIT 8`);
        groups[key] = rows.map(r => ({ name: r.name, value: Number(r.v) }));
      }
      const { release: releases, ...breakdown } = groups;
      const detailLimited = Math.max(range.from, issue.firstSeenAt) < Date.now() - runtime.retentionOf('event', 'n') - HOUR;
      return Object.assign(presentIssue(issue), {
        users: detailLimited ? null : Number(totals ? totals.users : 0),
        sessions: detailLimited ? null : Number(totals ? totals.sessions : 0),
        detailLimited,
        granularity: g.granularity,
        trend: [...points.values()],
        releases,
        breakdown,
        latest: await latestOf(issue)
      });
    });

  const setStatus = async (input, request) => {
    ready();
    input = body(input);
    if (!STATUSES.includes(input.status)) throw httpError(400, 'status 不正确');
    const ids = (Array.isArray(input.ids) ? input.ids : [input.id]).map(id => text(id, 64)).filter(Boolean);
    if (!ids.length || ids.length > 100) throw httpError(400, '一次可更新 1 到 100 个 Issue');
    const rows = await store.rawList('issue', `WHERE "id" IN (${marks(ids)})`, ids);
    const now = Date.now();
    let updated = 0;
    for (const row of rows) {
      if (row.status === input.status) continue;
      const resolved = input.status === 'resolved';
      updated += await store.update('issue', store.tables.issue, { status: input.status, regression: false, resolvedAt: resolved ? now : null, resolvedRelease: resolved ? row.lastRelease : null }, '"id" = ?', [row.id]);
    }
    if (updated) await audit(request, 'audit.updateIssue', 'issue', rows[0].id, { ids: rows.map(r => r.id), status: input.status, app: rows[0].app });
    return { updated };
  };

  services.issue = { list, detail, setStatus };

  // ---------- Source Map ----------
  const maps = runtime.sourcemaps;
  const presentMap = row => omit(row, 'objectId');
  const digest = value => crypto.createHash('sha256').update(String(value)).digest();
  services.sourcemap = {
    list: (query = {}) =>
      limitQuery(async () => {
        const app = scope(query.app);
        const limit = parseLimit(query.limit);
        const rows = await store.list(
          'sourcemap',
          { eq: { app, release: text(query.release, 64) }, timeField: 'createdAt', keyword: text(query.keyword, 100), keywordFields: ['file', 'debugId'], cursor: decodeCursor(query.cursor) },
          limit + 1
        );
        const where = scopeSql(app);
        const releases = await q(`SELECT "release", COUNT(*) AS "v", MAX("last_used_at") AS "t" FROM ${tbl(store.tables.sourcemap)} WHERE 1 = 1${where.sql} GROUP BY "release" ORDER BY MAX("last_used_at") DESC LIMIT 50`, where.args);
        const result = page(rows, limit, 'createdAt');
        return Object.assign(result, { pageData: result.pageData.map(presentMap), releases: releases.map(r => ({ name: r.release, value: Number(r.v), lastUsedAt: Number(r.t) })) }, maps.status());
      }),
    missing: (query = {}) =>
      limitQuery(async () => {
        const rows = await store.list('script', { eq: { app: scope(query.app) }, timeField: 'lastSeenAt' }, 100);
        return { pageData: rows.map(({ file, release, count, lastSeenAt }) => ({ file, release, count, lastSeenAt })) };
      }),
    upload: async (input, request, uploader) => {
      ready();
      input = body(input);
      const app = await ownerApp(uploader && uploader.app ? uploader.app : input.app);
      const row = await maps.upload(app, input);
      await audit(uploader ? null : request, 'audit.uploadSourcemap', 'sourcemap', row.id, { app, release: row.release, file: row.file, bytes: row.bytes }, uploader ? { actorType: 'system', actorId: 'sourcemap-uploader' } : null);
      return presentMap(row);
    },
    // 仅限上传的专用凭证
    authorize: async (header, registry) => {
      const match = /^Bearer\s+(\S+)$/i.exec(header || '');
      const key = match && match[1];
      const shared = options.sourcemap && options.sourcemap.uploadKey;
      if (key && shared && crypto.timingSafeEqual(digest(key), digest(shared))) return {};
      if (registry && key) return { app: (await registry.bySecret(key)).id };
      throw httpError(401, 'Source Map 上传密钥无效');
    },
    remove: async (input, request) => {
      ready();
      const row = await load('sourcemap', body(input).id, 'Source Map');
      await maps.drop([row]);
      await audit(request, 'audit.removeSourcemap', 'sourcemap', row.id, { app: row.app, release: row.release, file: row.file });
      return {};
    }
  };

  // ---------- 接口性能 ----------
  const api = (query = {}) =>
    limitQuery(async () => {
      const kept = runtime.config.retentionDays.rollup * DAY;
      const range = parseRange(query, { max: Math.max(90 * DAY, runtime.limits.retentionCeiling.rollup * DAY) });
      const g = grid(range);
      const app = scope(query.app);
      const env = text(query.env, 128);
      const where = scopeSql(app, env);
      const route = text(query.route, 200);
      const direction = query.direction === 'outbound' ? 'outbound' : 'inbound';
      const table = tbl(store.tables.api_stat);
      const filter = `"grain" = '${g.minute ? 'm' : 'h'}' AND "direction" = '${direction}' AND "bucket" >= ? AND "bucket" < ?${where.sql}${route ? ' AND "dim" = ?' : ''}`;
      const args = [...where.args, ...(route ? [route] : [])];
      const select = (head, from, to, group = '') => q(`SELECT ${head}${SUMS} FROM ${table} WHERE ${filter}${group}`, [from, to, ...args]);
      const finish = row => STATS.summarize(STATS.merge(STATS.blank(), row || {}));

      const before = { from: g.start - (range.to - g.start), to: g.start };
      const comparable = before.from >= Date.now() - (g.minute ? runtime.config.retentionDays.minute * DAY : kept);
      const series = await select(`${g.expr('"bucket"')} AS "t", `, g.start, range.to, ' GROUP BY 1');
      const routes = await select('"dim", ', g.start, range.to, ' GROUP BY "dim" ORDER BY SUM("calls") DESC LIMIT 2000');
      const junk = route ? [] : routes.filter(row => isCatchAllDim(row.dim));
      const junkSeries = junk.length
        ? await q(`SELECT ${g.expr('"bucket"')} AS "t", ${SUMS} FROM ${table} WHERE ${filter} AND "dim" IN (${junk.map(() => '?').join(',')}) GROUP BY 1`, [g.start, range.to, ...args, ...junk.map(row => row.dim)])
        : [];
      const subtract = (target, source) => {
        STATS.FIELDS.forEach(field => (target[field] = Math.max(0, (Number(target[field]) || 0) - (Number(source[field]) || 0))));
        return target;
      };
      const junkByTime = new Map(junkSeries.map(row => [Number(row.t), row]));
      series.forEach(row => {
        const found = junkByTime.get(Number(row.t));
        if (found) subtract(row, found);
      });
      const previousRow = comparable ? (await select('', before.from, before.to))[0] : null;
      if (previousRow && junk.length) {
        const [junkBefore] = await q(`SELECT ${SUMS} FROM ${table} WHERE "grain" = '${g.minute ? 'm' : 'h'}' AND "direction" = '${direction}' AND "bucket" >= ? AND "bucket" < ?${where.sql} AND "dim" IN (${junk.map(() => '?').join(',')})`, [
          before.from,
          before.to,
          ...where.args,
          ...junk.map(row => row.dim)
        ]);
        if (junkBefore) subtract(previousRow, junkBefore);
      }
      const previous = comparable ? Object.assign({}, before, finish(previousRow)) : null;
      const appOnly = scopeSql(app);
      const envs = await q(`SELECT DISTINCT "env" FROM ${table} WHERE "grain" = 'h' AND "bucket" >= ? AND "bucket" < ?${appOnly.sql} ORDER BY "env"`, [Math.floor(g.start / HOUR) * HOUR, range.to, ...appOnly.args]);

      const total = STATS.blank();
      const points = g.points(time => Object.assign({ time }, STATS.summarize(STATS.blank())));
      series.forEach(row => {
        STATS.merge(total, row);
        const t = Number(row.t);
        if (points.has(t)) points.set(t, Object.assign({ time: t }, finish(row)));
      });
      const sort = API_SORT.includes(query.sort) ? query.sort : 'calls';
      const ranked = routes
        .filter(row => route || !isCatchAllDim(row.dim))
        .map(row => Object.assign({ route: row.dim }, finish(row)))
        .sort((a, b) => (b[sort] || 0) - (a[sort] || 0) || b.calls - a.calls);
      return Object.assign({ from: range.from, to: range.to, granularity: g.granularity }, STATS.summarize(total), {
        previous,
        envs: envs.map(r => r.env).filter(Boolean),
        trend: [...points.values()],
        routes: ranked.slice(0, clamp(int(query.limit, 50) || 50, 1, 200)),
        totalRoutes: ranked.length
      });
    });

  // 概览中的排障摘要
  const summary = async ({ app, env }, { from, to }) => {
    const where = scopeSql(text(app, 128), text(env, 128));
    const start = Math.floor(from / HOUR) * HOUR;
    const top = await q(`SELECT "dim", SUM("value") AS "v" FROM ${tbl(store.tables.rollup)} WHERE "metric" = 'issue' AND "bucket" >= ? AND "bucket" < ?${where.sql} GROUP BY "dim" ORDER BY SUM("value") DESC LIMIT 8`, [
      start,
      to,
      ...where.args
    ]);
    const issues = top.length
      ? await store.rawList(
          'issue',
          `WHERE "id" IN (${marks(top)})`,
          top.map(r => r.dim)
        )
      : [];
    const byId = new Map(issues.map(i => [i.id, i]));
    const firing = `WHERE "status" = 'firing'${where.sql}`;
    const alerts = await store.rawList('alert', `${firing} ORDER BY "fired_at" DESC LIMIT 5`, where.args);
    const [count] = await store.select(`SELECT COUNT(*) AS "v" FROM ${tbl(store.tables.alert)} ${firing}`, where.args);
    return {
      topIssues: top
        .filter(r => byId.has(r.dim))
        .map(r => {
          const { id, title, errorType, status, regression, lastSeenAt } = byId.get(r.dim);
          return { id, title, errorType, count: Number(r.v), status, regression: !!regression, lastSeenAt };
        }),
      activeAlerts: alerts.map(({ id, ruleId, title, severity, firedAt, value, summary: message }) => ({ id, ruleId, title, severity, firedAt, value, summary: message })),
      activeAlertCount: Number(count.v)
    };
  };
  services.performance = { api, summary };

  // ---------- 告警 ----------
  const engine = runtime.alerts;
  if (!engine) return;
  const presentRule = row => Object.assign(omit(row, 'breaches'), { channels: row.channels || [], enabled: !!row.enabled, notifyRecovery: !!row.notifyRecovery, state: row.state || 'ok' });
  const presentAlert = row => Object.assign({}, row, { notifications: row.notifications || [] });

  const channelsOf = input => {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input) || input.length > 10) throw httpError(400, '通知通道格式不正确');
    const available = runtime.notifiers.available();
    const result = new Map();
    input.forEach(item => {
      const name = text(body(item).name, 64);
      const channel = name && available.get(name);
      if (!channel) throw httpError(400, `通知通道 ${name || ''} 不可用`);
      const to = [...new Set((Array.isArray(item.to) ? item.to : []).map(v => text(v, 128)).filter(Boolean))];
      if (to.length > 20) throw httpError(400, '每个通道最多 20 个接收人');
      if (channel.needsRecipients && !to.length) throw httpError(400, `请为通道 ${name} 填写接收人`);
      const bad = channel.kind === 'email' && to.find(v => !EMAIL.test(v));
      if (bad) throw httpError(400, `邮箱格式不正确: ${bad}`);
      result.set(name, { name, to });
    });
    return [...result.values()];
  };

  const bounded = (value, fallback, min, max, label) => {
    const n = num(value, fallback);
    if (n < min || n > max) throw httpError(400, `${label}需在 ${min} 到 ${max} 之间`);
    return Math.round(n);
  };

  const ruleFields = input => {
    const spec = specOf(input.type);
    if (!spec) throw httpError(400, '不支持的告警类型');
    const d = spec.defaults;
    const target = spec.target === 'none' ? null : text(String(text(input.target, 200) || '').trim(), 200);
    if (spec.targetRequired && !target) throw httpError(400, '请填写监控目标');
    if (spec.target === 'keyword' && !tokenize(target).length) throw httpError(400, '关键词中没有可检索的词');
    if (spec.target === 'category' && target && !CATEGORIES.includes(target)) throw httpError(400, '未知的存储类别');
    const operator = input.operator || d.operator;
    if (!spec.operators.includes(operator)) throw httpError(400, '该告警类型不支持此比较方式');
    const threshold = num(input.threshold, d.threshold);
    if (threshold < 0 || (spec.unit === 'count' && operator === 'lt' && threshold === 0) || (spec.unit === 'ratio' && threshold > 1) || (operator === 'gt' && threshold === 0)) throw httpError(400, '阈值不正确');
    return {
      name: required(String(text(input.name, 100) || '').trim(), '名称'),
      env: text(input.env, 64),
      type: spec.type,
      target,
      severity: ['info', 'warning', 'critical'].includes(input.severity) ? input.severity : 'warning',
      operator,
      threshold,
      windowMinutes: bounded(input.windowMinutes, d.windowMinutes, 1, 1440, '时间窗口'),
      minSamples: spec.usesSamples ? bounded(input.minSamples, d.minSamples, 0, 1e9, '最小样本量') : 0,
      forTimes: bounded(input.forTimes, d.forTimes, 1, 60, '持续次数'),
      silenceMinutes: bounded(input.silenceMinutes, d.silenceMinutes, 0, 10080, '静默时长'),
      notifyRecovery: isTrue(input.notifyRecovery),
      enabled: input.enabled === undefined ? true : isTrue(input.enabled),
      channels: channelsOf(input.channels)
    };
  };

  const RESET_ON = 'type target env operator threshold windowMinutes minSamples forTimes enabled'.split(' ');

  services.alert = {
    options: async () => ({ types: TYPES, channels: runtime.notifiers.list() }),
    rules: (query = {}) =>
      limitQuery(async () => {
        const eq = { app: text(query.app, 128), type: text(query.type, 32) };
        if (query.enabled !== undefined && query.enabled !== '') eq.enabled = isTrue(query.enabled);
        return { pageData: (await store.list('alert_rule', { eq, timeField: 'createdAt' }, 500)).map(presentRule) };
      }),
    saveRule: async (input, request) => {
      ready();
      input = body(input);
      const now = Date.now();
      let row;
      if (input.id) {
        const old = await load('alert_rule', input.id, '告警规则');
        const fields = ruleFields(Object.assign({}, old, input));
        row = Object.assign({}, old, fields, { updatedAt: Math.max(now, old.updatedAt + 1) });
        const reset = RESET_ON.some(k => old[k] !== row[k]);
        if (reset) Object.assign(row, { state: 'ok', breaches: 0 });
        await store.update('alert_rule', store.tables.alert_rule, omit(row, 'id'), '"id" = ?', [row.id]);
        if (reset) await engine.closeFor(row.id, now);
      } else {
        const [total] = await store.select(`SELECT COUNT(*) AS "v" FROM ${tbl(store.tables.alert_rule)}`);
        if (Number(total.v) >= 500) throw httpError(400, '告警规则最多 500 条');
        row = Object.assign(ruleFields(input), { id: createId(now), app: await ownerApp(input.app), state: 'ok', breaches: 0, lastValue: null, lastEvaluatedAt: null, createdAt: now, updatedAt: now });
        await store.insert('alert_rule', store.tables.alert_rule, [row]);
      }
      await audit(request, 'audit.saveAlertRule', 'alert_rule', row.id, { app: row.app, name: row.name, type: row.type, threshold: row.threshold, enabled: row.enabled });
      return presentRule(row);
    },
    removeRule: async (input, request) => {
      ready();
      const row = await load('alert_rule', body(input).id, '告警规则');
      await store.remove(`DELETE FROM ${tbl(store.tables.alert_rule)} WHERE "id" = ?`, [row.id]);
      await engine.closeFor(row.id);
      await audit(request, 'audit.removeAlertRule', 'alert_rule', row.id, { app: row.app, name: row.name });
      return {};
    },
    testRule: async (input, request) => {
      input = body(input);
      const channels = channelsOf(input.channels);
      if (!channels.length) throw httpError(400, '请选择通知通道');
      const app = text(input.app, 128) || options.app;
      await audit(request, 'audit.testAlert', 'alert_rule', app, { channels: channels.map(c => c.name) });
      const results = await engine.test(app, channels);
      return { results: results.map(({ channel, ok, error }) => ({ channel, ok, error })) };
    },
    list: (query = {}) =>
      limitQuery(async () => {
        const limit = parseLimit(query.limit);
        const eq = Object.fromEntries(['app', 'env', 'status', 'ruleId', 'severity'].map(k => [k, text(query[k], 128)]));
        if (options.center) eq.app = required(query.app, 'app');
        const ranged = query.from || query.to ? parseRange(query) : {};
        const rows = await store.list('alert', Object.assign({ eq, timeField: 'firedAt', cursor: decodeCursor(query.cursor) }, ranged), limit + 1);
        const result = page(rows, limit, 'firedAt');
        result.pageData = result.pageData.map(presentAlert);
        return result;
      }),
    detail: query =>
      limitQuery(async () => {
        const row = await load('alert', body(query).id, '告警');
        if (options.center && row.app !== required(query.app, 'app')) throw httpError(404, '告警不存在');
        return presentAlert(row);
      }),
    evaluate: now => engine.evaluateAll(now)
  };
});
