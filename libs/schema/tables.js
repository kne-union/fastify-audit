// 列类型：s 文本 n 整数 f 浮点 b 布尔 j JSON(文本)
const cols = spec => {
  const result = { id: 's' };
  Object.entries(spec).forEach(([type, names]) =>
    names
      .split(/\s+/)
      .filter(Boolean)
      .forEach(name => (result[name] = type))
  );
  return result;
};

const merge = (...list) => Object.assign({}, ...list);

const common = cols({
  s: 'eventId app env release instanceId tenantId actorType actorId sessionId traceId bizId',
  n: 'occurredAt receivedAt'
});
const device = 'browser os deviceType country province city';
const utm = 'utmSource utmMedium utmCampaign';

// 按时间分段的表
const segmented = {
  event: {
    code: 'e',
    columns: merge(common, cols({ s: `visitorId type name level errorType message pageUrl route referrer ${device} ${utm}`, j: 'payload' })),
    indexes: ['occurredAt', 'sessionId', 'traceId', 'actorId', 'visitorId', 'bizId', 'name']
  },
  api_call: {
    code: 'c',
    columns: merge(common, cols({ s: `direction method route path bizCode outcome ip ua ${device} bodyState bodyReason`, n: 'statusCode durationMs requestSize responseSize bodyExpiresAt', b: 'slow' })),
    indexes: ['occurredAt', 'sessionId', 'traceId', 'actorId', 'bizId', 'route', 'outcome']
  },
  api_body: {
    code: 'b',
    columns: cols({ s: 'app traceId sessionId actorId objectId data state', n: 'occurredAt bytes' }),
    indexes: ['actorId']
  }
};

// 固定表，由 libs/models 注册为 Sequelize 模型
const fixed = {
  action: {
    columns: merge(common, cols({ s: 'action targetType targetId result ip ua', n: 'count', j: 'changes payload' })),
    indexes: ['occurredAt', 'sessionId', 'traceId', 'actorId', 'bizId', 'action']
  },
  session: {
    columns: cols({
      s: `sessionId visitorId app env release actorType actorId tenantId bizId label entryRoute exitRoute referrer ${utm} ip ua ${device} browserVersion osVersion isp`,
      n: 'startedAt lastSeenAt lastActiveAt firstSeenAt pvCount durationMs',
      b: 'conflicted',
      j: 'identities'
    }),
    indexes: ['startedAt', 'lastSeenAt', 'visitorId', 'actorId', 'bizId']
  },
  rollup: {
    columns: cols({ s: 'app env metric dim', n: 'bucket value' }),
    indexes: ['metric', 'bucket']
  },
  segment: {
    columns: cols({ s: 'kind category dropReason', n: 'startAt endAt droppedAt bytes' }),
    indexes: ['kind']
  },
  object: {
    columns: cols({ s: 'provider objectKey kind status', n: 'bytes createdAt expiresAt attempts nextRetryAt' }),
    indexes: ['expiresAt']
  },
  setting: {
    columns: cols({ j: 'value', n: 'updatedAt' }),
    indexes: []
  },
  lease: {
    columns: cols({ s: 'owner', n: 'expiresAt' }),
    indexes: []
  },
  application: {
    columns: cols({ s: 'title env clientKey', n: 'rateLimit quotaMB createdAt', b: 'enabled', j: 'allowedOrigins' }),
    indexes: ['clientKey']
  },
  credential: {
    columns: cols({ s: 'app keyHash hint', n: 'createdAt lastUsedAt' }),
    indexes: ['keyHash']
  },
  reporter: {
    columns: cols({ s: 'app instanceId release', n: 'lastSeenAt', j: 'health' }),
    indexes: ['app']
  },
  segment_usage: {
    columns: cols({ s: 'segmentId app', n: 'bytes' }),
    indexes: ['segmentId']
  },
  job: {
    columns: cols({ s: 'type status', n: 'createdAt', j: 'params' }),
    indexes: []
  }
};

const snake = name => name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);

const defineModel =
  (kind, comment) =>
  ({ DataTypes }) => {
    const types = { s: DataTypes.TEXT, n: DataTypes.BIGINT, f: DataTypes.DOUBLE, b: DataTypes.INTEGER, j: DataTypes.TEXT };
    const { columns, indexes } = fixed[kind];
    const model = {};
    Object.entries(columns).forEach(([name, type]) => {
      model[name] = name === 'id' ? { type: DataTypes.STRING(128), primaryKey: true } : { type: types[type] };
    });
    return {
      name: kind.replace(/_(\w)/g, (_, c) => c.toUpperCase()),
      model,
      // 审计数据一律物理删除
      options: { comment, paranoid: false, timestamps: false, indexes: indexes.map(field => ({ fields: [snake(field)] })) }
    };
  };

module.exports = { segmented, fixed, snake, defineModel };
