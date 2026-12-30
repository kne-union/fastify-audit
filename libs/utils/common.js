const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const limit = (max, fn) => {
  let active = 0;
  const waiters = [];
  return (...args) =>
    new Promise((resolve, reject) => {
      const run = () => {
        active++;
        Promise.resolve()
          .then(() => fn(...args))
          .then(resolve, reject)
          .finally(() => {
            active--;
            const next = waiters.shift();
            if (next) next();
          });
      };
      if (active < max) run();
      else waiters.push(run);
    });
};

const gzip = limit(2, promisify(zlib.gzip));
const gunzip = limit(2, promisify(zlib.gunzip));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const KB = 1024;
const MB = 1024 * KB;

const ID_PATTERN = /^[0-9a-f]{32}$/;

// 时间有序的全局唯一 ID：前 12 位为毫秒时间戳，便于按 ID 直接定位分段
const createId = (time = Date.now()) => Math.floor(time).toString(16).padStart(12, '0') + crypto.randomBytes(10).toString('hex');

const createTraceId = () => crypto.randomBytes(16).toString('hex');

const timeOfId = id => {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const time = parseInt(id.slice(0, 12), 16);
  return time > 1.5e12 && time < 4e12 ? time : null;
};

const isValidId = value => typeof value === 'string' && ID_PATTERN.test(value) && !/^0+$/.test(value);

const hashRatio = value => parseInt(crypto.createHash('md5').update(String(value)).digest('hex').slice(0, 8), 16) / 0x100000000;

const text = (value, max = 255) => {
  if (value === undefined || value === null || value === '' || typeof value === 'object' || typeof value === 'function') return null;
  // PostgreSQL text 不接受 NUL 字符
  return (
    String(value)
      .replace(/\u0000/g, '')
      .slice(0, max) || null
  );
};

const num = (value, fallback = null) => {
  if (value === undefined || value === null || value === '' || typeof value === 'object') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const int = (value, fallback = null) => {
  const n = num(value, null);
  return n === null ? fallback : Math.round(n);
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const safeJson = (value, fallback = null) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (e) {
    return fallback;
  }
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class Lru {
  constructor(max = 5000) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  has(key) {
    return this.map.has(key);
  }
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return value;
  }
  delete(key) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

// 将路径中的 ID、UUID、长串替换为占位符，控制路由基数
const normalizeRoute = input => {
  if (!input || typeof input !== 'string') return null;
  let path = input;
  try {
    const url = new URL(path, 'http://audit.local');
    path = decodeURI(url.pathname) + (url.hash.startsWith('#/') ? url.hash.split('?')[0] : '');
  } catch (e) {
    path = path.split('?')[0];
  }
  const route = path
    .split('/')
    .map(segment => {
      if (!segment || segment.startsWith(':')) return segment;
      if (/^\d+$/.test(segment)) return ':id';
      if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(segment) || /^[0-9a-f]{16,}$/i.test(segment)) return ':id';
      if (segment.length >= 20 && /\d/.test(segment) && /^[\w.~%-]+$/.test(segment)) return ':id';
      if (segment.length >= 8 && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment) && /^[A-Za-z0-9_-]+$/.test(segment)) return ':id';
      return segment;
    })
    .join('/');
  return text(route, 200);
};

const patternCache = new Lru(500);
// 不带 * 时匹配该路由及其子路由；带 * 时按通配符整体匹配
const matchRoute = (route, patterns = []) =>
  patterns.some(pattern => {
    if (!pattern || !route) return false;
    if (!pattern.includes('*')) return route === pattern || route.startsWith(pattern.endsWith('/') ? pattern : `${pattern}/`);
    let regex = patternCache.get(pattern);
    if (!regex) {
      const source = pattern
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
      regex = patternCache.set(pattern, new RegExp(`^${source}$`));
    }
    return regex.test(route);
  });

module.exports = { MINUTE, HOUR, DAY, KB, MB, gzip, gunzip, createId, createTraceId, timeOfId, isValidId, hashRatio, text, num, int, clamp, httpError, safeJson, sleep, Lru, normalizeRoute, matchRoute };
