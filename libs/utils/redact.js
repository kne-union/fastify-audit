const MASK = '[REDACTED]';

const normalizeKey = key =>
  String(key)
    .toLowerCase()
    .replace(/[-_.\s]/g, '');

const CONTAINS = [
  'password',
  'passwd',
  'secret',
  'token',
  'credential',
  'apikey',
  'privatekey',
  'accesskey',
  'authorization',
  'cookie',
  'signature',
  'captcha',
  'idcard',
  'idnumber',
  'bankcard',
  'cardno',
  'creditcard',
  'mobile',
  'phone',
  'email',
  'usersig',
  'shorten',
  'invitecode',
  'invitationcode',
  'smscode',
  'verifycode',
  'verificationcode',
  'authcode',
  'otpcode',
  'recoverycode',
  'passcode',
  'webhookurl',
  'sessionkey'
];
const EXACT = new Set(['pass', 'pwd', 'otp', 'cvv', 'cvc', 'sign', 'sig', 'policy', 'nonce', 'ticket', 'ssn', 'tel', 'mail', 'idno', 'jwt']);

// 整段不记录 body 的路由
const DENY_ROUTES = [
  /(^|[/_-])(login|logout|signin|sign-in|signup|sign-up|register|logon|no-login)([/_-]|$)/i,
  /password|passwd|pwd|secret|credential|captcha|token|private-?key|api-?keys?|access-?keys?/i,
  /(^|[/_-])(oidc|oauth2?|saml|sso|auth|authenticate|authorize|authentication|mfa|totp|otp|webauthn|jwks|interact|interaction)([/_-]|$)/i,
  /(send|validate|verify|check)[-_]?(email|sms|phone|mobile)?[-_]?code|(email|sms|verification|verify)[-_]?code/i,
  /(^|\/)(signature|mcp|mcp-keys|env-audit|app-ops|upload-direct|upload-shorten|uploadUrl)([/.]|$)/i,
  /(^|\/)account\/(accountIsExists)/i,
  /(^|\/)admin\/(addUser|initSuperAdmin)/i,
  /(email|mail|smtp)[-_]?(config|setting)/i,
  /(^|\/)message\/(records|templates\/send)/i,
  /(^|\/)task\/(create|list|detail|next|complete|callback|logs?)([/.]|$)/i,
  /(^|\/)key\/rotate/i
];

const CODE_ROUTE = /invite|invitation|shorten|redeem|activat|verif|share|by-code|[/_-]code([/_-]|$)/i;
const CODE_PARAM = /code|token|shorten|invite|invitation|secret|ticket/i;

const looksLikeToken = value => {
  if (typeof value !== 'string' || value.length < 20) return false;
  if (/^eyJ[\w-]+\.[\w-]+/.test(value)) return true;
  return /^[A-Za-z0-9_+=.~-]{24,}$/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
};

const maskId = value => `${value.slice(0, 3)}${'*'.repeat(value.length - 6)}${value.slice(-3)}`;

const createRedactor = ({ extraKeys = [], extraDenyPrefixes = [] } = {}) => {
  const extra = new Set(extraKeys.map(normalizeKey));
  const keyCache = new Map();

  const isSensitiveKey = key => {
    if (keyCache.has(key)) return keyCache.get(key);
    const k = normalizeKey(key);
    const result = extra.has(k) || EXACT.has(k) || CONTAINS.some(word => k.includes(word)) || /(^|[-_])(ak|sk)$|^x-amz-|^x-oss-|q-ak|q-sign/.test(String(key).toLowerCase());
    if (keyCache.size < 5000) keyCache.set(key, result);
    return result;
  };

  const isDeniedRoute = route => {
    if (!route) return false;
    if (extraDenyPrefixes.some(({ prefix, pattern }) => (route === prefix || route.startsWith(`${prefix}/`)) && (!pattern || pattern.test(route.slice(prefix.length))))) return true;
    return DENY_ROUTES.some(regex => regex.test(route));
  };

  const redactQuery = query =>
    query
      .split('&')
      .map(pair => {
        const index = pair.indexOf('=');
        if (index < 0) return looksLikeToken(pair) ? MASK : pair;
        const rawKey = pair.slice(0, index);
        let key = rawKey;
        let value = pair.slice(index + 1);
        try {
          key = decodeURIComponent(rawKey);
          value = decodeURIComponent(value);
        } catch (e) {}
        const k = normalizeKey(key);
        if (isSensitiveKey(key) || k === 'code' || k === 'state' || looksLikeToken(value)) return `${rawKey}=${MASK}`;
        const cleaned = redactPlain(value);
        return cleaned === value ? pair : `${rawKey}=${cleaned}`;
      })
      .join('&');

  const redactPlain = value => {
    if (value.length < 7) return value;
    return value
      .replace(/eyJ[\w-]{5,2000}\.[\w-]{5,4000}\.[\w-]*/g, MASK)
      .replace(/\b(Bearer|Basic|DPoP)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`)
      .replace(/(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, `$1$2${MASK}`)
      .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63}){1,4}/g, '[EMAIL]')
      .replace(/(?<![\dA-Za-z])[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\dA-Za-z])/g, maskId)
      .replace(/(?<![\dA-Za-z])(\+?86[- ]?)?1[3-9]\d{9}(?![\dA-Za-z])/g, maskId);
  };

  const redactUrl = input => {
    if (!input || typeof input !== 'string') return input;
    const hashIndex = input.indexOf('#');
    const base = hashIndex >= 0 ? input.slice(0, hashIndex) : input;
    const hash = hashIndex >= 0 ? input.slice(hashIndex + 1) : null;
    const clean = part => {
      const q = part.indexOf('?');
      const path = q >= 0 ? part.slice(0, q) : part;
      const segments = path.split('/');
      const cleanPath = segments
        .map((segment, i) => {
          if (!segment) return segment;
          if (looksLikeToken(segment)) return MASK;
          const prev = segments[i - 1] || '';
          if (/(^|[-_])(code|token|invite|invitation|shorten|share|shared|secret|reset|activate|redeem)([-_]|$)/i.test(prev) && /\d/.test(segment) && !segment.startsWith(':')) return MASK;
          return redactPlain(segment);
        })
        .join('/');
      return q >= 0 ? `${cleanPath}?${redactQuery(part.slice(q + 1))}` : cleanPath;
    };
    const cleanHash = hash === null ? '' : `#${hash.startsWith('/') ? clean(hash) : hash.includes('=') ? redactQuery(hash) : redactPlain(hash)}`;
    return `${clean(base)}${cleanHash}`;
  };

  const redactText = value => {
    if (typeof value !== 'string' || value.length < 7) return value;
    if (/^(https?:)?\/\//i.test(value) && !/\s/.test(value)) return redactUrl(value);
    return redactPlain(value.includes('://') ? value.replace(/https?:\/\/[^\s"'<>]+/gi, url => redactUrl(url)) : value);
  };

  /**
   * side: request 时字符串 code 打码；response 时仅在敏感路由上打码嵌套 code
   */
  const redactObject = (input, { side = 'request', route = '' } = {}) => {
    const maskCode = side === 'request' || (side === 'response' && CODE_ROUTE.test(route));
    let nodes = 0;
    let chars = 0;
    const walk = (value, depth) => {
      if (++nodes > 2000 || chars > 65536) return MASK;
      if (typeof value === 'string') {
        chars += value.length;
        return chars > 65536 ? MASK : redactText(value);
      }
      if (value === null || typeof value !== 'object') return value;
      if (depth > 20) return MASK;
      if (Array.isArray(value)) return value.map(item => walk(item, depth + 1));
      const output = {};
      for (const key of Object.keys(value)) {
        const item = value[key];
        const safeKey = key === '__proto__' ? '_proto_' : key;
        if (item !== null && item !== '' && typeof item !== 'boolean' && (isSensitiveKey(key) || (maskCode && !(side === 'response' && depth === 0 && typeof item !== 'string') && normalizeKey(key) === 'code' && item !== undefined))) {
          output[safeKey] = MASK;
        } else {
          output[safeKey] = walk(item, depth + 1);
        }
      }
      return output;
    };
    return walk(input, 0);
  };

  // 依据路由模板中的参数名打码路径机密
  const redactPath = (url, route) => {
    let target = url || '';
    if (route && route.includes(':')) {
      const q = target.indexOf('?');
      const path = (q >= 0 ? target.slice(0, q) : target).split('/');
      const template = route.split('/');
      template.forEach((part, i) => {
        if (part.startsWith(':') && CODE_PARAM.test(part) && path[i]) path[i] = MASK;
      });
      target = path.join('/') + (q >= 0 ? target.slice(q) : '');
    }
    return redactUrl(target);
  };

  return { redactObject, redactText, redactUrl, redactPath, isDeniedRoute, isSensitiveKey };
};

module.exports = { createRedactor, MASK };
