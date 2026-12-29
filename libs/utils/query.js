const { DAY, HOUR, int, clamp, httpError } = require('./common');

// 限制审计查询并发，排队超时则拒绝
const createLimiter = (max, wait) => {
  let active = 0;
  const waiting = [];
  return async fn => {
    if (active >= max) {
      await new Promise((resolve, reject) => {
        const entry = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(entry), 1);
          reject(httpError(429, '审计查询繁忙，请稍后重试'));
        }, wait);
        waiting.push(entry);
      });
    } else active++;
    try {
      return await fn();
    } catch (err) {
      if (err && (err.name === 'SequelizeDatabaseError' || /statement timeout/.test(err.message))) {
        if (/statement timeout|canceling statement/.test(err.message)) throw httpError(504, '审计查询超时，请缩小时间范围');
      }
      throw err;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
};

const parseRange = ({ from, to } = {}, { span = DAY, max = 366 * DAY } = {}) => {
  const end = int(to, Date.now() + 1);
  const start = int(from, end - span);
  if (start >= end || start < 0 || end > 1e13) throw httpError(400, '时间范围不正确');
  if (end - start > max + HOUR) throw httpError(400, `时间范围不能超过 ${Math.round(max / DAY)} 天`);
  return { from: start, to: end };
};

const parseLimit = value => clamp(int(value, 20) || 20, 1, 100);

module.exports = { createLimiter, parseRange, parseLimit };
