const { Lru, text, createTraceId } = require('../utils/common');
const { BUILTIN, LOG_LIMIT, levelRank, peekRank, isSevere, parseLine, buildLog } = require('../utils/log');

const RAW_LIMIT = 256 * 1024;
const SKIP = Symbol('skip');
const createLogs = ({ options, base, getRedactor, enabled, push, drop, link }) => {
  const conf = options.logs && typeof options.logs === 'object' ? options.logs : {};
  const minRank = Math.max(0, conf.level ? levelRank(conf.level) : 2);
  const ignore = [].concat(conf.ignore || []);
  const requests = new Lru(10000);
  // 同一毫秒内保持写入顺序
  let seq = 0;
  const nextSeq = () => (seq++ % 0x10000).toString(16).padStart(4, '0');
  const idOf = (time, order = nextSeq()) => time.toString(16).padStart(12, '0') + order + createTraceId().slice(0, 16);

  const tee = {
    request(request) {
      if (enabled()) requests.set(String(request.id), link(request) || SKIP);
    },
    // 请求结束时补上身份
    done(request, actorId) {
      const ctx = requests.get(String(request.id));
      if (ctx && ctx !== SKIP && actorId) ctx.actorId = actorId;
    },
    skip(request) {
      requests.set(String(request.id), SKIP);
    },
    write(line) {
      if (!enabled()) return;
      const rank = peekRank(line);
      if (rank >= 0 && rank < minRank) return;
      if (rank < 3 && BUILTIN.test(line)) return;
      if (line.includes('[audit] ')) return;
      if (line.length > RAW_LIMIT) return drop();
      push({ kind: 'log', line, order: nextSeq(), at: Date.now(), critical: rank >= 3 }, Math.min(line.length, LOG_LIMIT) + 200);
    }
  };

  const write = (input = {}) => {
    if (!enabled()) return false;
    const built = buildLog(getRedactor(), input);
    if (levelRank(built.level) < minRank || (!built.message && !built.payload)) return false;
    const ctx = (input.request && link(input.request)) || {};
    const at = Date.now();
    const row = Object.assign({}, base, { occurredAt: at, receivedAt: at }, built, ctx);
    ['traceId', 'sessionId', 'actorId', 'route'].forEach(k => {
      if (input[k] != null) row[k] = text(input[k], k === 'route' ? 255 : 128);
    });
    return push({ kind: 'log', row, order: nextSeq(), at, critical: isSevere(built.level) }, 800);
  };

  const build = item => {
    if (item.row) {
      item.row.id = item.row.id || idOf(item.row.occurredAt, item.order);
      return item.row;
    }
    const parsed = parseLine(getRedactor(), item.line);
    if (!parsed || levelRank(parsed.level) < minRank) return null;
    const message = parsed.message || '';
    if (!message && !parsed.payload) return null;
    if (ignore.some(p => (p instanceof RegExp ? p.test(message) : message.includes(p)))) return null;
    const time = Math.abs(parsed.time - item.at) < 60000 ? parsed.time : item.at;
    let ctx = {};
    if (parsed.reqId) {
      ctx = requests.get(parsed.reqId) || {};
      if (ctx === SKIP) return null;
    }
    item.row = Object.assign(
      {},
      base,
      { id: idOf(time, item.order), occurredAt: time, receivedAt: item.at, level: parsed.level, module: parsed.module, message: parsed.message, payload: parsed.payload, truncated: parsed.truncated },
      ctx,
      parsed.traceId ? { traceId: parsed.traceId } : null
    );
    item.line = null;
    return item.row;
  };

  return { tee, write, build };
};

module.exports = { createLogs };
