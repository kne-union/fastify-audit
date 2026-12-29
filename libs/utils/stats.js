const { MINUTE, HOUR } = require('./common');

// 耗时直方图各桶上界（毫秒），最后一桶不封顶
const BOUNDS = [10, 25, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000];
const HIST = [...BOUNDS.map((b, i) => `h${i}`), `h${BOUNDS.length}`];
const FIELDS = ['calls', 'errors', 'serverErrors', 'slow', 'ms', ...HIST];
const GRAINS = { m: MINUTE, h: HOUR };

const blank = () => Object.fromEntries(FIELDS.map(f => [f, 0]));

const bucketIndex = ms => {
  const i = BOUNDS.findIndex(b => ms <= b);
  return i < 0 ? BOUNDS.length : i;
};

const merge = (target, source) => {
  FIELDS.forEach(f => (target[f] += Number(source[f]) || 0));
  return target;
};

// 在命中的桶内线性插值
const percentile = (row, q) => {
  const total = row.calls;
  if (!total) return null;
  const rank = total * q;
  let seen = 0;
  for (let i = 0; i < HIST.length; i++) {
    const n = row[HIST[i]];
    if (n > 0 && seen + n >= rank) {
      const low = i ? BOUNDS[i - 1] : 0;
      const high = BOUNDS[i] || Math.max(low, row.ms / total, 20000);
      return Math.round(low + (high - low) * ((rank - seen) / n));
    }
    seen += n;
  }
  return Math.round(row.ms / total);
};

const summarize = row => ({
  calls: row.calls,
  errors: row.errors,
  serverErrors: row.serverErrors,
  slow: row.slow,
  errorRate: row.calls ? Math.round((row.errors / row.calls) * 10000) / 10000 : 0,
  avgMs: row.calls ? Math.round(row.ms / row.calls) : null,
  p50: percentile(row, 0.5),
  p95: percentile(row, 0.95),
  p99: percentile(row, 0.99)
});

module.exports = { FIELDS, HIST, GRAINS, blank, bucketIndex, merge, summarize, percentile };
