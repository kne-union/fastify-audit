const { KB, text, safeJson } = require('./common');

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const LOG_LIMIT = 16 * KB;
const BASE_KEYS = new Set(['level', 'time', 'pid', 'hostname', 'msg', 'message', 'reqId', 'v', 'module', 'traceId']);
// Fastify 每个请求固定输出的两条日志与接口记录重复
const BUILTIN = /"msg":"(incoming request|request completed)"}\n?$/;

const levelName = value => {
  if (typeof value === 'string') {
    const name = value.toLowerCase();
    if (LEVELS.includes(name)) return name;
    if (name === 'warning') return 'warn';
    value = Number(value);
  }
  if (!Number.isFinite(value)) return 'info';
  return LEVELS[Math.min(5, Math.max(0, Math.floor(value / 10) - 1))];
};
const levelRank = name => LEVELS.indexOf(name);
const isSevere = name => levelRank(name) >= 3;

// 不解析 JSON 先判断级别，降低热路径开销
const peekRank = line => {
  const match = /^\{"level":(\d+)/.exec(line);
  return match ? Math.floor(Number(match[1]) / 10) - 1 : -1;
};

const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
const WORD = new RegExp(`[${CJK}]+|(?:(?![${CJK}])[\\p{L}\\p{N}])+`, 'gu');
const IS_CJK = new RegExp(`^[${CJK}]`);

// 中文按二元切分；索引时同时保留单字，便于单字查询
const tokenize = (input, { index = false, max = 1000 } = {}) => {
  const out = [];
  for (const word of String(input || '')
    .toLowerCase()
    .match(WORD) || []) {
    if (out.length >= max) break;
    if (IS_CJK.test(word)) {
      if (word.length === 1) out.push(word);
      for (let i = 0; i < word.length; i++) {
        if (i < word.length - 1) out.push(word.slice(i, i + 2));
        if (index && word.length > 1) out.push(word[i]);
      }
    } else out.push(word.slice(0, 64));
  }
  return [...new Set(out)];
};

// 补充脱敏：相对路径中的查询参数、Cookie 头、连接串口令
const redactLog = (redactor, value) => {
  let result = String(value)
    .replace(/\b(authorization|cookie|set-cookie)(["']?\s*[:=]\s*)[^\r\n"]+/gi, '$1$2[REDACTED]')
    .replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,64}):[^\s/@]{1,128}@/gi, '$1:[REDACTED]@')
    .replace(/(^|[\s"'(=])(\/[\w\-./%]{0,500}\?[^\s"'<>]{1,2000})/g, (m, lead, url) => lead + redactor.redactUrl(url));
  return redactor.redactText(result);
};

/** 把一条结构化日志整理成可入库的内容，整体不超过 16KB */
const buildLog = (redactor, { level, message, module, payload }, limit = LOG_LIMIT) => {
  let msg = typeof message === 'string' ? message : message == null ? '' : JSON.stringify(message);
  let truncated = msg.length > limit;
  msg = msg.slice(0, limit);
  // 消息本身是 JSON 时按结构脱敏
  if (/^\s*\{[\s\S]*\}\s*$/.test(msg)) {
    const parsed = truncated ? null : safeJson(msg);
    if (parsed) msg = JSON.stringify(redactor.redactObject(parsed, { side: 'data' }));
  }
  msg = text(redactLog(redactor, msg), limit) || '';
  let data = null;
  if (payload && typeof payload === 'object' && Object.keys(payload).length) {
    let source = payload;
    if (source.req && typeof source.req === 'object') source = Object.assign({}, source, { req: { method: source.req.method, url: source.req.url } });
    data = redactor.redactObject(source, { side: 'data' });
    const size = JSON.stringify(data).length;
    if (size + msg.length > limit) {
      truncated = true;
      // 优先保留错误信息
      const err = data.err && typeof data.err === 'object' ? { type: text(data.err.type, 100), message: text(data.err.message, 1000), stack: text(data.err.stack, 4000) } : undefined;
      data = { err, content: JSON.stringify(data).slice(0, Math.max(0, Math.floor((limit - msg.length - (err ? 5200 : 0)) / 1.2))) };
      if (err && JSON.stringify(err).length + msg.length > limit) msg = msg.slice(0, limit - 6000);
    }
  }
  return { level: levelName(level), message: msg || null, module: text(module, 64), payload: data, truncated };
};

// 解析 pino 输出的一行
const parseLine = (redactor, line) => {
  const entry = safeJson(line);
  if (!entry || typeof entry !== 'object') return null;
  const payload = {};
  Object.keys(entry).forEach(key => {
    if (!BASE_KEYS.has(key)) payload[key] = entry[key];
  });
  const message = entry.msg ?? entry.message;
  const leading = typeof message === 'string' && /^\[([^\]\s]{1,40})\]/.exec(message);
  const time = typeof entry.time === 'string' ? Date.parse(entry.time) : entry.time;
  return Object.assign(buildLog(redactor, { level: entry.level, message, payload, module: text(entry.module, 64) || text(entry.name, 64) || text(entry.component, 64) || (leading ? leading[1] : null) }), {
    time: Number.isFinite(time) ? time : Date.now(),
    reqId: entry.reqId == null ? null : String(entry.reqId),
    traceId: text(entry.traceId, 64)
  });
};

const tokensOf = row => tokenize(`${row.module || ''} ${row.message || ''} ${row.payload ? JSON.stringify(row.payload) : ''}`, { index: true }).join(' ');

module.exports = { LEVELS, LOG_LIMIT, BUILTIN, levelName, levelRank, isSevere, peekRank, tokenize, tokensOf, buildLog, parseLine, redactLog };
