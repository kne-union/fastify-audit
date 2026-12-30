const { sleep } = require('../utils/common');

// 条目可附带重量部分 heavy。队列满时依次丢弃普通 body、普通日志、异常 body、普通条目
const TIERS = ['critical', 'normal', 'log'];
const SHED_ORDER = ['normal', 'critical'];

const createQueue = ({
  handler,
  maxBytes,
  maxItems,
  batchSize = 500,
  batchBytes = 1024 * 1024,
  flushInterval = 1000,
  retries = 2,
  retryDelay = 300,
  backoff = false,
  breakerThreshold = 5,
  slowThreshold = 5000,
  breakerCooldown = 30000,
  onShed,
  onError
}) => {
  const queues = Object.fromEntries(TIERS.map(t => [t, []]));
  const stats = { bytes: 0, items: 0, written: 0, failed: 0, dropped: { critical: 0, normal: 0, log: 0, body: 0, bodyCritical: 0 } };
  let failures = 0;
  let openedAt = 0;
  let running = null;
  let timer = null;
  let stopping = false;

  const breakerOpen = () => openedAt > 0 && Date.now() - openedAt < breakerCooldown;

  const bodyTier = tier => (tier === 'critical' ? 'bodyCritical' : 'body');

  const shed = (tier, entry, reason, queued) => {
    if (!entry.heavy) return;
    stats.dropped[bodyTier(tier)] += 1;
    if (queued) stats.bytes -= entry.heavy;
    entry.bytes -= entry.heavy;
    entry.heavy = 0;
    onShed && onShed(entry.item, reason);
  };

  const take = tier => {
    const entry = queues[tier].shift();
    stats.bytes -= entry.bytes;
    stats.items -= 1;
    return entry;
  };

  const push = (tier, item, base = 512, heavy = 0) => {
    const entry = { item, bytes: base + heavy, heavy };
    const overflow = () => stats.bytes + entry.bytes > maxBytes;
    if (heavy && breakerOpen()) shed(tier, entry, 'breaker_open', false);
    if (tier !== 'critical' && breakerOpen()) {
      stats.dropped[tier] += 1;
      return false;
    }
    if (overflow()) {
      for (const victim of SHED_ORDER) {
        if (victim === 'critical') {
          while (overflow() && tier !== 'log' && queues.log.length) {
            take('log');
            stats.dropped.log += 1;
          }
          if (tier === 'log') break;
        }
        for (const queued of queues[victim]) {
          if (!overflow()) break;
          shed(victim, queued, 'queue_full', true);
        }
      }
      if (overflow()) shed(tier, entry, 'queue_full', false);
    }
    while (overflow() || stats.items + 1 > maxItems) {
      if (tier !== 'log' && queues.log.length) {
        take('log');
        stats.dropped.log += 1;
        continue;
      }
      if (tier !== 'critical' || !queues.normal.length) {
        stats.dropped[tier] += 1;
        return false;
      }
      const victim = take('normal');
      shed('normal', victim, 'queue_full', false);
      stats.dropped.normal += 1;
    }
    queues[tier].push(entry);
    stats.bytes += entry.bytes;
    stats.items += 1;
    if (!running && timer && (stats.items >= batchSize || stats.bytes >= batchBytes)) flush();
    return true;
  };

  const nextBatch = () => {
    const batch = [];
    let bytes = 0;
    for (const tier of TIERS) {
      while (queues[tier].length && batch.length < batchSize && (bytes < batchBytes || !batch.length)) {
        const entry = take(tier);
        if (breakerOpen() && tier !== 'critical') {
          shed(tier, entry, 'breaker_open', false);
          stats.dropped[tier] += 1;
          continue;
        }
        if (breakerOpen()) shed(tier, entry, 'breaker_open', false);
        bytes += entry.bytes;
        batch.push({ tier, ...entry });
      }
    }
    return batch;
  };

  const write = async batch => {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      try {
        await handler(batch);
        stats.written += batch.length;
        failures = Date.now() - started > slowThreshold ? failures + 1 : 0;
        if (failures >= breakerThreshold) openedAt = Date.now();
        else if (!failures) openedAt = 0;
        return true;
      } catch (err) {
        if (attempt < retries && !err.permanent && !(backoff && stopping)) {
          await sleep(backoff ? Math.min(30000, retryDelay * 2 ** attempt) : retryDelay * (attempt + 1));
          continue;
        }
        failures = openedAt ? breakerThreshold : failures + 1;
        if (failures >= breakerThreshold) openedAt = Date.now();
        stats.failed += batch.length;
        batch.forEach(entry => {
          stats.dropped[entry.tier] += 1;
        });
        onError && onError(err);
        return false;
      }
    }
  };

  const flush = () => {
    if (running) return running;
    running = (async () => {
      await null;
      try {
        while (stats.items > 0) {
          const batch = nextBatch();
          if (batch.length) await write(batch);
        }
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    push,
    flush,
    stats,
    breakerOpen,
    start() {
      if (timer) return;
      timer = setInterval(flush, flushInterval);
      timer.unref();
    },
    stop() {
      stopping = true;
      clearInterval(timer);
      timer = null;
    }
  };
};

module.exports = createQueue;
