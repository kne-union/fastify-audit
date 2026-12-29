const crypto = require('node:crypto');
const path = require('node:path');

const COLLECTOR = path.join(__dirname, '..', 'core', 'collector.js');
const CLIENT_TYPES = ['js', 'promise', 'react', 'resource', 'api'];
const V8 = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const GECKO = /^\s*(.*?)@((?:[a-z-]+:)?[^\s]*?):(\d+):(\d+)\s*$/i;
const VENDOR = /node_modules|(^|[/._-])(vendors?|node_modules|framework|react-dom|polyfills?)([/._-]|$)|webpack\/(bootstrap|runtime)/i;
const INTERNAL = /^node:|^internal\/|<anonymous>|^native$|^\[native code\]|node_modules|^evalmachine/;

const parseStack = stack => {
  if (typeof stack !== 'string' || !stack) return [];
  const frames = [];
  for (const raw of stack.split('\n')) {
    if (frames.length >= 30) break;
    const line = raw.slice(0, 1000);
    const m = V8.exec(line) || GECKO.exec(line);
    if (!m) continue;
    const file = m[2].replace(/^address at /, '');
    if (/^eval at /.test(file) || file.includes(' (') || file === COLLECTOR) continue;
    frames.push({ fn: m[1] ? m[1].slice(0, 200) : null, file, line: Number(m[3]), col: Number(m[4]), inApp: !INTERNAL.test(file) && !VENDOR.test(file), mapped: false });
  }
  return frames;
};

const formatStack = frames => frames.map(f => `    at ${f.fn ? `${f.fn} (${f.file}:${f.line}:${f.col})` : `${f.file}:${f.line}:${f.col}`}`).join('\n');

const pathOf = file => {
  const clean = String(file || '').split(/[?#]/)[0];
  return clean.replace(/^[a-z-]+:\/\/[^/]*/i, '').replace(/^\/+/, '');
};

// 去掉版本号与构建 hash，避免发版后同一错误被拆开
const stableFile = file =>
  pathOf(file)
    .replace(/(^|\/)v?\d+\.\d+\.\d+[^/]*(?=\/)/g, '$1')
    .replace(/[.\-_~](?=[a-zA-Z]*\d)[A-Za-z0-9]{6,}(?=\.|$)/g, '');

const stableMessage = message =>
  String(message || '')
    .slice(0, 300)
    .replace(/https?:\/\/[^\s"')]+/g, url => stableFile(url))
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/"[^"]{0,100}"/g, '<s>')
    .replace(/\d+/g, '<n>');

const cwd = process.cwd() + path.sep;
const relativeFile = file => (file.startsWith(cwd) ? file.slice(cwd.length) : file.replace(/^file:\/\//, ''));

const hash = value => crypto.createHash('sha1').update(value).digest('hex').slice(0, 20);

// 逐行脱敏，保留堆栈位置
const redactStack = (redactor, stack) => {
  if (typeof stack !== 'string' || !stack) return null;
  return stack
    .slice(0, 8000)
    .split('\n')
    .map(line => {
      const [frame] = parseStack(line);
      if (!frame || !/^[a-z-]+:\/\//i.test(frame.file)) return redactor.redactText(line);
      const clean = redactor.redactText(frame.file.split(/[?#]/)[0]);
      const [head, ...rest] = line.split(frame.file);
      return `${redactor.redactText(head)}${clean}${rest.join('')}`;
    })
    .join('\n');
};

const describeError = (event, frames) => {
  const payload = event.payload || {};
  const type = event.errorType || 'server';
  const client = CLIENT_TYPES.includes(type);
  const message = event.message || payload.message || '';
  const name = event.name || 'Error';
  const business = frames.filter(f => f.inApp);
  const top = (business.length ? business : frames).slice(0, 3);
  let signature;
  let culprit = null;
  if (payload.fingerprint) {
    signature = `custom|${[].concat(payload.fingerprint).join('|')}`;
  } else if (type === 'resource' || type === 'api') {
    const target = payload.source ? stableFile(payload.source) : '';
    culprit = target || payload.source || null;
    signature = `${target}|${stableMessage(message)}`;
  } else if (top.some(f => f.mapped)) {
    signature = top
      .filter(f => f.mapped)
      .map(f => f.file)
      .join('<');
  } else if (client) {
    const file = top[0] ? top[0].file : payload.source;
    signature = `${file ? stableFile(file) : ''}|${stableMessage(message)}`;
  } else if (top.length) {
    signature = top.map(f => `${relativeFile(f.file)}:${(f.fn || '').replace(/\d+/g, '')}`).join('<');
  } else {
    signature = `${payload.method || ''}|${event.route || ''}|${stableMessage(message)}`;
  }
  if (!culprit && top[0]) {
    const { fn, file } = top[0];
    culprit = !client ? `${fn ? `${fn} in ` : ''}${relativeFile(file)}` : pathOf(file);
  }
  if (!culprit && !client && event.route) culprit = [payload.method, event.route].filter(Boolean).join(' ');
  return { fingerprint: hash(`${type}|${name}|${signature}`), culprit, title: message ? `${name}: ${message}` : name };
};

module.exports = { CLIENT_TYPES, VENDOR, parseStack, formatStack, pathOf, stableFile, stableMessage, redactStack, describeError, hash };
