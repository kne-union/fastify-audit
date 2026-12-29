const { clamp, num } = require('../utils/common');

const PROFILES = {
  dedicated: {
    retentionDays: { body: 3, bodyError: 14, apiCall: 7, apiCallKept: 30, event: 30, action: 180, session: 90, rollup: 90 },
    capacityMB: { body: 5120, light: 5120, rollup: 1024 }
  },
  shared: {
    retentionDays: { body: 1, bodyError: 1, apiCall: 7, apiCallKept: 14, event: 14, action: 180, session: 90, rollup: 90 },
    capacityMB: { body: 512, light: 512, rollup: 128 }
  }
};

PROFILES.remote = PROFILES.dedicated;

const GROUPED = ['retentionDays', 'capacityMB'];
const BOOLS = ['enabled', 'bodyEnabled', 'clientEnabled'];
const LISTS = ['excludeRoutes', 'countOnlyRoutes', 'redactKeys'];

const buildLimits = (mode, overrides = {}, bodyAllowed) => {
  const base = Object.assign({ enabled: true, bodyEnabled: bodyAllowed, clientEnabled: true, apiSampleRate: 1, clientSampleRate: 1, slowThresholdMs: 3000, excludeRoutes: [], countOnlyRoutes: [], redactKeys: [] }, overrides);
  GROUPED.forEach(key => (base[key] = Object.assign({}, PROFILES[mode][key], overrides[key])));
  if (!base.bodyEnabled || !bodyAllowed) base.bodyEnabled = false;
  return base;
};

// 静态配置是运行时配置的上限
const sanitize = (limits, input = {}) => {
  const output = {};
  BOOLS.forEach(key => {
    if (typeof input[key] === 'boolean') output[key] = limits[key] && input[key];
  });
  ['apiSampleRate', 'clientSampleRate'].forEach(key => {
    const value = num(input[key]);
    if (value !== null) output[key] = clamp(value, 0, limits[key]);
  });
  const slow = num(input.slowThresholdMs);
  if (slow !== null) output.slowThresholdMs = clamp(Math.round(slow), 50, 600000);
  LISTS.forEach(key => {
    if (Array.isArray(input[key]))
      output[key] = input[key]
        .filter(v => typeof v === 'string' && v.trim())
        .map(v => v.trim().slice(0, 200))
        .slice(0, 200);
  });
  GROUPED.forEach(group => {
    if (!input[group] || typeof input[group] !== 'object') return;
    output[group] = {};
    Object.keys(limits[group]).forEach(key => {
      const value = num(input[group][key]);
      if (value !== null) output[group][key] = clamp(value, Math.min(group === 'retentionDays' ? 0.25 : 1, limits[group][key]), limits[group][key]);
    });
  });
  return output;
};

const resolve = (limits, overrides = {}) => {
  const clean = sanitize(limits, overrides);
  const result = Object.assign({}, limits, clean);
  // 静态列表始终生效
  LISTS.forEach(key => (result[key] = [...new Set([...(limits[key] || []), ...(clean[key] || [])])]));
  GROUPED.forEach(key => (result[key] = Object.assign({}, limits[key], clean[key])));
  return result;
};

module.exports = { buildLimits, sanitize, resolve };
