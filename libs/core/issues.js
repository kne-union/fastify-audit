const { tbl, shortHash } = require('./store');
const { parseStack, describeError } = require('../utils/stack');
const { MINUTE, DAY, text, Lru } = require('../utils/common');

const STACKED = ['js', 'promise', 'react'];
const versionOf = v => /^v?(\d+)\.(\d+)\.(\d+)/.exec(v || '');

// 能比较版本号时只认更新的版本，否则视为不同版本即更新
const isNewer = (next, prev) => {
  if (!next || !prev) return true;
  if (next === prev) return false;
  const [a, b] = [versionOf(next), versionOf(prev)];
  if (!a || !b) return true;
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return true;
};

const stackOf = payload => {
  const frames = parseStack(payload.stack);
  if (!frames.length && payload.source && payload.lineno) frames.push({ fn: null, file: payload.source, line: payload.lineno, col: payload.colno || 1, inApp: true, mapped: false });
  return frames;
};

const createIssues = ({ options, store, sourcemaps, stats, warn }) => {
  const perMinute = options.issueDetailPerMinute ?? 20;
  const perDay = options.issuesPerDay ?? 2000;
  const table = tbl(store.tables.issue);
  const aliases = new Lru(10000);
  let slot = 0;
  let kept = new Map();
  let day = 0;
  let created = new Map();
  let seen = new Lru(20000);

  const analyze = async (event, track) => {
    const raw = stackOf(event.payload || {});
    const base = describeError(event, raw);
    if (!raw.length || !STACKED.includes(event.errorType) || !event.visitorId) return { raw: base, info: base, frames: raw, mappedStack: null };
    const { frames, mappedStack } = await sourcemaps.symbolicate(event, raw, { track });
    return { raw: base, info: mappedStack ? describeError(event, frames) : base, frames, mappedStack };
  };

  const idOf = (event, fingerprint) => shortHash(`${event.app}|${event.env}|${fingerprint}`);

  // 还原前后保持同一个 Issue
  const resolveId = async (event, { raw, info }) => {
    const rawId = idOf(event, raw.fingerprint);
    let alias = aliases.get(rawId);
    if (!alias || Date.now() - alias.at > 5 * MINUTE) {
      let id = rawId;
      if (info.fingerprint !== raw.fingerprint) {
        const mappedId = idOf(event, info.fingerprint);
        id = mappedId !== rawId && !(await store.findById('issue', mappedId)) && (await store.findById('issue', rawId)) ? rawId : mappedId;
      } else if (STACKED.includes(event.errorType) && event.visitorId && sourcemaps.status().enabled && !(await store.findById('issue', rawId))) {
        const [row] = await store.select(`SELECT "id" FROM ${table} WHERE "raw_fingerprint" = ? AND "app" = ? AND "env" = ? LIMIT 1`, [raw.fingerprint, event.app, event.env]);
        if (row) id = row.id;
      }
      alias = aliases.set(rawId, { id, at: Date.now() });
    }
    return alias.id;
  };

  // 限制每天新增的 Issue 数，防止随机报错撑爆聚合表
  const admit = (app, id) => {
    const today = Math.floor(Date.now() / DAY);
    if (today !== day) {
      day = today;
      created = new Map();
      seen = new Lru(20000);
    }
    if (seen.has(id)) return true;
    const n = created.get(app) || 0;
    if (n >= perDay) return false;
    created.set(app, n + 1);
    seen.set(id, 1);
    return true;
  };

  const merge = async ({ id, first, last, info, raw, count }) => {
    await store.insert('issue', store.tables.issue, [
      {
        id,
        app: first.app,
        env: first.env,
        fingerprint: info.fingerprint,
        rawFingerprint: raw.fingerprint,
        title: text(info.title, 300),
        name: first.name,
        message: first.message,
        errorType: first.errorType || 'server',
        culprit: text(info.culprit, 300),
        status: 'open',
        regression: false,
        count: 0,
        firstSeenAt: first.occurredAt,
        lastSeenAt: last.occurredAt,
        firstRelease: first.release,
        lastRelease: last.release
      }
    ]);
    await store.execute(`UPDATE ${table} SET "count" = "count" + ?, "first_seen_at" = CASE WHEN "first_seen_at" > ? THEN ? ELSE "first_seen_at" END WHERE "id" = ?`, [count, first.occurredAt, first.occurredAt, id]);
    await store.update('issue', store.tables.issue, Object.assign({ lastSeenAt: last.occurredAt }, last.release ? { lastRelease: last.release } : null), '"id" = ? AND "last_seen_at" <= ?', [id, last.occurredAt]);
    const [closed] = await store.rawList('issue', `WHERE "id" = ? AND "status" = 'resolved'`, [id]);
    if (closed && last.occurredAt > closed.resolvedAt && isNewer(last.release, closed.resolvedRelease)) {
      await store.update('issue', store.tables.issue, { status: 'open', regression: true, regressedAt: Date.now() }, `"id" = ? AND "status" = 'resolved'`, [id]);
    }
  };

  const customOf = (event, frames) => {
    if (typeof options.fingerprint !== 'function') return null;
    try {
      const custom = options.fingerprint(event, frames);
      return custom ? text([].concat(custom).join('|'), 200) : null;
    } catch (e) {
      return null;
    }
  };

  /** 为错误事件归入 Issue，返回需要入库的明细 */
  const process = async events => {
    const groups = new Map();
    const result = [];
    const memo = new Map();
    const now = Math.floor(Date.now() / MINUTE);
    if (now !== slot) {
      slot = now;
      kept = new Map();
    }
    for (const event of events) {
      if (event.type !== 'error') {
        result.push(event);
        continue;
      }
      if (!event._issue) {
        const p = event.payload || (event.payload = { errorType: event.errorType, message: event.message });
        const key = [event.app, event.env, event.release, event.errorType, event.name, event.message, event.route, !!event.visitorId, p.stack, p.source, p.fingerprint, p.method].join('\u0001');
        let found = memo.get(key) && !options.fingerprint ? memo.get(key) : null;
        if (!found) {
          found = await analyze(event, true);
          const custom = customOf(event, found.frames);
          if (custom) {
            found.custom = custom;
            found.info = found.raw = describeError(Object.assign({}, event, { payload: Object.assign({}, p, { fingerprint: custom }) }), found.frames);
            found.id = idOf(event, custom.fingerprint);
          } else found.id = await resolveId(event, found);
          memo.set(key, found);
        }
        if (found.custom) p.fingerprint = found.custom;
        if (found.frames.length) p.frames = found.frames;
        if (found.mappedStack) p.mappedStack = found.mappedStack;
        const { id } = found;
        event._issue = admit(event.app, id) ? { id, raw: found.raw, info: found.info } : { id: null };
      }
      const { id, raw, info } = event._issue;
      if (!id) continue;
      event.issueId = id;
      let group = groups.get(id);
      if (!group) groups.set(id, (group = { id, first: event, last: event, raw, info, count: 0, events: [] }));
      if (event.occurredAt < group.first.occurredAt) group.first = event;
      if (event.occurredAt >= group.last.occurredAt) group.last = event;
      group.count++;
      group.events.push(event);
    }
    for (const group of [...groups.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      await merge(group);
      for (const event of group.events) {
        stats.count('issue', { app: event.app, env: event.env, dim: group.id, time: event.occurredAt });
        const n = kept.get(group.id) || 0;
        kept.set(group.id, n + 1);
        if (!perMinute || n < perMinute) result.push(event);
      }
    }
    return result;
  };

  // 上传 Source Map 后补还原最近的事件
  const backfill = async ({ app, release }) => {
    const filters = { from: Date.now() - 3 * DAY, eq: { app, release, type: 'error', errorType: STACKED } };
    const events = (await store.list('event', filters, 200)).filter(e => e.payload && !e.payload.mappedStack && e.visitorId);
    const segments = store.findSegments('event', filters.from);
    const touched = new Set();
    for (const event of events) {
      const { info, frames, mappedStack } = await analyze(event, false);
      if (!mappedStack) continue;
      const segment = segments.find(s => s.startAt <= event.occurredAt && s.endAt > event.occurredAt);
      if (!segment) continue;
      await store.update('event', segment.id, { payload: Object.assign(event.payload, { frames, mappedStack }) }, '"id" = ?', [event.id]);
      if (event.issueId && !touched.has(event.issueId)) {
        touched.add(event.issueId);
        await store.update('issue', store.tables.issue, { culprit: text(info.culprit, 300) }, '"id" = ?', [event.issueId]);
      }
    }
  };
  const pending = new Map();
  let timer = null;
  let running = Promise.resolve();
  const runBackfill = () => {
    timer = null;
    const list = [...pending.values()];
    pending.clear();
    running = running.then(async () => {
      for (const item of list) await backfill(item).catch(err => warn(err, '回填 Source Map 失败'));
    });
    return running;
  };
  sourcemaps.onUpload(({ app, release }) => {
    pending.set(`${app}|${release}`, { app, release });
    if (!timer) {
      timer = setTimeout(runBackfill, options.sourcemapBackfillDelay ?? 30000);
      timer.unref();
    }
  });

  return { process, stop: () => clearTimeout(timer) };
};

module.exports = { createIssues };
