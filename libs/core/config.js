const { clamp, num } = require('../utils/common');

const PROFILES = {
  dedicated: {
    retentionDays: { body: 3, bodyError: 14, log: 7, logError: 30, apiCall: 7, apiCallKept: 30, event: 30, perfEvent: 7, action: 180, session: 90, rollup: 90, minute: 3, issue: 90, alert: 90, sourcemap: 90 },
    capacityMB: { body: 5120, log: 5120, light: 5120, perf: 2048, rollup: 1024, sourcemap: 1024 }
  },
  shared: {
    retentionDays: { body: 1, bodyError: 1, log: 2, logError: 2, apiCall: 7, apiCallKept: 14, event: 14, perfEvent: 3, action: 180, session: 90, rollup: 90, minute: 2, issue: 90, alert: 90, sourcemap: 90 },
    capacityMB: { body: 512, log: 512, light: 512, perf: 256, rollup: 128, sourcemap: 1024 }
  }
};

PROFILES.remote = PROFILES.dedicated;

// 后台可调高保留期的上限；未单独调整时仍使用上面的默认值
const CEILINGS = {
  dedicated: { body: 7, bodyError: 30, log: 14, logError: 60, apiCall: 14, apiCallKept: 60, event: 60, perfEvent: 14, action: 365, session: 180, rollup: 180, minute: 7, issue: 180, alert: 365, sourcemap: 180 },
  shared: { body: 3, bodyError: 3, log: 7, logError: 7, apiCall: 14, apiCallKept: 30, event: 30, perfEvent: 7, action: 365, session: 180, rollup: 180, minute: 7, issue: 180, alert: 180, sourcemap: 180 }
};

CEILINGS.remote = CEILINGS.dedicated;

const GROUPED = ['retentionDays', 'capacityMB'];
const BOOLS = ['enabled', 'bodyEnabled', 'logEnabled', 'clientEnabled'];
const LISTS = ['excludeRoutes', 'countOnlyRoutes', 'redactKeys', 'ignoredRoutes'];

const buildLimits = (mode, overrides = {}, bodyAllowed, logAllowed = bodyAllowed) => {
  const base = Object.assign(
    {
      enabled: true,
      bodyEnabled: bodyAllowed,
      logEnabled: logAllowed,
      clientEnabled: true,
      apiSampleRate: 1,
      clientSampleRate: 1,
      perfSampleRate: 1,
      slowThresholdMs: 3000,
      excludeRoutes: [],
      countOnlyRoutes: [],
      redactKeys: [],
      ignoredRoutes: []
    },
    overrides
  );
  GROUPED.forEach(key => (base[key] = Object.assign({}, PROFILES[mode][key], overrides[key])));
  if (!base.bodyEnabled || !bodyAllowed) base.bodyEnabled = false;
  base.logEnabled = !!(base.logEnabled && logAllowed);
  // 宿主把默认保留期调得比内置上限更高时，以上限跟随宿主配置
  base.retentionCeiling = Object.assign({}, CEILINGS[mode], overrides.retentionDays);
  Object.keys(base.retentionDays).forEach(key => (base.retentionCeiling[key] = Math.max(base.retentionCeiling[key], base.retentionDays[key])));
  return base;
};

// 静态配置是运行时配置的上限
const sanitize = (limits, input = {}) => {
  const output = {};
  BOOLS.forEach(key => {
    if (typeof input[key] === 'boolean') output[key] = limits[key] && input[key];
  });
  ['apiSampleRate', 'clientSampleRate', 'perfSampleRate'].forEach(key => {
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
      const max = group === 'retentionDays' ? limits.retentionCeiling[key] : limits[group][key];
      if (value !== null) output[group][key] = clamp(value, Math.min(group === 'retentionDays' ? 0.25 : 1, max), max);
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

/** 返回给后台的上限；保留期用单独的上限，其余仍是静态配置本身 */
const presentLimits = limits => Object.assign({}, limits, { retentionDays: limits.retentionCeiling });

module.exports = { buildLimits, sanitize, resolve, presentLimits };
