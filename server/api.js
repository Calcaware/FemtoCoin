const fs = require('fs');
const http = require('http');
const path = require('path');
const { performance } = require('node:perf_hooks');
const Blockchain = require('../lib/chain');
const Transaction = require('../lib/transaction');
const { version: PKG_VERSION } = require('../package.json');

const DEFAULT_PORT = 4000;
const DATA_DIR = path.join(__dirname, '..', 'data');
const MAX_REQUESTS_PER_MINUTE = Number(process.env.FEMTOCHAIN_API_RATE_LIMIT || 120);
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = Number(process.env.FEMTOCHAIN_API_MAX_BODY || DEFAULT_MAX_BODY_BYTES);
const DEFAULT_HEADERS_TIMEOUT_MS = 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 5 * 1000;
const DEFAULT_CONNECTIONS_CHECK_INTERVAL_MS = 30 * 1000;
const DEFAULT_RATE_LIMIT_MAX_CLIENTS = 10000;
const DEFAULT_RATE_LIMIT_SWEEP_MS = 30 * 1000;
const DEFAULT_HEALTH_TTL_MS = 1000;
const DEFAULT_HEALTH_HISTORY_SIZE = 20;
const DEFAULT_MIN_FREE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MIN_FREE_INODES = 1000;
const DEFAULT_MAX_WRITE_MS = 100;

// A high resolution clock keeps a short probe write measurable. Tests can pass
// their own clock to sample a known latency without waiting on the filesystem.
function monotonicMs() {
  return performance.now();
}

// Coerces a configured value into a positive whole number, falling back to a
// safe default when the value is missing or invalid.
function resolvePositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// Coerces a configured byte count or duration into a whole non-negative number.
// Zero is meaningful for both, so it is preserved instead of replaced. An empty
// environment variable is not zero though, it is a missing setting. Number('')
// would silently disable a threshold, so treat blanks as missing instead.
function resolveNonNegativeInt(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

// Coerces a configured duration into a whole number of milliseconds. Zero is a
// valid value here and means "no caching", so the caller revalidates every time.
function resolveDuration(value, fallback) {
  return resolveNonNegativeInt(value, fallback);
}

// A chain that validates but cannot persist its next block is not ready, so a
// failing chain check or a failing storage check both count as an unhealthy
// verdict for the health cache.
function isUnhealthyVerdict(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.chainValid === false) return true;
  return Boolean(value.storage && value.storage.writable === false);
}

// Per-client rate limit buckets in a fixed window. The store is bounded: stale
// buckets are swept once their window has passed and, when the cap is hit, the
// least recently used client is dropped. Without both bounds a large or spoofed
// address space could grow the map forever and exhaust memory.
function createRateLimiter(options = {}) {
  const windowMs = resolvePositiveInt(options.windowMs, RATE_LIMIT_WINDOW_MS);
  const maxClients = resolvePositiveInt(options.maxClients, DEFAULT_RATE_LIMIT_MAX_CLIENTS);
  const sweepIntervalMs = resolvePositiveInt(options.sweepIntervalMs, DEFAULT_RATE_LIMIT_SWEEP_MS);
  const store = new Map();
  let lastSweepAt = 0;

  function sweep(now) {
    for (const [client, bucket] of store) {
      if (now - bucket.start > windowMs) store.delete(client);
    }
    lastSweepAt = now;
  }

  // Records one request for a client and reports whether it is over the limit.
  function check(client, limit, now = Date.now()) {
    // Sweeping is throttled so a burst of requests cannot turn every call into
    // a full scan of the store. Memory stays bounded by maxClients regardless.
    if (now - lastSweepAt >= sweepIntervalMs) sweep(now);

    let bucket = store.get(client);
    if (bucket && now - bucket.start > windowMs) bucket = null;

    if (bucket) {
      // Re-insert so insertion order doubles as least-recently-used order.
      store.delete(client);
    } else {
      bucket = { count: 0, start: now };
    }

    bucket.count += 1;
    store.set(client, bucket);

    while (store.size > maxClients) {
      store.delete(store.keys().next().value);
    }

    return bucket.count > limit;
  }

  return {
    check,
    get size() { return store.size; },
    get maxClients() { return maxClients; }
  };
}

// Each resource warning keeps a current run, the worst run seen, a total count,
// and the wall clock bounds of the episode. The timestamps let monitoring tell
// an ongoing outage from a series of short dips without multiplying refresh
// counts by the refresh interval.
function createStreak() {
  return {
    current: 0,
    longest: 0,
    total: 0,
    episodes: 0,
    startedAt: null,
    endedAt: null,
    lastDurationMs: null,
    longestDurationMs: null
  };
}

// A refresh only updates a streak when the underlying sample exists. A missing
// reading must not extend the run, but it must not prove the pressure ended
// either, so the run is left untouched until the next real sample arrives. An
// episode starts on the first warned sample and ends on the first healthy one,
// which is why a gap in the middle does not split one episode into two.
function recordStreak(streak, warned, sampled, now = Date.now()) {
  if (!sampled) return;
  if (warned) {
    if (streak.current === 0) {
      streak.startedAt = now;
      streak.endedAt = null;
      streak.episodes += 1;
    }
    streak.current += 1;
    streak.total += 1;
    if (streak.current > streak.longest) streak.longest = streak.current;
    return;
  }
  if (streak.current === 0) return;
  streak.current = 0;
  streak.endedAt = now;
  if (streak.startedAt !== null) {
    const duration = Math.max(0, now - streak.startedAt);
    streak.lastDurationMs = duration;
    if (streak.longestDurationMs === null || duration > streak.longestDurationMs) {
      streak.longestDurationMs = duration;
    }
  }
}

// Reports how long the current episode has lasted, or how long the most recent
// one lasted after it ends. Clamping keeps an out-of-order caller clock from
// producing a negative duration.
function streakEpisodeDurationMs(streak, now) {
  if (streak.startedAt === null) return null;
  if (streak.current > 0) return Math.max(0, now - streak.startedAt);
  return streak.lastDurationMs;
}

// Health probes are cheap to send but expensive to answer: the readiness check
// walks every block of the chain. This keeps the chain-derived part of the
// verdict fresh on a timer so probes only ever read the last result and request
// latency does not grow with chain length. Per-request fields such as uptime
// and timestamp are still produced fresh by the caller. Consecutive resource
// warnings are counted here as well, because one slow write or one low space
// reading says little about the volume while a run of them points to sustained
// degradation.
function createHealthCache(options = {}) {
  const ttlMs = resolveDuration(options.ttlMs, DEFAULT_HEALTH_TTL_MS);
  const historySize = resolvePositiveInt(options.historySize, DEFAULT_HEALTH_HISTORY_SIZE);
  let producer = typeof options.compute === 'function' ? options.compute : null;
  let entry = null;
  let validations = 0;
  let failures = 0;
  const slowWriteStreak = createStreak();
  const lowSpaceStreak = createStreak();
  const lowInodeStreak = createStreak();
  let lastRefreshAt = null;
  let lastRefreshDurationMs = null;
  let lastSuccessAt = null;
  let lastFailureAt = null;
  let lastStatus = null;
  let lastTransitionAt = null;
  let currentRunLength = 0;
  let healthyTransitions = 0;
  let unhealthyTransitions = 0;
  // A bounded, oldest-first record of recent refresh outcomes. The last verdict
  // alone cannot show flapping: one failed refresh followed by a success would
  // otherwise disappear without a trace.
  const history = [];
  let timer = null;

  // Runs one validation and stores the result. A producer that throws is
  // recorded as an unhealthy chain instead of taking the timer down with it.
  // The duration is measured against the real clock so a caller-supplied
  // timestamp cannot turn it negative.
  function compute(now = Date.now()) {
    if (!producer) return null;
    const startedAt = Date.now();
    let value;
    let ok = true;
    try {
      value = producer();
    } catch (_) {
      value = { chainValid: false, blocks: 0, latestHash: null };
      ok = false;
    }
    // A producer that throws or returns an unhealthy verdict also counts as a
    // failed refresh, so readiness flaps are visible without waiting for a
    // throw. Storage that cannot be written makes the node unhealthy even when
    // the chain itself still validates.
    if (isUnhealthyVerdict(value)) ok = false;

    // Only real samples continue or clear a streak. A producer that throws or
    // omits storage gives no evidence either way, so a run survives the gap
    // instead of being reported as resolved.
    const storage = value && typeof value === 'object' ? value.storage : null;
    recordStreak(slowWriteStreak, storage && storage.slowWrite === true,
      Boolean(storage && typeof storage.slowWrite === 'boolean'), now);
    recordStreak(lowSpaceStreak, storage && storage.lowSpace === true,
      Boolean(storage && typeof storage.lowSpace === 'boolean' &&
        Number.isFinite(storage.freeBytes)), now);
    recordStreak(lowInodeStreak, storage && storage.lowInodes === true,
      Boolean(storage && typeof storage.lowInodes === 'boolean' &&
        Number.isFinite(storage.freeInodes)), now);

    lastRefreshDurationMs = Math.max(0, Date.now() - startedAt);
    lastRefreshAt = now;
    entry = { value, at: now };
    validations += 1;
    if (ok) {
      lastSuccessAt = now;
    } else {
      failures += 1;
      lastFailureAt = now;
    }

    const status = ok ? 'healthy' : 'unhealthy';
    if (lastStatus === null) {
      currentRunLength = 1;
    } else if (status === lastStatus) {
      currentRunLength += 1;
    } else {
      lastTransitionAt = now;
      currentRunLength = 1;
      if (status === 'healthy') healthyTransitions += 1;
      else unhealthyTransitions += 1;
    }
    lastStatus = status;

    history.push({ at: now, ok });
    while (history.length > historySize) history.shift();
    return value;
  }

  // Starts the background refresh. The first verdict is computed immediately
  // so a probe arriving before the first tick still gets a real answer. A TTL
  // of zero disables the timer and keeps the on-demand behavior.
  function start(computeFn) {
    if (typeof computeFn === 'function') producer = computeFn;
    if (ttlMs === 0 || timer || !producer) return;
    compute();
    timer = setInterval(() => compute(), ttlMs);
    // The refresh timer should not keep the process alive on its own.
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  // Returns the last known verdict. With caching disabled the chain is
  // validated on demand instead, which is what a TTL of zero asks for.
  function read(now = Date.now()) {
    if (ttlMs === 0) return compute(now);
    if (entry) return entry.value;
    return compute(now);
  }

  // Drops the cached verdict. When a producer is available the verdict is
  // revalidated immediately so a caller that resets after a state change does
  // not serve a stale answer or move the work onto the next probe.
  function reset() {
    entry = null;
    if (ttlMs > 0 && producer) compute();
  }

  // Describes how fresh the cached verdict is. ageMs grows past ttlMs when the
  // refresh timer stalls, which is what makes a slow or wedged refresh visible
  // to monitoring instead of looking like a healthy but frozen answer. The
  // supplied clock is used for the age so callers can reason in one time base.
  function snapshot(now = Date.now()) {
    const ageMs = entry ? Math.max(0, now - entry.at) : null;
    const recentFailures = history.reduce((count, item) => count + (item.ok ? 0 : 1), 0);
    return {
      ttlMs,
      ageMs,
      lastRefreshAt,
      lastRefreshDurationMs,
      lastSuccessAt,
      lastFailureAt,
      lastRefreshFailed: history.length > 0 ? !history[history.length - 1].ok : null,
      status: lastStatus,
      lastTransitionAt,
      currentRunLength,
      healthyTransitions,
      unhealthyTransitions,
      transitions: healthyTransitions + unhealthyTransitions,
      slowWriteStreak: slowWriteStreak.current,
      longestSlowWriteStreak: slowWriteStreak.longest,
      slowWrites: slowWriteStreak.total,
      slowWriteEpisodes: slowWriteStreak.episodes,
      slowWriteEpisodeStartedAt: slowWriteStreak.startedAt,
      slowWriteEpisodeEndedAt: slowWriteStreak.endedAt,
      slowWriteEpisodeDurationMs: streakEpisodeDurationMs(slowWriteStreak, now),
      longestSlowWriteEpisodeDurationMs: slowWriteStreak.longestDurationMs,
      lowSpaceStreak: lowSpaceStreak.current,
      longestLowSpaceStreak: lowSpaceStreak.longest,
      lowSpaceWarnings: lowSpaceStreak.total,
      lowSpaceEpisodes: lowSpaceStreak.episodes,
      lowSpaceEpisodeStartedAt: lowSpaceStreak.startedAt,
      lowSpaceEpisodeEndedAt: lowSpaceStreak.endedAt,
      lowSpaceEpisodeDurationMs: streakEpisodeDurationMs(lowSpaceStreak, now),
      longestLowSpaceEpisodeDurationMs: lowSpaceStreak.longestDurationMs,
      lowInodeStreak: lowInodeStreak.current,
      longestLowInodeStreak: lowInodeStreak.longest,
      lowInodeWarnings: lowInodeStreak.total,
      lowInodeEpisodes: lowInodeStreak.episodes,
      lowInodeEpisodeStartedAt: lowInodeStreak.startedAt,
      lowInodeEpisodeEndedAt: lowInodeStreak.endedAt,
      lowInodeEpisodeDurationMs: streakEpisodeDurationMs(lowInodeStreak, now),
      longestLowInodeEpisodeDurationMs: lowInodeStreak.longestDurationMs,
      validations,
      failures,
      recentFailures,
      recentSamples: history.length,
      historySize,
      running: timer !== null
    };
  }

  return {
    start,
    stop,
    read,
    reset,
    snapshot,
    get ttlMs() { return ttlMs; },
    get validations() { return validations; },
    get failures() { return failures; },
    get running() { return timer !== null; }
  };
}

// Trust only exact local hostnames. A plain prefix match would also accept
// lookalike hosts such as http://localhost.attacker.example.
function isLocalOrigin(origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
}

function getCorsOrigin(req) {
  const configured = (process.env.FEMTOCHAIN_CORS_ORIGIN || '').trim();
  const allowed = configured ? configured.split(',').map(entry => entry.trim()).filter(Boolean) : [];
  const origin = req.headers.origin;

  if (allowed.length > 0) {
    if (!origin) return allowed[0];
    // Echoing back only an exact match keeps the header valid; anything else
    // gets an opaque origin so the browser rejects the response.
    return allowed.includes(origin) ? origin : 'null';
  }

  if (!origin) return '*';
  return isLocalOrigin(origin) ? origin : 'null';
}

function getAuthToken() {
  return process.env.FEMTOCHAIN_API_TOKEN || '';
}

function enforceRateLimit(req, res, limit, limiter) {
  const maxRequests = Number(limit ?? MAX_REQUESTS_PER_MINUTE);
  if (!Number.isFinite(maxRequests) || maxRequests <= 0) return false;

  const ip = req.socket.remoteAddress || 'unknown';
  const overLimit = limiter.check(ip, maxRequests);
  if (overLimit) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }) + '\n');
    return true;
  }

  return false;
}

function enforceAuth(req, res, expectedToken) {
  if (!expectedToken) return false;

  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (token !== expectedToken) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }) + '\n');
    return true;
  }

  return false;
}

// Coerces a configured timeout into a positive finite number of milliseconds,
// falling back to a safe default when the value is missing or invalid.
function resolveTimeout(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Sets per-socket HTTP timeouts so slow or stalled clients cannot keep
// connections open indefinitely and exhaust the server (slowloris-style).
function applyServerTimeouts(server, timeouts = {}) {
  const keepAliveTimeout = resolveTimeout(timeouts.keepAliveTimeout, DEFAULT_KEEPALIVE_TIMEOUT_MS);
  const headersTimeout = resolveTimeout(timeouts.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS);
  const requestTimeout = resolveTimeout(timeouts.requestTimeout, DEFAULT_REQUEST_TIMEOUT_MS);

  server.keepAliveTimeout = keepAliveTimeout;
  // Node requires headersTimeout to be larger than keepAliveTimeout so idle
  // keep-alive sockets are not torn down before the next request headers.
  server.headersTimeout = Math.max(headersTimeout, keepAliveTimeout + 1000);
  server.requestTimeout = Math.max(requestTimeout, server.headersTimeout);

  // Node only evaluates the header/request deadlines on this interval, so keep
  // it no larger than the smallest timeout for timely enforcement.
  const checkInterval = resolveTimeout(
    timeouts.connectionsCheckingInterval,
    DEFAULT_CONNECTIONS_CHECK_INTERVAL_MS
  );
  server.connectionsCheckingInterval = Math.min(checkInterval, server.headersTimeout);
  return server;
}

function start(port, dataDir, options = {}) {
  const chain = new Blockchain(dataDir);
  const apiToken = options.apiToken || process.env.FEMTOCHAIN_API_TOKEN || '';
  const rateLimit = options.rateLimit ?? Number(process.env.FEMTOCHAIN_API_RATE_LIMIT || 120);
  const maxBodyBytes = options.maxBodyBytes || MAX_BODY_BYTES;
  const rateLimiter = createRateLimiter({
    maxClients:
      options.rateLimitMaxClients ?? process.env.FEMTOCHAIN_API_RATE_LIMIT_MAX_CLIENTS,
    windowMs: options.rateLimitWindowMs
  });
  const minFreeBytes = options.minFreeBytes ?? process.env.FEMTOCHAIN_API_MIN_FREE_BYTES;
  const minFreeInodes = options.minFreeInodes ?? process.env.FEMTOCHAIN_API_MIN_FREE_INODES;
  const maxWriteMs = options.maxWriteMs ?? process.env.FEMTOCHAIN_API_MAX_WRITE_MS;
  const healthCache = createHealthCache({
    ttlMs: options.healthTtl ?? process.env.FEMTOCHAIN_API_HEALTH_TTL,
    compute: () => readChainState(chain, {
      minFreeBytes, minFreeInodes, maxWriteMs, statfs: options.statfs, clock: options.clock
    })
  });
  const server = http.createServer((req, res) =>
    handle(req, res, { chain, port, apiToken, rateLimit, maxBodyBytes, rateLimiter, healthCache }));
  // Exposed for introspection and tests; the limiter stores its buckets per
  // server and the health cache holds this server's cached readiness verdict.
  server.rateLimiter = rateLimiter;
  server.healthCache = healthCache;
  // Refresh the readiness verdict off the request path. Stopping the timer on
  // close keeps a short-lived server (and the tests) from leaving it behind.
  healthCache.start();
  server.on('close', () => healthCache.stop());
  applyServerTimeouts(server, {
    headersTimeout: options.headersTimeout ?? process.env.FEMTOCHAIN_API_HEADERS_TIMEOUT,
    requestTimeout: options.requestTimeout ?? process.env.FEMTOCHAIN_API_REQUEST_TIMEOUT,
    keepAliveTimeout: options.keepAliveTimeout ?? process.env.FEMTOCHAIN_API_KEEPALIVE_TIMEOUT,
    connectionsCheckingInterval:
      options.connectionsCheckingInterval ?? process.env.FEMTOCHAIN_API_CONNECTIONS_CHECK_INTERVAL
  });
  server.listen(port, () => {
    console.log(`FemtoChain API on http://localhost:${port}`);
  });
  return server;
}

function handle(req, res, context) {
  const {
    chain, port, apiToken, rateLimit,
    maxBodyBytes = MAX_BODY_BYTES, rateLimiter, healthCache
  } = context;
  const origin = getCorsOrigin(req);
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${port}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // Health checks are intentionally unauthenticated and exempt from rate
  // limiting so load balancers and monitoring probes can always reach them.
  if ((path === '/health' || path === '/api/health') && req.method === 'GET') {
    return sendHealth(res, chain, healthCache);
  }

  const configuredToken = apiToken || getAuthToken();
  if (configuredToken) {
    const authBlocked = enforceAuth(req, res, configuredToken);
    if (authBlocked) return;
  }

  const currentLimit = Number(rateLimit ?? MAX_REQUESTS_PER_MINUTE);
  if (Number.isFinite(currentLimit) && currentLimit > 0 &&
      enforceRateLimit(req, res, currentLimit, rateLimiter)) {
    return;
  }

  try {
    if (path === '/api/info' && req.method === 'GET') {
      return json(res, getInfo(chain));
    }
    if (path === '/api/balance' && req.method === 'GET') {
      const address = url.searchParams.get('address');
      if (!address) return error(res, 400, 'Missing address');
      return json(res, { address, balance: chain.getBalance(address) });
    }
    if (path.startsWith('/api/balance/') && req.method === 'GET') {
      const address = path.slice('/api/balance/'.length);
      return json(res, { address, balance: chain.getBalance(address) });
    }
    if (path === '/api/blocks' && req.method === 'GET') {
      const limit = Math.min(parseInt(url.searchParams.get('limit')) || 20, 100);
      const offset = parseInt(url.searchParams.get('offset')) || 0;
      return json(res, getBlocks(chain, limit, offset));
    }
    if (path.startsWith('/api/blocks/') && req.method === 'GET') {
      const idx = parseInt(path.slice('/api/blocks/'.length));
      if (isNaN(idx)) return error(res, 400, 'Invalid index');
      const block = chain.chain[idx];
      if (!block) return error(res, 404, 'Block not found');
      return json(res, blockJSON(block));
    }
    if (path === '/api/mempool' && req.method === 'GET') {
      return json(res, { count: 0, note: 'Mempool only available on a live node' });
    }
    if (path === '/api/peers' && req.method === 'GET') {
      return json(res, { peers: [], note: 'Peers only available on a live node' });
    }
    if (path === '/api/tx/decode' && req.method === 'POST') {
      return readBody(req, res, maxBodyBytes, (body) => {
        try {
          const tx = Transaction.decode(body.base64);
          return json(res, {
            from: tx.from, to: tx.to, amount: tx.amount, fee: tx.fee,
            hash: tx.hash(), publicKey: tx.publicKey, signature: tx.signature,
            isCoinbase: tx.isCoinbase(), isValid: tx.isValid()
          });
        } catch (e) {
          return error(res, 400, 'Invalid transaction: ' + e.message);
        }
      });
    }
    return error(res, 404, 'Not found');
  } catch (e) {
    return error(res, 500, e.message);
  }
}

function bigintReplacer(key, value) {
  if (typeof value === 'bigint') return value.toString();
  return value;
}

// Reports the headroom available to the process on the volume holding the data
// directory. A full volume usually fails the writability probe only once there
// is nothing left, so this is sampled on the same refresh to show the trend
// before writes start failing. Bytes and inode counts are read separately so a
// platform that reports blocks but not inodes (Windows returns zeroes for
// files) still reports free space. Platforms without statfs, or a statfs
// failure, leave the affected values null without changing the writability
// verdict.
function readFilesystemStats(dataDir, statfs = fs.statfsSync) {
  const result = { freeBytes: null, freeInodes: null, error: null, inodeError: null };
  if (typeof statfs !== 'function') {
    result.error = 'statfs unavailable';
    result.inodeError = 'statfs unavailable';
    return result;
  }

  let stats;
  try {
    stats = statfs(dataDir);
  } catch (e) {
    const reason = e.code || e.message;
    result.error = reason;
    result.inodeError = reason;
    return result;
  }
  if (!stats || typeof stats !== 'object') {
    result.error = 'statfs returned no stats';
    result.inodeError = result.error;
    return result;
  }

  const blockSize = Number(stats.bsize);
  const availableBlocks = Number(stats.bavail);
  if (!Number.isFinite(blockSize) || !Number.isFinite(availableBlocks)) {
    result.error = 'statfs returned no block counts';
  } else {
    result.freeBytes = Math.max(0, blockSize * availableBlocks);
  }

  // A total inode count of zero means the filesystem does not expose inode
  // usage, which is common on Windows. Treat that as unknown instead of
  // reporting an exhausted volume.
  const totalInodes = Number(stats.files);
  const freeInodes = Number(stats.ffree);
  if (!Number.isFinite(totalInodes) || !Number.isFinite(freeInodes) ||
      totalInodes <= 0 || freeInodes < 0) {
    result.inodeError = 'statfs returned no inode counts';
  } else {
    result.freeInodes = Math.max(0, Math.floor(freeInodes));
  }

  return result;
}

// Proves the chain data directory can still accept writes. A directory that
// exists but is mounted read-only, owned by another user, or out of space can
// pass a permissions check yet fail on the next block append, so this writes
// and removes a tiny probe file instead. The probe is removed on both paths so
// a failing volume is not filled by the health check itself. The write is
// timed on every refresh, because a volume that still accepts writes can be
// too slow for timely block appends. Free space, free inodes, and write latency
// are reported alongside the verdict; crossing a threshold is a warning, not a
// failed readiness check, so orchestrators do not restart a node over resource
// pressure that it can still work through. A volume can run out of inodes while
// plenty of bytes remain, which is why both are sampled.
function checkStorageWritable(dataDir, options = {}) {
  const minFreeBytes = resolveNonNegativeInt(options.minFreeBytes, DEFAULT_MIN_FREE_BYTES);
  const minFreeInodes = resolveNonNegativeInt(options.minFreeInodes, DEFAULT_MIN_FREE_INODES);
  const maxWriteMs = resolveNonNegativeInt(options.maxWriteMs, DEFAULT_MAX_WRITE_MS);
  const clock = typeof options.clock === 'function' ? options.clock : monotonicMs;
  const result = {
    writable: false,
    path: dataDir || null,
    error: null,
    writeDurationMs: null,
    maxWriteMs,
    slowWrite: false,
    freeBytes: null,
    minFreeBytes,
    lowSpace: false,
    freeBytesError: null,
    freeInodes: null,
    minFreeInodes,
    lowInodes: false,
    inodeError: null
  };
  if (!dataDir) {
    result.error = 'No data directory configured';
    return result;
  }

  let probePath = null;
  let writeStartedAt = null;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const stats = readFilesystemStats(dataDir, options.statfs);
    result.freeBytes = stats.freeBytes;
    result.freeBytesError = stats.error;
    result.lowSpace = stats.freeBytes !== null && stats.freeBytes < minFreeBytes;
    result.freeInodes = stats.freeInodes;
    result.inodeError = stats.inodeError;
    result.lowInodes = stats.freeInodes !== null && stats.freeInodes < minFreeInodes;
    probePath = path.join(dataDir, `.femtochain-health-${process.pid}.tmp`);
    writeStartedAt = clock();
    fs.writeFileSync(probePath, 'ok');
    result.writeDurationMs = Math.max(0, clock() - writeStartedAt);
    writeStartedAt = null;
    result.slowWrite = maxWriteMs > 0 && result.writeDurationMs > maxWriteMs;
    fs.unlinkSync(probePath);
    result.writable = true;
  } catch (e) {
    // A failed write still has a useful duration. It tells monitoring whether
    // the volume rejected the write quickly or stalled before failing.
    if (writeStartedAt !== null) {
      result.writeDurationMs = Math.max(0, clock() - writeStartedAt);
    }
    result.error = e.code || e.message;
    if (probePath) {
      try {
        fs.unlinkSync(probePath);
      } catch (_) {
        // The probe may never have been created, which is expected here.
      }
    }
  }
  return result;
}

// Collects the chain-derived part of the readiness verdict. This is the
// expensive half, so callers route it through the health cache.
function readChainState(chain, options = {}) {
  let chainValid = false;
  let blocks = 0;
  let latestHash = null;
  try {
    chainValid = chain.isValid();
    blocks = chain.getBlockCount();
    const latest = chain.getLatestBlock();
    latestHash = latest ? latest.hash : null;
  } catch (_) {
    chainValid = false;
  }
  const storage = checkStorageWritable(chain.dataDir, options);
  return { chainValid, blocks, latestHash, storage };
}

// Lightweight liveness/readiness probe. Returns 200 when the node's chain is
// valid and its data directory is writable, and 503 otherwise, so orchestrators
// can restart unhealthy nodes. The chain-derived half of the answer comes from
// the background cache, so a probe never pays for a full chain walk. Cache
// freshness is reported next to the verdict so a stalled refresh shows up as a
// growing age.
function sendHealth(res, chain, healthCache) {
  const state = (healthCache && healthCache.read()) || readChainState(chain);
  const freshness = healthCache ? healthCache.snapshot() : null;
  const storage = state.storage || {
    writable: false,
    path: chain.dataDir || null,
    error: 'Storage state unavailable',
    writeDurationMs: null,
    maxWriteMs: null,
    slowWrite: false,
    freeBytes: null,
    minFreeBytes: null,
    lowSpace: false,
    freeBytesError: null,
    freeInodes: null,
    minFreeInodes: null,
    lowInodes: false,
    inodeError: null
  };
  const healthy = state.chainValid && storage.writable;

  const body = {
    status: healthy ? 'ok' : 'unhealthy',
    uptime: Math.floor(process.uptime()),
    timestamp: Date.now(),
    blocks: state.blocks,
    chainValid: state.chainValid,
    storage,
    latestBlock: state.latestHash,
    version: PKG_VERSION || null
  };
  if (freshness) body.healthCache = freshness;

  res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, bigintReplacer, 2) + '\n');
}

function json(res, data) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data, bigintReplacer, 2) + '\n');
}

function error(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }) + '\n');
}

// Buffers a request body up to a fixed maximum size. Oversized bodies are
// rejected with 413 and are not accumulated in memory, preventing a single
// large POST from exhausting the node's memory.
function readBody(req, res, maxBytes = MAX_BODY_BYTES, cb) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    error(res, 413, 'Payload too large');
    req.resume();
    return;
  }

  let body = '';
  let size = 0;
  let finished = false;

  req.on('data', (chunk) => {
    if (finished) return;
    size += chunk.length;
    if (size > maxBytes) {
      finished = true;
      body = '';
      error(res, 413, 'Payload too large');
      return;
    }
    body += chunk;
  });
  req.on('end', () => {
    if (finished) return;
    finished = true;
    try { cb(JSON.parse(body)); }
    catch (e) { error(res, 400, 'Invalid JSON'); }
  });
  req.on('error', () => {
    if (finished) return;
    finished = true;
    error(res, 400, 'Request error');
  });
}

function getInfo(chain) {
  const latest = chain.getLatestBlock();
  return {
    blocks: chain.getBlockCount(),
    supply: chain.getSupply(),
    difficulty: chain.getDifficulty(),
    reward: chain.getBlockReward(),
    latestBlock: {
      index: latest.index,
      hash: latest.hash,
      timestamp: latest.timestamp,
      transactions: latest.transactions.length
    },
    valid: chain.isValid()
  };
}

function getBlocks(chain, limit, offset) {
  const total = chain.chain.length;
  const slice = chain.chain.slice(offset, offset + limit).map(b => blockSummary(b));
  return { blocks: slice, total, offset, limit };
}

function blockSummary(block) {
  const coinbase = block.transactions[0];
  return {
    index: block.index,
    hash: block.hash,
    timestamp: block.timestamp,
    difficulty: block.difficulty,
    txCount: block.transactions.length,
    reward: coinbase ? coinbase.amount : 0n
  };
}

function blockJSON(block) {
  return {
    index: block.index,
    timestamp: block.timestamp,
    hash: block.hash,
    previousHash: block.previousHash,
    difficulty: block.difficulty,
    nonce: block.nonce,
    transactions: block.transactions.map(tx => ({
      from: tx.from,
      to: tx.to,
      amount: tx.amount,
      fee: tx.fee,
      hash: tx.hash(),
      isCoinbase: tx.isCoinbase(),
      signature: tx.signature
    }))
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let port = DEFAULT_PORT;
  let dataDir = DATA_DIR;
  let apiToken = process.env.FEMTOCHAIN_API_TOKEN || '';
  let rateLimit = Number(process.env.FEMTOCHAIN_API_RATE_LIMIT || 120);
  let rateLimitMaxClients = process.env.FEMTOCHAIN_API_RATE_LIMIT_MAX_CLIENTS;
  let maxBodyBytes = Number(process.env.FEMTOCHAIN_API_MAX_BODY || DEFAULT_MAX_BODY_BYTES);
  let headersTimeout = process.env.FEMTOCHAIN_API_HEADERS_TIMEOUT;
  let requestTimeout = process.env.FEMTOCHAIN_API_REQUEST_TIMEOUT;
  let keepAliveTimeout = process.env.FEMTOCHAIN_API_KEEPALIVE_TIMEOUT;
  let connectionsCheckingInterval = process.env.FEMTOCHAIN_API_CONNECTIONS_CHECK_INTERVAL;
  let healthTtl = process.env.FEMTOCHAIN_API_HEALTH_TTL;
  let minFreeBytes = process.env.FEMTOCHAIN_API_MIN_FREE_BYTES;
  let minFreeInodes = process.env.FEMTOCHAIN_API_MIN_FREE_INODES;
  let maxWriteMs = process.env.FEMTOCHAIN_API_MAX_WRITE_MS;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' || args[i] === '-p') port = parseInt(args[++i]);
    else if (args[i] === '--data-dir' || args[i] === '-d') dataDir = args[++i];
    else if (args[i] === '--auth-token' || args[i] === '-t') apiToken = args[++i];
    else if (args[i] === '--rate-limit' || args[i] === '-r') rateLimit = parseInt(args[++i]);
    else if (args[i] === '--rate-limit-clients') rateLimitMaxClients = parseInt(args[++i]);
    else if (args[i] === '--max-body' || args[i] === '-b') maxBodyBytes = parseInt(args[++i]);
    else if (args[i] === '--headers-timeout') headersTimeout = parseInt(args[++i]);
    else if (args[i] === '--request-timeout') requestTimeout = parseInt(args[++i]);
    else if (args[i] === '--keepalive-timeout') keepAliveTimeout = parseInt(args[++i]);
    else if (args[i] === '--check-interval') connectionsCheckingInterval = parseInt(args[++i]);
    else if (args[i] === '--health-ttl') healthTtl = parseInt(args[++i]);
    else if (args[i] === '--min-free-bytes') minFreeBytes = parseInt(args[++i]);
    else if (args[i] === '--min-free-inodes') minFreeInodes = parseInt(args[++i]);
    else if (args[i] === '--max-write-ms') maxWriteMs = parseInt(args[++i]);
  }

  start(port, dataDir, {
    apiToken, rateLimit, rateLimitMaxClients, maxBodyBytes,
    headersTimeout, requestTimeout, keepAliveTimeout, connectionsCheckingInterval,
    healthTtl, minFreeBytes, minFreeInodes, maxWriteMs
  });
}

module.exports = {
  start,
  applyServerTimeouts,
  createRateLimiter,
  createHealthCache,
  checkStorageWritable
};
