const { segmented, fixed } = require('./tables');

const s = { type: ['string', 'null'] };
const n = { type: ['number', 'null'] };
const b = { type: ['boolean', 'null'] };
const any = { type: ['object', 'null'], additionalProperties: true };
const arr = items => ({ type: 'array', items });
const obj = properties => ({ type: 'object', properties });
const TYPES = { s, n, f: n, b, j: {} };
const record = (def, extra, omit = []) =>
  obj(
    Object.assign(
      Object.fromEntries(
        Object.entries(def.columns)
          .filter(([k]) => !omit.includes(k))
          .map(([k, t]) => [k, TYPES[t]])
      ),
      extra
    )
  );
const page = item => obj({ pageData: arr(item), nextCursor: s });

const event = record(segmented.event);
const apiCall = record(segmented.api_call, { forgottenAt: n });
const action = record(fixed.action);
const session = record(fixed.session, { identities: arr(obj({ actorType: s, actorId: s })) }, ['lastActiveAt', 'conflicted']);
const health = obj({ status: s, mode: s, error: s, queued: n, queuedBytes: n, written: n, dropped: any, failed: n, breakerOpen: b, lastCleanupAt: n, paused: arr({ type: 'string' }) });
const numbers = keys => Object.fromEntries(keys.split(' ').map(k => [k, n]));
const stats = extra =>
  obj(Object.assign({ granularity: s, uvDetailLimited: b, trend: arr(obj(numbers(`time pv uv sessions ${extra}`))), topPages: arr(obj({ route: s, pv: n, uv: n })) }, numbers(`from to online pv uv sessions loginUsers ${extra}`)));
const named = arr(obj({ name: s, value: n }));
const apiRank = arr(obj(Object.assign({ route: s }, numbers('calls errors slow avgMs'))));
const resourceRank = arr(obj(Object.assign({ route: s }, numbers('calls errors slow avgMs avgBytes'))));
const previous = extra => ({ type: ['object', 'null'], properties: numbers(`from to pv uv sessions loginUsers ${extra}`) });
const API_NUMBERS = 'apiCalls apiErrors errors apiSlow apiAvgMs';
const part = { type: ['object', 'null'], properties: { headers: any, body: {} } };

module.exports = {
  ingest: obj({ accepted: n, rejected: n, resetSession: b }),
  clientConfig: any,
  any: { type: 'object', additionalProperties: true },
  traffic: obj(
    Object.assign({}, stats('').properties, {
      envs: arr(s),
      previous: previous(''),
      breakdown: obj({ deviceType: named, browser: named, os: named, region: named, source: named, language: named, systemLanguage: named }),
      breakdownParts: any
    })
  ),
  trafficDetail: obj({ dimension: s, name: s, sessions: n, value: n, parts: arr(obj({ key: s, items: named })) }),
  overview: obj(
    Object.assign({}, stats(API_NUMBERS).properties, {
      envs: arr(s),
      previous: previous(API_NUMBERS),
      outcomes: named,
      errorTypes: named,
      apis: obj({ errors: apiRank, slow: apiRank, calls: apiRank }),
      frontend: obj({
        calls: n,
        errors: n,
        slow: n,
        avgMs: n,
        pages: obj({ samples: n, ttfb: n, fp: n, fcp: n, lcp: n, domReady: n, load: n }),
        previousPages: { type: ['object', 'null'], properties: numbers('samples ttfb fp fcp lcp domReady load') },
        trend: arr(obj(numbers('time samples ttfb fp fcp lcp domReady load calls errors slow'))),
        byApp: arr(obj(Object.assign({ app: s }, numbers('samples ttfb fcp lcp load')))),
        byPage: arr(obj(Object.assign({ app: s, route: s }, numbers('samples ttfb fcp lcp load')))),
        resources: obj({ errors: resourceRank, slow: resourceRank, calls: resourceRank, size: resourceRank })
      }),
      topIssues: arr(obj({ id: s, title: s, errorType: s, count: n, status: s, regression: b, lastSeenAt: n })),
      activeAlerts: arr(obj({ id: s, ruleId: s, title: s, severity: s, firedAt: n, value: n, summary: s })),
      activeAlertCount: n,
      health
    })
  ),
  event,
  eventList: page(event),
  log: record(segmented.log, {}, ['tokens']),
  logList: page(record(segmented.log, {}, ['tokens'])),
  logContext: obj({ current: record(segmented.log, {}, ['tokens']), before: arr(record(segmented.log, {}, ['tokens'])), after: arr(record(segmented.log, {}, ['tokens'])) }),
  api_call: apiCall,
  api_callList: page(apiCall),
  action,
  actionList: page(action),
  body: obj({ id: s, state: s, reason: s, forgottenAt: n, request: part, response: part }),
  trace: obj({ traceId: s, apiCalls: arr(apiCall), events: arr(event), actions: arr(action) }),
  session,
  sessionList: page(session),
  timeline: page(any),
  export: obj({ filename: s, content: s, rows: n, truncated: b }),
  setting: obj({
    config: any,
    limits: any,
    capabilities: any,
    health,
    storage: obj({
      usage: arr(obj({ category: s, dbBytes: n, objectBytes: n, limitBytes: n })),
      segments: arr(obj({ kind: s, category: s, tableName: s, startAt: n, endAt: n, bytes: n })),
      objectBacklog: n
    })
  }),
  accepted: obj({ accepted: b })
};
