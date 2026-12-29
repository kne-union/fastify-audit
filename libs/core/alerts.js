const { col, tbl } = require('./store');
const { FIELDS, summarize, merge, blank } = require('../utils/stats');
const { tokenize } = require('../utils/log');
const { MINUTE, createId, text } = require('../utils/common');

const type = (type, unit, target, { threshold, window = 5, samples, times = 1, silence = 30, operators = ['gt'], required = false }) => ({
  type,
  unit,
  target,
  targetRequired: required,
  usesSamples: samples !== undefined,
  operators,
  defaults: { threshold, windowMinutes: window, minSamples: samples || 0, forTimes: times, silenceMinutes: silence, operator: 'gt' }
});

const TYPES = [
  type('error_rate', 'ratio', 'errorType', { threshold: 0.05, window: 10, samples: 50 }),
  type('error_count', 'count', 'errorType', { threshold: 50 }),
  type('new_issue', 'count', 'errorType', { threshold: 1 }),
  type('regression', 'count', 'errorType', { threshold: 1 }),
  type('api_error_rate', 'ratio', 'route', { threshold: 0.1, samples: 50 }),
  type('api_p95', 'ms', 'route', { threshold: 2000, samples: 20, times: 2 }),
  type('event_count', 'count', 'metric', { threshold: 1, window: 10, operators: ['gt', 'lt'], required: true }),
  type('event_spike', 'multiple', 'metric', { threshold: 3, window: 10, samples: 50, required: true }),
  type('log_keyword', 'count', 'keyword', { threshold: 10, required: true }),
  type('dropped', 'count', 'none', { threshold: 100 }),
  type('capacity', 'ratio', 'category', { threshold: 0.9, window: 1, silence: 360 })
];
const LABELS = {
  error_rate: '错误会话率',
  error_count: '错误数',
  new_issue: '新 Issue 数',
  regression: '回归 Issue 数',
  api_error_rate: '接口错误率',
  api_p95: '接口 P95 耗时',
  event_count: '事件量',
  event_spike: '事件量倍数',
  log_keyword: '日志命中数',
  dropped: '丢弃记录数',
  capacity: '存储占用'
};
const specOf = name => TYPES.find(t => t.type === name);

const format = (unit, value) => {
  if (value === null || value === undefined) return '-';
  if (unit === 'ratio') return `${Math.round(value * 10000) / 100}%`;
  if (unit === 'ms') return `${Math.round(value)}ms`;
  if (unit === 'multiple') return `${Math.round(value * 100) / 100} 倍`;
  return String(Math.round(value));
};

const createAlerts = ({ options, store, base, state, notifiers, acquireLease, warn }) => {
  const conf = options.alerting || {};

  const metricSum = async (rule, metric, dim, from, to) => {
    const args = [metric, rule.app, from, to];
    let where = '"metric" = ? AND "app" = ? AND "bucket" >= ? AND "bucket" < ?';
    if (rule.env) ((where += ' AND "env" = ?'), args.push(rule.env));
    if (dim) ((where += ' AND "dim" = ?'), args.push(dim));
    const [row] = await store.select(`SELECT COALESCE(SUM("value"), 0) AS "v" FROM ${tbl(store.tables.rollup_minute)} WHERE ${where}`, args);
    return Number(row.v);
  };
  const countOf = (rule, target, from, to) => (['pv', 'api', 'api_error', 'error'].includes(target) ? metricSum(rule, target, null, from, to) : metricSum(rule, 'event', target, from, to));
  const scopeEq = rule => Object.assign({ app: rule.app }, rule.env ? { env: rule.env } : null);

  const evaluate = async (rule, now) => {
    const to = Math.floor(now / MINUTE) * MINUTE + MINUTE;
    const span = rule.windowMinutes * MINUTE;
    const from = to - span;
    const target = rule.target;
    switch (rule.type) {
      case 'error_count':
        return { value: await metricSum(rule, target ? 'error_type' : 'error', target, from, to) };
      case 'dropped':
        return { value: await metricSum(rule, 'dropped', null, from, to) };
      case 'event_count':
        return { value: await countOf(rule, target, from, to) };
      case 'event_spike': {
        const value = await countOf(rule, target, from, to);
        const before = await countOf(rule, target, from - span, from);
        return { value: Math.round((value / Math.max(1, before)) * 100) / 100, samples: value };
      }
      case 'new_issue':
      case 'regression': {
        const field = rule.type === 'new_issue' ? '"first_seen_at"' : '"regressed_at"';
        const { where, params } = store.buildWhere('issue', { eq: Object.assign(scopeEq(rule), target ? { errorType: target } : null), extra: [[`${field} >= ? AND ${field} < ? AND "status" <> 'ignored'`, from, to]] });
        const [[row], [top]] = await Promise.all([
          store.select(`SELECT COUNT(*) AS "v" FROM ${tbl(store.tables.issue)} ${where}`, params),
          store.select(`SELECT "title" FROM ${tbl(store.tables.issue)} ${where} ORDER BY "count" DESC LIMIT 1`, params)
        ]);
        return { value: Number(row.v), note: top && top.title };
      }
      case 'error_rate': {
        const distinct = async eq => {
          const [row] = await store.aggregate('event', { from, to, eq: Object.assign(scopeEq(rule), eq), extra: [['"session_id" IS NOT NULL']] }, '"session_id"', u => `SELECT COUNT(DISTINCT "session_id") AS "v" FROM ${u}`);
          return Number(row ? row.v : 0);
        };
        const total = await distinct();
        const bad = total ? await distinct({ type: 'error', errorType: target }) : 0;
        return { value: total ? Math.round((bad / total) * 10000) / 10000 : 0, samples: total };
      }
      case 'api_error_rate':
      case 'api_p95': {
        const { where, params } = store.buildWhere('api_stat', { timeField: 'bucket', from, to, eq: Object.assign(scopeEq(rule), { grain: 'm', direction: 'inbound', dim: target }) });
        const [row] = await store.select(`SELECT ${FIELDS.map(f => `COALESCE(SUM(${col(f)}), 0) AS "${f}"`).join(', ')} FROM ${tbl(store.tables.api_stat)} ${where}`, params);
        const stats = summarize(merge(blank(), row));
        return { value: rule.type === 'api_p95' ? stats.p95 || 0 : stats.errorRate, samples: stats.calls };
      }
      case 'log_keyword': {
        const tokens = tokenize(target, { max: 20 });
        if (!tokens.length) return { value: 0 };
        const [row] = await store.aggregate('log', { from, to, eq: scopeEq(rule), extra: [store.matchTokens(tokens)] }, '1 AS "x"', u => `SELECT COUNT(*) AS "v" FROM ${u}`);
        return { value: Number(row ? row.v : 0) };
      }
      case 'capacity': {
        const ratios = state.usage.filter(u => !target || u.category === target).map(u => (u.dbBytes + u.objectBytes) / u.limitBytes);
        return { value: Math.round(Math.max(0, ...ratios) * 10000) / 10000 };
      }
    }
    return { value: 0 };
  };

  const noticeOf = (alert, kind, at) => {
    const spec = specOf(alert.type) || { unit: 'count' };
    return {
      id: alert.id,
      kind,
      at,
      ruleId: alert.ruleId,
      type: alert.type,
      app: alert.app,
      env: alert.env || '',
      severity: alert.severity,
      subject: `[${kind === 'recover' ? '已恢复' : kind === 'test' ? '测试' : '告警'}] ${alert.app} ${alert.title}`,
      title: alert.title,
      summary: alert.summary,
      value: format(spec.unit, alert.value),
      threshold: format(spec.unit, alert.threshold),
      time: new Date(at + (options.timezoneOffset || 0) * 3600000).toISOString().slice(0, 19).replace('T', ' '),
      link: conf.link ? String(conf.link).replace('{id}', alert.id).replace('{app}', encodeURIComponent(alert.app)) : ''
    };
  };

  const send = async (alert, channels, kind, at) => {
    if (!channels || !channels.length) return;
    const results = await notifiers.notify(channels, noticeOf(alert, kind, at));
    results.filter(r => !r.ok).forEach(r => warn(new Error(r.error), `告警通知 ${r.channel} 发送失败`));
    alert.notifications = (alert.notifications || []).concat(results).slice(-50);
    const values = { notifications: alert.notifications };
    if (kind === 'fire') values.notifiedAt = at;
    await store.update('alert', store.tables.alert, values, '"id" = ?', [alert.id]);
  };

  const closeFor = (ruleId, at = Date.now()) => store.update('alert', store.tables.alert, { status: 'resolved', resolvedAt: at }, `"rule_id" = ? AND "status" = 'firing'`, [ruleId]);

  const run = async (rule, now) => {
    const spec = specOf(rule.type);
    if (!spec) return;
    const { value, samples, note } = await evaluate(rule, now);
    const enough = !spec.usesSamples || samples >= (rule.minSamples || 0);
    const hit = enough && (rule.operator === 'lt' ? value < rule.threshold : value >= rule.threshold);
    const breaches = hit ? (rule.breaches || 0) + 1 : 0;
    const firing = hit && (rule.state === 'firing' || breaches >= (rule.forTimes || 1));
    const next = firing ? 'firing' : hit ? 'pending' : 'ok';
    // 评估期间规则被修改则放弃本次结果
    const updated = await store.update('alert_rule', store.tables.alert_rule, { breaches, state: next, lastValue: value, lastEvaluatedAt: now }, '"id" = ? AND "updated_at" = ? AND "enabled" = 1', [rule.id, rule.updatedAt]);
    if (!updated) return;
    const [active] = await store.rawList('alert', `WHERE "rule_id" = ? AND "status" = 'firing' ORDER BY "fired_at" DESC LIMIT 1`, [rule.id]);
    const silence = (rule.silenceMinutes || 0) * MINUTE;
    if (next !== 'firing') {
      if (!active) return;
      await closeFor(rule.id, now);
      if (rule.notifyRecovery && active.notifiedAt) await send(Object.assign(active, { value, summary: `已恢复，当前${LABELS[rule.type]}为 ${format(spec.unit, value)}` }), rule.channels, 'recover', now);
      return;
    }
    const window = rule.type === 'capacity' ? '当前' : `近 ${rule.windowMinutes} 分钟`;
    const summary = text(
      `${window}${rule.target ? `「${rule.target}」的` : ''}${LABELS[rule.type]}为 ${format(spec.unit, value)}，${rule.operator === 'lt' ? '低于' : '达到'}阈值 ${format(spec.unit, rule.threshold)}${note ? `：${note}` : ''}`,
      500
    );
    let alert = active;
    if (alert) {
      Object.assign(alert, { value, summary });
      await store.update('alert', store.tables.alert, { value, summary }, '"id" = ?', [alert.id]);
      // 持续触发时每个静默期提醒一次；静默期为 0 则只通知一次
      if (alert.notifiedAt && (!silence || now - alert.notifiedAt < silence)) return;
    } else {
      alert = {
        id: createId(now),
        ruleId: rule.id,
        app: rule.app,
        env: rule.env,
        title: rule.name,
        type: rule.type,
        target: rule.target,
        severity: rule.severity,
        status: 'firing',
        value,
        threshold: rule.threshold,
        summary,
        firedAt: now,
        resolvedAt: null,
        notifiedAt: null,
        notifications: []
      };
      await store.insert('alert', store.tables.alert, [alert]);
    }
    if (!rule.channels || !rule.channels.length) return;
    // 反复抖动时，同一规则在静默期内不重复通知
    const [recent] = await store.select(`SELECT MAX("notified_at") AS "t" FROM ${tbl(store.tables.alert)} WHERE "rule_id" = ? AND "id" <> ?`, [rule.id, alert.id]);
    if (recent.t && now - Number(recent.t) < silence) return;
    await send(alert, rule.channels, 'fire', now);
  };

  // 审计库不可用时使用上一次读到的通道
  let fallback = [];
  let downSince = 0;
  let downNotified = false;
  const fallbackNotice = (id, kind, now, summary) =>
    notifiers.notify(fallback, noticeOf({ id, ruleId: null, type: 'unavailable', app: base.app, env: base.env, severity: 'critical', title: '审计存储不可用', summary, value: null, threshold: null }, kind, now));
  const remember = channels => {
    const map = new Map();
    channels.forEach(c => {
      const found = map.get(c.name) || { name: c.name, to: [] };
      found.to = [...new Set(found.to.concat(c.to || []))];
      map.set(c.name, found);
    });
    fallback = [...map.values()];
  };
  remember(conf.fallback || []);

  const reportDown = async (err, now = Date.now()) => {
    if (!downSince) downSince = now;
    if (downNotified || !fallback.length || now - downSince < (conf.fallbackDelay ?? 2 * MINUTE)) return;
    downNotified = true;
    await fallbackNotice(`down${downSince}`, 'fire', now, `审计数据无法写入或读取：${text(err && (err.message || err), 200) || '未知错误'}`);
  };

  const tick = async (now = Date.now()) => {
    if (state.status === 'degraded') return reportDown(state.error, now);
    if (state.status !== 'ready') return;
    let rules;
    try {
      if (!(await acquireLease('alerts', 3 * MINUTE))) return;
      rules = await store.rawList('alert_rule', 'WHERE "enabled" = 1 LIMIT 500');
      if (state.failing && state.error) throw new Error(state.error);
    } catch (err) {
      await reportDown(err, now);
      return;
    }
    if (downNotified) await fallbackNotice(`down${downSince}`, 'recover', now, '审计存储已恢复');
    downSince = 0;
    downNotified = false;
    if (!conf.fallback) remember(rules.flatMap(r => r.channels || []));
    for (const rule of rules) {
      try {
        await run(rule, now);
      } catch (err) {
        warn(err, `告警规则 ${rule.name} 评估失败`);
      }
    }
  };

  let running = null;
  const evaluateAll = now => {
    if (!running) running = tick(now).finally(() => (running = null));
    return running;
  };

  const test = (app, channels) => {
    const now = Date.now();
    return notifiers.notify(
      channels,
      noticeOf({ id: createId(now), ruleId: null, type: 'error_count', app, env: '', severity: 'info', title: '告警通知测试', summary: '这是一条测试通知，收到即表示通道配置正确', value: 1, threshold: 1 }, 'test', now)
    );
  };
  return { evaluateAll, closeFor, test, reportDown, settle: () => running || Promise.resolve() };
};

module.exports = { createAlerts, TYPES, specOf };
