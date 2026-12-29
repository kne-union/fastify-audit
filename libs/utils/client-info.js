const net = require('node:net');
const Bowser = require('bowser');
const { Lru, text } = require('./common');

const uaCache = new Lru(2000);
const EMPTY_UA = { browser: null, browserVersion: null, os: null, osVersion: null, deviceType: null, bot: false };
const BOT = /bot\b|bot\/|spider|crawl|slurp|headlesschrome|lighthouse|facebookexternalhit|curl\/|wget\/|python-requests|go-http-client|scrapy/i;

const parseUserAgent = ua => {
  if (!ua || typeof ua !== 'string') return EMPTY_UA;
  const cached = uaCache.get(ua);
  if (cached) return cached;
  let info = Object.assign({}, EMPTY_UA, { bot: BOT.test(ua) });
  try {
    const { browser, os, platform } = Bowser.parse(ua.slice(0, 512));
    let name = browser.name;
    if (/MicroMessenger/i.test(ua)) name = 'WeChat';
    else if (/Lark|Feishu/i.test(ua)) name = 'Feishu';
    else if (/DingTalk/i.test(ua)) name = 'DingTalk';
    let osName = os.name;
    if (/HarmonyOS|OpenHarmony/i.test(ua)) osName = 'HarmonyOS';
    info = Object.assign(info, {
      browser: text(name, 64),
      browserVersion: text(browser.version, 32),
      os: text(osName, 64),
      osVersion: text(os.version, 32),
      deviceType: text(platform.type, 32)
    });
  } catch (e) {}
  return uaCache.set(ua, info);
};

const UNKNOWN_GEO = { country: 'unknown', province: null, city: null, isp: null };

const normalizeIp = ip => (typeof ip === 'string' ? ip.replace(/^::ffff:(?=\d+\.)/i, '') : '');

const isPrivateIp = ip => /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.|::1$|::$|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);

/**
 * geo: false 关闭；function(ip) 自定义；对象透传给 ip2region 以替换库文件
 * 库按地址族惰性加载，加载完成前返回 unknown
 */
const createGeoResolver = (geo, log) => {
  const cache = new Lru(10000);
  const loaders = {};
  const readers = {};
  let closed = false;

  const toDatabase = path => ({ format: 'xdb', path, fields: ['country_name', 'region_name', 'city_name', 'isp', 'country_code'] });

  const load = family => {
    if (loaders[family]) return loaders[family];
    loaders[family] = (async () => {
      try {
        const { IP2Region } = require('ip2region/node');
        const custom = geo && (family === 4 ? geo.v4 : geo.v6);
        const reader = await IP2Region.open(custom ? { database: toDatabase(custom) } : { families: [family] });
        if (closed) reader.close();
        else readers[family] = reader;
      } catch (err) {
        log && log.warn({ msg: err.message }, '[audit] IP 库加载失败，地区将记为 unknown');
      }
    })();
    return loaders[family];
  };

  const lookup = async raw => {
    if (geo === false || geo === null) return UNKNOWN_GEO;
    const ip = normalizeIp(raw);
    if (!net.isIP(ip) || isPrivateIp(ip)) return UNKNOWN_GEO;
    const cached = cache.get(ip);
    if (cached) return cached;
    let result = UNKNOWN_GEO;
    try {
      if (typeof geo === 'function') {
        result = Object.assign({}, UNKNOWN_GEO, (await geo(ip)) || {});
      } else {
        const family = net.isIP(ip);
        await load(family);
        const found = readers[family] && readers[family].lookup(ip);
        const country = found && found.country && (found.country.name || found.country.code);
        if (country && !/reserved/i.test(country)) {
          result = {
            country: text(country, 64),
            province: text(found.subdivisions && found.subdivisions[0] && found.subdivisions[0].name, 64),
            city: text(found.city && found.city.name, 64),
            isp: text(found.isp, 64)
          };
        }
      }
    } catch (e) {}
    return cache.set(ip, result);
  };

  const close = () => {
    closed = true;
    Object.values(readers).forEach(reader => reader.close());
  };

  return { lookup, close };
};

module.exports = { parseUserAgent, createGeoResolver, normalizeIp, isPrivateIp };
