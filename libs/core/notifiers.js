const { text } = require('../utils/common');

const TEMPLATE = 'kneAuditAlert';
const FIELDS = ['subject', 'title', 'summary', 'app', 'env', 'severity', 'value', 'threshold', 'time', 'link'];

const plain = value =>
  String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/--/g, '- -');

const findPlugin = (fastify, name, test) => {
  const modules = (fastify.namespace && fastify.namespace.modules) || {};
  if (modules[name] && test(modules[name])) return modules[name];
  if (fastify[name] && test(fastify[name])) return fastify[name];
  return Object.values(modules).find(mod => mod && test(mod)) || null;
};

const createNotifiers = (fastify, options) => {
  const alerting = options.alerting || {};
  let templateReady = false;

  const ensureTemplate = async (mod, code) => {
    if (templateReady || code !== TEMPLATE) return;
    const tpl = mod.services.template;
    if (tpl && typeof tpl.create === 'function') {
      try {
        await tpl.create({
          code,
          type: 0,
          name: '审计告警',
          description: 'fastify-audit 告警通知',
          subject: '{{ subject }}',
          content: '<h3>{{ title }}</h3><p>{{ summary }}</p><p>应用：{{ app }} {{ env }}<br/>级别：{{ severity }}<br/>当前值：{{ value }}，阈值：{{ threshold }}<br/>时间：{{ time }}</p><p><a href="{{ link }}">{{ link }}</a></p>'
        });
      } catch (err) {
        if (err.statusCode !== 409) throw err;
      }
    } else if (mod.models && mod.models.template && !(await mod.models.template.findOne({ where: { code, type: 0, level: 0 } }))) {
      await mod.models.template.create({
        code,
        type: 0,
        level: 0,
        name: '审计告警',
        content:
          '<!-- subject --><%= subject %>\n<!-- html --><h3><%- title %></h3><p><%- summary %></p><p>应用：<%- app %> <%- env %>；级别：<%- severity %>；当前值：<%- value %>，阈值：<%- threshold %>；时间：<%- time %></p><p><%- link %></p>'
      });
    }
    templateReady = true;
  };

  const available = () => {
    const list = new Map();
    const message = alerting.email !== false && findPlugin(fastify, 'message', m => m.services && typeof m.services.sendMessage === 'function');
    if (message) {
      list.set('email', {
        kind: 'email',
        needsRecipients: true,
        send: async (notice, to) => {
          const code = (alerting.email && alerting.email.templateCode) || TEMPLATE;
          await ensureTemplate(message, code);
          const props = Object.fromEntries(FIELDS.map(k => [k, plain(notice[k])]));
          for (const name of to) {
            const record = await message.services.sendMessage({ type: 0, name, code, props });
            // 2.x 失败时不抛错，以发送记录状态表示
            if (record === null || (record && Number(record.status) === 1)) throw new Error((record && record.error) || '邮件发送失败');
          }
        }
      });
    }
    const hook = alerting.webhook;
    const webhook = hook && hook.applicationId && findPlugin(fastify, 'webhook', m => m.services && m.services.message && typeof m.services.message.create === 'function' && m.models && m.models.endpoint);
    if (webhook) {
      list.set('webhook', {
        kind: 'webhook',
        needsRecipients: false,
        send: notice =>
          webhook.services.message.create(
            { tenantId: hook.tenantId },
            { applicationId: hook.applicationId, type: `${hook.typePrefix || 'audit.alert'}.${notice.kind}`, payload: notice },
            { idempotencyKey: `audit-${notice.id}-${notice.kind}-${notice.at}` }
          )
      });
    }
    Object.entries(options.notifiers || {}).forEach(([name, custom]) => {
      const send = typeof custom === 'function' ? custom : custom && custom.send;
      if (typeof send === 'function') list.set(name, { kind: 'custom', needsRecipients: !!(custom && custom.needsRecipients), send: (notice, to) => send(notice, to) });
    });
    return list;
  };

  const withTimeout = task => {
    let timer;
    return Promise.race([task, new Promise((r, reject) => (timer = setTimeout(() => reject(new Error('通知发送超时')), alerting.timeout || 15000)))]).finally(() => clearTimeout(timer));
  };

  const notify = (channels, notice) =>
    Promise.all(
      (channels || []).map(async ({ name, to }) => {
        const out = { at: notice.at, kind: notice.kind, channel: name, ok: true, error: null };
        try {
          const channel = available().get(name);
          if (!channel) throw new Error('通知通道不可用');
          await withTimeout(Promise.resolve().then(() => channel.send(notice, to || [])));
        } catch (err) {
          Object.assign(out, { ok: false, error: text(err && err.message, 200) || '发送失败' });
        }
        return out;
      })
    );

  return { notify, available, list: () => [...available()].map(([name, { kind, needsRecipients }]) => ({ name, kind, needsRecipients })) };
};

module.exports = { createNotifiers };
