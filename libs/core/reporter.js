const http = require('node:http');
const https = require('node:https');
const { gzip, createTraceId } = require('../utils/common');

// 远程模式下采集端与审计中心之间的传输
const createReporter = ({ endpoint, key, timeout = 10000 }) => {
  if (!endpoint || !key) throw new Error('[audit] remote 需要提供 endpoint 和 key');
  const base = new URL(String(endpoint).replace(/\/+$/, '') + '/');
  const client = base.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 4 });

  const post = async (path, payload) => {
    const data = await gzip(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const req = client.request(new URL(path, base), { method: 'POST', agent, timeout, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': data.length } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString());
          } catch (e) {}
          const wrapped = body && body.code !== undefined && ('data' in body || 'msg' in body);
          const ok = res.statusCode >= 200 && res.statusCode < 300 && body && (!wrapped || Number(body.code) === 0);
          if (ok) return resolve(wrapped ? body.data : body);
          const status = res.statusCode >= 400 ? res.statusCode : Number((body && body.code) || 502);
          reject(Object.assign(new Error(`审计中心返回 ${status}: ${(body && (body.message || body.msg)) || '无效响应'}`), { statusCode: status }));
        });
      });
      req.on('timeout', () => req.destroy(new Error('审计中心请求超时')));
      req.on('error', reject);
      req.end(data);
    });
  };

  // 被明确拒绝的数据重试也不会成功
  const isRejected = err => err.statusCode >= 400 && err.statusCode < 500 && ![401, 403, 404, 408, 429].includes(err.statusCode);

  return {
    newBatch: payload => Object.assign({ batchId: createTraceId(), counted: true }, payload),
    send: async batch => {
      try {
        return await post('server/ingest', batch);
      } catch (err) {
        if (isRejected(err)) err.permanent = true;
        throw err;
      }
    },
    heartbeat: payload => post('server/heartbeat', payload),
    close: () => agent.destroy()
  };
};

module.exports = { createReporter };
