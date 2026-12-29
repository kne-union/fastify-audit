const fp = require('fastify-plugin');
const { decodeCursor, encodeCursor } = require('../core/store');
const { segmented, fixed } = require('../schema/tables');
const { parseRange, parseLimit } = require('../utils/query');
const { MINUTE, DAY, gunzip, int, text, timeOfId, httpError } = require('../utils/common');

const COMMON = 'app env actorId sessionId traceId bizId tenantId';
const KINDS = {
  event: { fields: `type name level errorType route visitorId ${COMMON}`.split(' '), keyword: ['name', 'message', 'route', 'pageUrl'] },
  api_call: { fields: `route method outcome statusCode slow direction ${COMMON}`.split(' '), keyword: ['route', 'path', 'ip'] },
  action: { fields: `action targetType targetId result ${COMMON}`.split(' '), keyword: ['action', 'targetType', 'targetId'], span: 7 * DAY }
};
const SESSION_FILTERS = ['app', 'env', 'actorId', 'visitorId', 'sessionId', 'bizId', 'tenantId', 'ip'];
const STORED = ['saved', 'truncated'];

const required = (value, name) => {
  const result = text(value, 128);
  if (!result) throw httpError(400, `${name} 不能为空`);
  return result;
};

const csvCell = value => {
  if (value === null || value === undefined) return '';
  let cell = typeof value === 'object' ? JSON.stringify(value) : String(value);
  // 防止表格软件把内容当作公式执行
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
};

const byTimeDesc = (a, b) => b.occurredAt - a.occurredAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

module.exports = fp(async (fastify, options) => {
  const { runtime, services, limitQuery } = fastify[options.name];
  const store = runtime.store;

  const specOf = kind => {
    if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) throw httpError(400, '不支持的记录类型');
    return KINDS[kind];
  };

  const pickFilters = (query, fields) => {
    const eq = {};
    fields.forEach(field => {
      const value = text(query[field], 256);
      if (value !== null) eq[field] = value;
    });
    return eq;
  };

  const scope = app => (options.center ? required(app, 'app') : null);

  const buildFilters = (kind, query) => {
    scope(query.app);
    const spec = specOf(kind);
    const filters = Object.assign(parseRange(query, { span: spec.span }), { eq: pickFilters(query, spec.fields), keyword: text(query.keyword, 100), keywordFields: spec.keyword, extra: [] });
    if (kind === 'api_call') {
      if (filters.eq.method) filters.eq.method = filters.eq.method.toUpperCase();
      if (filters.eq.slow) filters.eq.slow = filters.eq.slow === 'true' || filters.eq.slow === '1';
      if (filters.eq.statusCode && int(filters.eq.statusCode) === null) throw httpError(400, 'statusCode 不正确');
      // failed 为全部非成功结果
      if (filters.eq.outcome === 'failed') {
        delete filters.eq.outcome;
        filters.extra.push(['"outcome" <> ?', 'success']);
      }
      const min = int(query.minDuration);
      if (min !== null) filters.extra.push(['"duration_ms" >= ?', min]);
    }
    return filters;
  };

  // 遗忘状态在查询时根据分段目录推导
  const present = (kind, row) => {
    if (!row) return row;
    const { _segment, ...rest } = row;
    if (kind === 'session') {
      delete rest.lastActiveAt;
      delete rest.conflicted;
      rest.identities = rest.identities || [];
      return rest;
    }
    if (kind !== 'api_call') return rest;
    rest.forgottenAt = null;
    if (STORED.includes(rest.bodyState)) {
      const category = rest.outcome !== 'success' || rest.slow ? 'e' : 'n';
      const segment = store.getSegments().find(s => s.kind === 'api_body' && s.category === category && s.startAt <= rest.occurredAt && s.endAt > rest.occurredAt);
      const expiresAt = rest.bodyExpiresAt || rest.occurredAt;
      if ((segment && segment.droppedAt) || (expiresAt <= Date.now() && !segment)) {
        rest.bodyState = 'forgotten';
        rest.bodyReason = (segment && segment.dropReason) || 'expired';
        rest.forgottenAt = (segment && segment.droppedAt) || expiresAt;
      }
    }
    return rest;
  };

  const page = (rows, limit, field = 'occurredAt') => {
    const pageData = rows.slice(0, limit);
    const last = pageData[pageData.length - 1];
    return { pageData, nextCursor: rows.length > limit ? encodeCursor(last[field], last.id) : null };
  };

  const list = (kind, query = {}) =>
    limitQuery(async () => {
      const limit = parseLimit(query.limit);
      const filters = Object.assign(buildFilters(kind, query), { cursor: decodeCursor(query.cursor) });
      const rows = await store.list(kind, filters, limit + 1);
      return page(
        rows.map(row => present(kind, row)),
        limit
      );
    });

  const load = async (kind, id) => {
    specOf(kind);
    id = required(id, 'id');
    const time = timeOfId(id);
    const row = time && (await store.findById(kind, id, time));
    if (!row) throw httpError(404, '记录不存在或已过期');
    return present(kind, row);
  };
  const detail = (kind, id) => limitQuery(() => load(kind, id));

  const body = (id, request) =>
    limitQuery(async () => {
      const row = await load('api_call', id);
      const result = { id: row.id, state: row.bodyState, reason: row.bodyReason, forgottenAt: row.forgottenAt, request: null, response: null };
      if (!STORED.includes(row.bodyState)) return result;
      const stored = await store.findById('api_body', row.id, row.occurredAt);
      if (!stored) return Object.assign(result, { state: 'forgotten', reason: 'removed' });
      await runtime.recordView(request, 'audit.viewBody', 'api_call', row.id);
      let data;
      try {
        data = stored.objectId ? await runtime.storage.get(stored.objectId) : Buffer.from(stored.data, 'base64');
      } catch (err) {
        runtime.warn(err, '读取 body 对象失败');
        throw httpError(503, 'body 所在的对象存储暂不可用');
      }
      if (!data) return Object.assign(result, { state: 'forgotten', reason: 'expired', forgottenAt: row.bodyExpiresAt });
      const content = JSON.parse((await gunzip(data)).toString());
      return Object.assign(result, { request: content.request, response: content.response });
    });

  const trace = (traceId, app) =>
    limitQuery(async () => {
      traceId = required(traceId, 'traceId');
      const eq = Object.assign({ traceId }, options.center ? { app: scope(app) } : null);
      const filters = { eq };
      const [call] = await store.list('api_call', Object.assign({}, filters, { eq: Object.assign({ direction: 'inbound' }, eq) }), 1);
      const anchor = call || (await store.list('action', filters, 1))[0] || (await store.list('api_call', filters, 1))[0];
      // 前后端记录只在同一会话、相近时间内关联
      const near = anchor ? { from: anchor.occurredAt - 10 * MINUTE, to: anchor.occurredAt + 10 * MINUTE } : {};
      const scoped = Object.assign({ eq }, near);
      const calls = await store.list('api_call', scoped, 100);
      const actions = await store.list('action', scoped, 100);
      let events = await store.list('event', scoped, 100);
      if (anchor) events = events.filter(e => (anchor.sessionId ? e.sessionId === anchor.sessionId : !e.visitorId));
      return { traceId, apiCalls: calls.map(row => present('api_call', row)), events, actions };
    });

  const sessionList = (query = {}) =>
    limitQuery(async () => {
      scope(query.app);
      const limit = parseLimit(query.limit);
      const { from, to } = parseRange(query);
      // 会话与所选时间窗有交集即命中
      const filters = { eq: pickFilters(query, SESSION_FILTERS), timeField: 'lastSeenAt', from, cursor: decodeCursor(query.cursor), extra: [['"started_at" < ?', to]] };
      const rows = await store.list('session', filters, limit + 1);
      return page(
        rows.map(row => present('session', row)),
        limit,
        'lastSeenAt'
      );
    });

  const loadSession = async sessionId => {
    const row = await store.findById('session', required(sessionId, 'sessionId'));
    if (!row) throw httpError(404, '会话不存在或已过期');
    return row;
  };
  const sessionDetail = sessionId => limitQuery(async () => present('session', await loadSession(sessionId)));

  const timeline = ({ sessionId, cursor, limit, kind } = {}) =>
    limitQuery(async () => {
      const size = parseLimit(limit);
      const kinds = kind ? [kind] : Object.keys(KINDS);
      kinds.forEach(specOf);
      const decoded = decodeCursor(cursor);
      sessionId = required(sessionId, 'sessionId');
      const session = await store.findById('session', sessionId);
      // 匿名接口调用不会生成会话记录，此时不限定时间窗
      const filters = { eq: { sessionId }, cursor: decoded, from: session ? session.startedAt - DAY : null, to: null };
      let rows = [];
      for (const k of kinds) rows = rows.concat((await store.list(k, filters, size + 1)).map(row => Object.assign({ kind: k }, present(k, row))));
      return page(rows.sort(byTimeDesc), size);
    });

  const exportCsv = ({ kind, ...query } = {}, request) =>
    limitQuery(async () => {
      const filters = buildFilters(kind, query);
      const max = options.exportLimit;
      const rows = (await store.list(kind, filters, max + 1)).map(row => present(kind, row));
      const truncated = rows.length > max;
      const data = rows.slice(0, max);
      await runtime.recordAction({ request, action: 'audit.export', targetType: kind, payload: { from: filters.from, to: filters.to, filters: filters.eq, keyword: filters.keyword, rows: data.length } });
      const columns = Object.keys((segmented[kind] || fixed[kind]).columns);
      const line = row => columns.map(c => csvCell(/At$/.test(c) && row[c] ? new Date(row[c]).toISOString() : row[c])).join(',');
      return {
        filename: `audit-${kind}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.csv`,
        content: [columns.join(','), ...data.map(line)].join('\r\n'),
        rows: data.length,
        truncated
      };
    });

  services.query = { list, detail, body, trace, sessionList, sessionDetail, timeline, exportCsv };
});
