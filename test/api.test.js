const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { start, applyServerTimeouts, createRateLimiter, createHealthCache, checkStorageWritable } = require('../server/api');
const crypto = require('../lib/crypto');
const { COIN } = require('../lib/unit');

function tempDir() {
  return path.join('/tmp', 'api-test-' + Date.now() + '-' + Math.random().toString(36).slice(2));
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
  });
}

function post(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// Performs a request and reports the CORS origin the server answered with,
// which is what browser clients use to decide whether a response is readable.
function getOrigin(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve({
        status: res.statusCode,
        allowOrigin: res.headers['access-control-allow-origin']
      }));
    });
    req.on('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

// Starts a server on an ephemeral port and resolves once it is accepting
// connections, so tests never race the listener setup.
async function startOnEphemeralPort(options = {}) {
  const dir = tempDir();
  const server = start(0, dir, options);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, dir, port: server.address().port };
}

describe('API Server (standalone)', () => {
  let dir, server, port;

  before(() => {
    dir = tempDir();
    const Blockchain = require('../lib/chain');
    const chain = new Blockchain(dir);
    const kp = crypto.generateKeypair();
    const addr = crypto.addressFromPublicKey(kp.publicKey);
    chain.mineBlock(addr);
    port = 45902;
    server = start(port, dir);
  });

  after(() => {
    server.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('GET /api/info returns chain stats', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/info`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.blocks, 2);
    assert.strictEqual(body.supply, String(50n * COIN));
    assert.strictEqual(body.valid, true);
  });

  it('GET /api/balance/:address returns balance', async () => {
    const kp = crypto.generateKeypair();
    const addr = crypto.addressFromPublicKey(kp.publicKey);
    const { status, body } = await get(`http://localhost:${port}/api/balance/${addr}`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.balance, '0');
  });

  it('GET /api/balance?address= returns balance', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/balance?address=unknown`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.balance, '0');
  });

  it('GET /api/balance with no address returns 400', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/balance`);
    assert.strictEqual(status, 400);
    assert.ok(body.error);
  });

  it('GET /api/blocks returns block list', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/blocks`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.total, 2);
    assert.strictEqual(body.blocks.length, 2);
  });

  it('GET /api/blocks?limit=1 returns limited results', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/blocks?limit=1`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.blocks.length, 1);
  });

  it('GET /api/blocks/:index returns specific block', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/blocks/0`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.index, 0);
  });

  it('GET /api/blocks/:index for missing block returns 404', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/blocks/999`);
    assert.strictEqual(status, 404);
    assert.ok(body.error);
  });

  it('POST /api/tx/decode decodes base64 transaction', async () => {
    const kp = crypto.generateKeypair();
    const from = crypto.addressFromPublicKey(kp.publicKey);
    const Transaction = require('../lib/transaction');
    const tx = new Transaction(from, 'recipient', 10n, 0n);
    tx.sign(kp.privateKey, kp.publicKey);
    const b64 = tx.toBase64();

    const { status, body } = await post(`http://localhost:${port}/api/tx/decode`, { base64: b64 });
    assert.strictEqual(status, 200);
    assert.strictEqual(body.from, from);
    assert.strictEqual(body.amount, '10');
    assert.ok(body.isValid);
  });

  it('POST /api/tx/decode with bad data returns 400', async () => {
    const { status, body } = await post(`http://localhost:${port}/api/tx/decode`, { base64: 'invalid' });
    assert.strictEqual(status, 400);
    assert.ok(body.error);
  });

  it('GET unknown endpoint returns 404', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/nonexistent`);
    assert.strictEqual(status, 404);
    assert.ok(body.error);
  });

  it('OPTIONS returns 204 with CORS headers', async () => {
    const { status } = await new Promise((resolve, reject) => {
      const req = http.request(`http://localhost:${port}/api/info`, { method: 'OPTIONS' }, (res) => {
        resolve({ status: res.statusCode });
      });
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(status, 204);
  });

  it('GET /health returns an unauthenticated liveness report', async () => {
    const { status, body } = await get(`http://localhost:${port}/health`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.status, 'ok');
    assert.strictEqual(body.chainValid, true);
    assert.strictEqual(body.blocks, 2);
    assert.ok(typeof body.uptime === 'number');
    assert.ok(typeof body.timestamp === 'number');
    assert.ok(body.latestBlock);
    assert.ok(body.version);
    assert.strictEqual(body.storage.writable, true);
    assert.strictEqual(body.storage.error, null);
    assert.strictEqual(body.storage.path, dir);
    assert.ok(Number.isFinite(body.storage.freeBytes));
    assert.ok(body.storage.freeBytes >= 0);
    assert.strictEqual(body.storage.freeBytesError, null);
    assert.ok(Number.isFinite(body.storage.minFreeBytes));
    assert.strictEqual(typeof body.storage.lowSpace, 'boolean');
    // Inode counts are unavailable on some platforms (Windows reports zeroes),
    // so a null count with an explanation is a valid answer.
    assert.ok(body.storage.freeInodes === null || Number.isFinite(body.storage.freeInodes));
    assert.ok(Number.isFinite(body.storage.minFreeInodes));
    assert.strictEqual(typeof body.storage.lowInodes, 'boolean');
    if (body.storage.freeInodes === null) {
      assert.ok(body.storage.inodeError);
      assert.strictEqual(body.storage.lowInodes, false);
    } else {
      assert.strictEqual(body.storage.inodeError, null);
    }
    assert.ok(Number.isFinite(body.storage.writeDurationMs));
    assert.ok(body.storage.writeDurationMs >= 0);
    assert.ok(Number.isFinite(body.storage.maxWriteMs));
    assert.strictEqual(typeof body.storage.slowWrite, 'boolean');
    // The writability probe must not leave its file behind.
    assert.deepStrictEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  });

  it('GET /api/health is an alias for /health', async () => {
    const { status, body } = await get(`http://localhost:${port}/api/health`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.status, 'ok');
  });

  it('health check is reachable even when API auth is configured', async () => {
    const authDir = tempDir();
    const Blockchain = require('../lib/chain');
    const chain = new Blockchain(authDir);
    const kp = crypto.generateKeypair();
    const addr = crypto.addressFromPublicKey(kp.publicKey);
    chain.mineBlock(addr);

    const authServer = start(45904, authDir, { apiToken: 'secret-token' });
    try {
      const health = await get(`http://localhost:45904/health`);
      assert.strictEqual(health.status, 200);
      assert.strictEqual(health.body.status, 'ok');

      const protectedRoute = await get(`http://localhost:45904/api/info`);
      assert.strictEqual(protectedRoute.status, 401);
    } finally {
      authServer.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it('rejects requests without a bearer token when API auth is configured', async () => {
    const authDir = tempDir();
    const Blockchain = require('../lib/chain');
    const chain = new Blockchain(authDir);
    const kp = crypto.generateKeypair();
    const addr = crypto.addressFromPublicKey(kp.publicKey);
    chain.mineBlock(addr);

    const authServer = start(45903, authDir, { apiToken: 'secret-token' });
    try {
      const unauthorized = await get(`http://localhost:45903/api/info`);
      assert.strictEqual(unauthorized.status, 401);

      const authorized = await get(`http://localhost:45903/api/info`, { Authorization: 'Bearer secret-token' });
      assert.strictEqual(authorized.status, 200);
    } finally {
      authServer.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });
});

describe('API Server body size limit', () => {
  let dir, server, port;
  const maxBodyBytes = 256;

  before(() => {
    dir = tempDir();
    const Blockchain = require('../lib/chain');
    const chain = new Blockchain(dir);
    const kp = crypto.generateKeypair();
    const addr = crypto.addressFromPublicKey(kp.publicKey);
    chain.mineBlock(addr);
    port = 45905;
    server = start(port, dir, { maxBodyBytes });
  });

  after(() => {
    server.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rejects an oversized POST body with 413', async () => {
    const oversized = { base64: 'A'.repeat(maxBodyBytes * 4) };
    const { status, body } = await post(`http://localhost:${port}/api/tx/decode`, oversized);
    assert.strictEqual(status, 413);
    assert.match(body.error, /too large/i);
  });

  it('still accepts request bodies within the limit', async () => {
    const { status } = await post(`http://localhost:${port}/api/tx/decode`, { base64: 'invalid' });
    assert.notStrictEqual(status, 413);
    assert.strictEqual(status, 400);
  });

  it('rejects an oversized chunked body without a Content-Length header', async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`http://localhost:${port}/api/tx/decode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write('{"base64":"');
      req.write('A'.repeat(maxBodyBytes * 4));
      req.write('"}');
      req.end();
    });
    assert.strictEqual(status, 413);
  });
});

describe('API Server HTTP timeouts', () => {
  it('applies configurable socket timeouts to the server', async () => {
    const dir = tempDir();
    const server = start(0, dir, { headersTimeout: 25000, requestTimeout: 90000, keepAliveTimeout: 3000 });
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      assert.strictEqual(server.keepAliveTimeout, 3000);
      assert.strictEqual(server.headersTimeout, 25000);
      assert.strictEqual(server.requestTimeout, 90000);
      assert.ok(server.connectionsCheckingInterval <= server.headersTimeout);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps headersTimeout greater than keepAliveTimeout', () => {
    const server = {};
    applyServerTimeouts(server, { headersTimeout: 1000, keepAliveTimeout: 5000, requestTimeout: 10000 });
    assert.ok(server.headersTimeout > server.keepAliveTimeout);
    assert.ok(server.requestTimeout >= server.headersTimeout);
  });

  it('falls back to safe defaults for invalid timeout values', () => {
    const server = {};
    applyServerTimeouts(server, { headersTimeout: -1, requestTimeout: 'abc', keepAliveTimeout: 0 });
    assert.ok(Number.isFinite(server.keepAliveTimeout) && server.keepAliveTimeout > 0);
    assert.ok(Number.isFinite(server.headersTimeout) && server.headersTimeout > 0);
    assert.ok(Number.isFinite(server.requestTimeout) && server.requestTimeout > 0);
  });

  it('drops clients that never send request headers (slowloris)', async () => {
    const dir = tempDir();
    const server = start(0, dir, {
      headersTimeout: 200,
      keepAliveTimeout: 100,
      requestTimeout: 2000,
      connectionsCheckingInterval: 50
    });
    await new Promise((resolve) => server.once('listening', resolve));
    const { port: livePort } = server.address();
    try {
      const outcome = await new Promise((resolve) => {
        const socket = net.connect(livePort, '127.0.0.1');
        // Resume the socket so the 408 response and the server's FIN are read;
        // otherwise a paused socket never observes EOF and no 'close' fires.
        socket.resume();
        const timer = setTimeout(() => {
          socket.destroy();
          resolve('still-open');
        }, 5000);
        socket.on('close', () => { clearTimeout(timer); resolve('closed'); });
        socket.on('error', () => { clearTimeout(timer); resolve('closed'); });
      });
      assert.strictEqual(outcome, 'closed');
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('API health cache', () => {
  it('computes an initial verdict and serves it without recomputing', () => {
    const cache = createHealthCache({ ttlMs: 60000 });
    let calls = 0;
    const compute = () => { calls += 1; return { chainValid: true, blocks: calls }; };

    cache.start(compute);
    assert.strictEqual(calls, 1);
    assert.strictEqual(cache.validations, 1);
    assert.strictEqual(cache.running, true);

    const first = cache.read();
    assert.strictEqual(cache.read(), first);
    assert.strictEqual(calls, 1);
    cache.stop();
  });

  it('refreshes the verdict from the timer instead of the reader', async () => {
    const cache = createHealthCache({ ttlMs: 20 });
    let calls = 0;
    const compute = () => { calls += 1; return { chainValid: true, blocks: calls }; };

    cache.start(compute);
    try {
      const initial = cache.validations;
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.ok(cache.validations > initial);
      // Reads only ever observe the last result; they never add validations.
      const observed = cache.validations;
      for (let i = 0; i < 10; i++) cache.read();
      assert.strictEqual(cache.validations, observed);
      assert.strictEqual(cache.read().blocks, observed);
    } finally {
      cache.stop();
    }
  });

  it('recomputes on every read when the TTL is zero', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    let calls = 0;
    const compute = () => { calls += 1; return calls; };

    cache.start(compute);
    assert.strictEqual(cache.running, false);
    assert.strictEqual(cache.read(), 1);
    assert.strictEqual(cache.read(), 2);
    assert.strictEqual(cache.validations, 2);
  });

  it('stops refreshing when stopped', async () => {
    const cache = createHealthCache({ ttlMs: 20 });
    let calls = 0;
    cache.start(() => { calls += 1; return calls; });
    cache.stop();
    const afterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.strictEqual(calls, afterStop);
    assert.strictEqual(cache.running, false);
  });

  it('reports a producer failure as an unhealthy chain', () => {
    const cache = createHealthCache({ ttlMs: 60000 });
    cache.start(() => { throw new Error('boom'); });
    try {
      assert.strictEqual(cache.read().chainValid, false);
    } finally {
      cache.stop();
    }
  });

  it('revalidates immediately when reset', () => {
    const cache = createHealthCache({ ttlMs: 60000 });
    let calls = 0;
    cache.start(() => { calls += 1; return { chainValid: true, blocks: calls }; });
    try {
      assert.strictEqual(cache.validations, 1);
      cache.reset();
      assert.strictEqual(cache.validations, 2);
      assert.strictEqual(cache.read().blocks, 2);
    } finally {
      cache.stop();
    }
  });

  it('falls back to a positive default TTL for invalid values', () => {
    assert.ok(createHealthCache({ ttlMs: 'abc' }).ttlMs > 0);
    assert.ok(createHealthCache({ ttlMs: -10 }).ttlMs > 0);
    // A blank environment variable must not silently disable caching.
    assert.ok(createHealthCache({ ttlMs: '' }).ttlMs > 0);
  });

  it('reports when the verdict was refreshed and how long it took', () => {
    const cache = createHealthCache({ ttlMs: 60000 });
    cache.start(() => ({ chainValid: true, blocks: 3 }));
    try {
      const snapshot = cache.snapshot();
      assert.strictEqual(snapshot.ttlMs, 60000);
      assert.strictEqual(snapshot.validations, 1);
      assert.strictEqual(snapshot.running, true);
      assert.ok(Number.isFinite(snapshot.lastRefreshAt));
      assert.ok(Number.isFinite(snapshot.lastRefreshDurationMs));
      assert.ok(snapshot.lastRefreshDurationMs >= 0);
      // Age is measured against the clock the caller supplies, so monitoring
      // can point at the exact moment it sampled the verdict.
      assert.strictEqual(cache.snapshot(snapshot.lastRefreshAt + 2500).ageMs, 2500);
    } finally {
      cache.stop();
    }
  });

  it('counts failed refreshes and remembers when they happened', () => {
    const cache = createHealthCache({ ttlMs: 0, historySize: 10 });
    let fail = true;
    cache.start(() => {
      if (fail) throw new Error('boom');
      return { chainValid: true, blocks: 4 };
    });

    cache.read(1000);
    fail = false;
    cache.read(2000);

    const snapshot = cache.snapshot(2500);
    assert.strictEqual(snapshot.validations, 2);
    assert.strictEqual(snapshot.failures, 1);
    assert.strictEqual(snapshot.lastFailureAt, 1000);
    assert.strictEqual(snapshot.lastSuccessAt, 2000);
    assert.strictEqual(snapshot.lastRefreshFailed, false);
    assert.strictEqual(snapshot.recentFailures, 1);
    assert.strictEqual(snapshot.recentSamples, 2);
  });

  it('forgets failures that fall out of the rolling history window', () => {
    const cache = createHealthCache({ ttlMs: 0, historySize: 3 });
    let fail = true;
    cache.start(() => {
      if (fail) throw new Error('boom');
      return { chainValid: true, blocks: 1 };
    });

    cache.read(1000);
    fail = false;
    cache.read(2000);
    cache.read(3000);
    cache.read(4000);

    const snapshot = cache.snapshot(4000);
    // The total counter survives, but the window only reflects the successes.
    assert.strictEqual(snapshot.failures, 1);
    assert.strictEqual(snapshot.lastFailureAt, 1000);
    assert.strictEqual(snapshot.recentFailures, 0);
    assert.strictEqual(snapshot.recentSamples, 3);
    assert.strictEqual(snapshot.historySize, 3);
  });

  it('treats an unhealthy verdict as a failed refresh', () => {
    const cache = createHealthCache({ ttlMs: 60000 });
    cache.start(() => ({ chainValid: false, blocks: 2 }));
    try {
      const snapshot = cache.snapshot();
      assert.strictEqual(snapshot.failures, 1);
      assert.strictEqual(snapshot.lastRefreshFailed, true);
      assert.strictEqual(snapshot.recentFailures, 1);
    } finally {
      cache.stop();
    }
  });

  it('tracks readiness transitions and current run length', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, blocks: 1 },
      { chainValid: true, blocks: 1 },
      { chainValid: false, blocks: 1 },
      { chainValid: false, blocks: 1 },
      { chainValid: true, blocks: 1 }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true, blocks: 1 });

    cache.read(1000);
    let snapshot = cache.snapshot(1000);
    assert.strictEqual(snapshot.status, 'healthy');
    assert.strictEqual(snapshot.lastTransitionAt, null);
    assert.strictEqual(snapshot.currentRunLength, 1);
    assert.strictEqual(snapshot.healthyTransitions, 0);
    assert.strictEqual(snapshot.unhealthyTransitions, 0);
    assert.strictEqual(snapshot.transitions, 0);

    cache.read(2000);
    snapshot = cache.snapshot(2000);
    assert.strictEqual(snapshot.status, 'healthy');
    assert.strictEqual(snapshot.currentRunLength, 2);
    assert.strictEqual(snapshot.transitions, 0);

    cache.read(3000);
    snapshot = cache.snapshot(3000);
    assert.strictEqual(snapshot.status, 'unhealthy');
    assert.strictEqual(snapshot.lastTransitionAt, 3000);
    assert.strictEqual(snapshot.currentRunLength, 1);
    assert.strictEqual(snapshot.healthyTransitions, 0);
    assert.strictEqual(snapshot.unhealthyTransitions, 1);
    assert.strictEqual(snapshot.transitions, 1);

    cache.read(4000);
    snapshot = cache.snapshot(4000);
    assert.strictEqual(snapshot.currentRunLength, 2);
    assert.strictEqual(snapshot.transitions, 1);

    cache.read(5000);
    snapshot = cache.snapshot(5000);
    assert.strictEqual(snapshot.status, 'healthy');
    assert.strictEqual(snapshot.lastTransitionAt, 5000);
    assert.strictEqual(snapshot.currentRunLength, 1);
    assert.strictEqual(snapshot.healthyTransitions, 1);
    assert.strictEqual(snapshot.unhealthyTransitions, 1);
    assert.strictEqual(snapshot.transitions, 2);
  });

  it('counts consecutive slow probe writes and clears the streak on a fast refresh', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { slowWrite: true } },
      { chainValid: true, storage: { slowWrite: true } },
      { chainValid: true, storage: { slowWrite: false } },
      { chainValid: true, storage: { slowWrite: true } },
      // A refresh with no storage sample is not evidence of recovery.
      { chainValid: true }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true, storage: { slowWrite: false } });

    cache.read();
    let snapshot = cache.snapshot();
    assert.strictEqual(snapshot.slowWriteStreak, 1);
    assert.strictEqual(snapshot.longestSlowWriteStreak, 1);
    assert.strictEqual(snapshot.slowWrites, 1);

    cache.read();
    snapshot = cache.snapshot();
    assert.strictEqual(snapshot.slowWriteStreak, 2);
    assert.strictEqual(snapshot.longestSlowWriteStreak, 2);
    assert.strictEqual(snapshot.slowWrites, 2);

    cache.read();
    snapshot = cache.snapshot();
    assert.strictEqual(snapshot.slowWriteStreak, 0);
    assert.strictEqual(snapshot.longestSlowWriteStreak, 2);
    assert.strictEqual(snapshot.slowWrites, 2);

    cache.read();
    snapshot = cache.snapshot();
    assert.strictEqual(snapshot.slowWriteStreak, 1);
    assert.strictEqual(snapshot.longestSlowWriteStreak, 2);
    assert.strictEqual(snapshot.slowWrites, 3);

    cache.read();
    snapshot = cache.snapshot();
    assert.strictEqual(snapshot.slowWriteStreak, 1);
    assert.strictEqual(snapshot.longestSlowWriteStreak, 2);
    assert.strictEqual(snapshot.slowWrites, 3);
  });

  it('timestamps slow write episodes from the first slow probe to the first fast one', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { slowWrite: true } },
      { chainValid: true, storage: { slowWrite: true } },
      // A refresh without a storage sample is not evidence that the episode ended.
      { chainValid: true },
      { chainValid: true, storage: { slowWrite: false } },
      { chainValid: true, storage: { slowWrite: true } }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true });

    cache.read(1000);
    let snapshot = cache.snapshot(1000);
    assert.strictEqual(snapshot.slowWriteEpisodes, 1);
    assert.strictEqual(snapshot.slowWriteEpisodeStartedAt, 1000);
    assert.strictEqual(snapshot.slowWriteEpisodeEndedAt, null);
    assert.strictEqual(snapshot.slowWriteEpisodeDurationMs, 0);
    assert.strictEqual(snapshot.longestSlowWriteEpisodeDurationMs, null);

    cache.read(2000);
    snapshot = cache.snapshot(2500);
    assert.strictEqual(snapshot.slowWriteEpisodeStartedAt, 1000);
    assert.strictEqual(snapshot.slowWriteEpisodeDurationMs, 1500);

    cache.read(3000);
    snapshot = cache.snapshot(3000);
    assert.strictEqual(snapshot.slowWriteEpisodeEndedAt, null);
    assert.strictEqual(snapshot.slowWriteEpisodeDurationMs, 2000);

    cache.read(4000);
    snapshot = cache.snapshot(6000);
    assert.strictEqual(snapshot.slowWriteStreak, 0);
    assert.strictEqual(snapshot.slowWriteEpisodeEndedAt, 4000);
    assert.strictEqual(snapshot.slowWriteEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.longestSlowWriteEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.slowWriteEpisodes, 1);

    cache.read(7000);
    snapshot = cache.snapshot(7000);
    assert.strictEqual(snapshot.slowWriteEpisodes, 2);
    assert.strictEqual(snapshot.slowWriteEpisodeStartedAt, 7000);
    assert.strictEqual(snapshot.slowWriteEpisodeEndedAt, null);
    assert.strictEqual(snapshot.slowWriteEpisodeDurationMs, 0);
    assert.strictEqual(snapshot.lowSpaceEpisodes, 0);
  });

  it('counts sustained low space warnings only when a byte sample exists', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { lowSpace: true, freeBytes: 100 } },
      { chainValid: true, storage: { lowSpace: true, freeBytes: 200 } },
      { chainValid: true, storage: { lowSpace: false, freeBytes: 1000000 } },
      { chainValid: true, storage: { lowSpace: true, freeBytes: 300 } },
      // Unknown byte counts cannot extend the run or prove it has ended.
      { chainValid: true, storage: { lowSpace: false, freeBytes: null } },
      { chainValid: true, storage: { lowSpace: true } }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true });

    const expected = [
      [1, 1, 1],
      [2, 2, 2],
      [0, 2, 2],
      [1, 2, 3],
      [1, 2, 3],
      [1, 2, 3]
    ];
    for (const [current, longest, total] of expected) {
      cache.read();
      const snapshot = cache.snapshot();
      assert.strictEqual(snapshot.lowSpaceStreak, current);
      assert.strictEqual(snapshot.longestLowSpaceStreak, longest);
      assert.strictEqual(snapshot.lowSpaceWarnings, total);
      assert.strictEqual(snapshot.lowInodeStreak, 0);
    }
  });

  it('counts sustained low inode warnings independently of byte warnings', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { lowInodes: true, freeInodes: 5 } },
      { chainValid: true, storage: { lowInodes: true, freeInodes: 3 } },
      { chainValid: true, storage: { lowInodes: false, freeInodes: 500 } },
      { chainValid: true, storage: { lowInodes: true, freeInodes: 4 } },
      { chainValid: true, storage: { lowInodes: false, freeInodes: null } }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true });

    const expected = [
      [1, 1, 1],
      [2, 2, 2],
      [0, 2, 2],
      [1, 2, 3],
      [1, 2, 3]
    ];
    for (const [current, longest, total] of expected) {
      cache.read();
      const snapshot = cache.snapshot();
      assert.strictEqual(snapshot.lowInodeStreak, current);
      assert.strictEqual(snapshot.longestLowInodeStreak, longest);
      assert.strictEqual(snapshot.lowInodeWarnings, total);
      assert.strictEqual(snapshot.lowSpaceStreak, 0);
    }
  });

  it('timestamps low space episodes from the first warning to the first healthy sample', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { lowSpace: true, freeBytes: 100 } },
      { chainValid: true, storage: { lowSpace: true, freeBytes: 200 } },
      // A refresh without a byte sample is not evidence that the episode ended.
      { chainValid: true },
      { chainValid: true, storage: { lowSpace: false, freeBytes: 1000000 } },
      { chainValid: true, storage: { lowSpace: true, freeBytes: 300 } }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true });

    cache.read(1000);
    let snapshot = cache.snapshot(1000);
    assert.strictEqual(snapshot.lowSpaceEpisodes, 1);
    assert.strictEqual(snapshot.lowSpaceEpisodeStartedAt, 1000);
    assert.strictEqual(snapshot.lowSpaceEpisodeEndedAt, null);
    assert.strictEqual(snapshot.lowSpaceEpisodeDurationMs, 0);
    assert.strictEqual(snapshot.longestLowSpaceEpisodeDurationMs, null);

    cache.read(2000);
    snapshot = cache.snapshot(2500);
    assert.strictEqual(snapshot.lowSpaceEpisodeStartedAt, 1000);
    assert.strictEqual(snapshot.lowSpaceEpisodeDurationMs, 1500);

    cache.read(3000);
    snapshot = cache.snapshot(3000);
    assert.strictEqual(snapshot.lowSpaceEpisodeEndedAt, null);
    assert.strictEqual(snapshot.lowSpaceEpisodeDurationMs, 2000);

    cache.read(4000);
    snapshot = cache.snapshot(6000);
    assert.strictEqual(snapshot.lowSpaceStreak, 0);
    assert.strictEqual(snapshot.lowSpaceEpisodeEndedAt, 4000);
    assert.strictEqual(snapshot.lowSpaceEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.longestLowSpaceEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.lowSpaceEpisodes, 1);

    cache.read(7000);
    snapshot = cache.snapshot(7000);
    assert.strictEqual(snapshot.lowSpaceEpisodes, 2);
    assert.strictEqual(snapshot.lowSpaceEpisodeStartedAt, 7000);
    assert.strictEqual(snapshot.lowSpaceEpisodeEndedAt, null);
    assert.strictEqual(snapshot.lowSpaceEpisodeDurationMs, 0);
    assert.strictEqual(snapshot.lowInodeEpisodes, 0);
  });

  it('ends low inode episodes only when a real inode sample recovers', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    const verdicts = [
      { chainValid: true, storage: { lowInodes: true, freeInodes: 5 } },
      // An unknown inode count cannot prove the episode ended.
      { chainValid: true, storage: { lowInodes: false, freeInodes: null } },
      { chainValid: true },
      { chainValid: true, storage: { lowInodes: false, freeInodes: 500 } }
    ];
    cache.start(() => verdicts.shift() || { chainValid: true });

    cache.read(1000);
    cache.read(2000);
    let snapshot = cache.snapshot(2500);
    assert.strictEqual(snapshot.lowInodeStreak, 1);
    assert.strictEqual(snapshot.lowInodeEpisodeStartedAt, 1000);
    assert.strictEqual(snapshot.lowInodeEpisodeEndedAt, null);
    assert.strictEqual(snapshot.lowInodeEpisodeDurationMs, 1500);

    cache.read(3000);
    snapshot = cache.snapshot(3000);
    assert.strictEqual(snapshot.lowInodeEpisodeEndedAt, null);

    cache.read(4000);
    snapshot = cache.snapshot(5000);
    assert.strictEqual(snapshot.lowInodeStreak, 0);
    assert.strictEqual(snapshot.lowInodeEpisodeEndedAt, 4000);
    assert.strictEqual(snapshot.lowInodeEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.longestLowInodeEpisodeDurationMs, 3000);
    assert.strictEqual(snapshot.lowSpaceEpisodes, 0);
  });

  it('reports freshness for on-demand validation when the TTL is zero', () => {
    const cache = createHealthCache({ ttlMs: 0 });
    cache.start(() => ({ chainValid: true, blocks: 1 }));
    const state = cache.read();
    const snapshot = cache.snapshot();

    assert.strictEqual(state.chainValid, true);
    assert.strictEqual(snapshot.ttlMs, 0);
    assert.strictEqual(snapshot.running, false);
    assert.ok(Number.isFinite(snapshot.ageMs));
    assert.ok(snapshot.ageMs >= 0);
    assert.ok(snapshot.lastRefreshAt <= Date.now());
  });
});

describe('API storage readiness', () => {
  it('reports a writable data directory and cleans up its probe file', () => {
    const dir = tempDir();
    try {
      const storage = checkStorageWritable(dir);
      assert.strictEqual(storage.writable, true);
      assert.strictEqual(storage.error, null);
      assert.strictEqual(storage.path, dir);
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an unusable data directory with an error code', () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    const blocker = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blocker, 'x');
    try {
      const storage = checkStorageWritable(path.join(blocker, 'data'));
      assert.strictEqual(storage.writable, false);
      assert.strictEqual(storage.error, 'ENOTDIR');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a missing data directory instead of guessing', () => {
    const storage = checkStorageWritable('');
    assert.strictEqual(storage.writable, false);
    assert.strictEqual(storage.path, null);
    assert.ok(storage.error);
    assert.strictEqual(storage.freeBytes, null);
    assert.strictEqual(storage.writeDurationMs, null);
    assert.strictEqual(storage.slowWrite, false);
    assert.strictEqual(storage.maxWriteMs, 100);
  });

  it('times the probe write and warns when it exceeds the threshold', () => {
    const dir = tempDir();
    const readings = [100, 180];
    let index = 0;
    try {
      const storage = checkStorageWritable(dir, {
        clock: () => readings[index++],
        maxWriteMs: 50
      });
      assert.strictEqual(storage.writable, true);
      assert.strictEqual(storage.error, null);
      assert.strictEqual(storage.writeDurationMs, 80);
      assert.strictEqual(storage.maxWriteMs, 50);
      assert.strictEqual(storage.slowWrite, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not warn for a fast write or when the latency threshold is disabled', () => {
    const dir = tempDir();
    try {
      let index = 0;
      const fast = checkStorageWritable(dir, {
        clock: () => [200, 215][index++],
        maxWriteMs: 100
      });
      assert.strictEqual(fast.writeDurationMs, 15);
      assert.strictEqual(fast.slowWrite, false);

      index = 0;
      const disabled = checkStorageWritable(dir, {
        clock: () => [300, 450][index++],
        maxWriteMs: 0
      });
      assert.strictEqual(disabled.writeDurationMs, 150);
      assert.strictEqual(disabled.maxWriteMs, 0);
      assert.strictEqual(disabled.slowWrite, false);
      assert.strictEqual(disabled.writable, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports free space and warns when it falls below the threshold', () => {
    const dir = tempDir();
    try {
      const roomy = checkStorageWritable(dir, { minFreeBytes: 0 });
      assert.strictEqual(roomy.writable, true);
      assert.ok(Number.isFinite(roomy.freeBytes));
      assert.ok(roomy.freeBytes >= 0);
      assert.strictEqual(roomy.freeBytesError, null);
      assert.strictEqual(roomy.minFreeBytes, 0);
      assert.strictEqual(roomy.lowSpace, false);

      const tight = checkStorageWritable(dir, { minFreeBytes: Number.MAX_SAFE_INTEGER });
      assert.strictEqual(tight.writable, true);
      assert.strictEqual(tight.lowSpace, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports free inodes and warns when they fall below the threshold', () => {
    const dir = tempDir();
    const statfs = () => ({ bsize: 4096, bavail: 100, files: 10000, ffree: 12 });
    try {
      const roomy = checkStorageWritable(dir, { statfs, minFreeInodes: 0 });
      assert.strictEqual(roomy.writable, true);
      assert.strictEqual(roomy.freeInodes, 12);
      assert.strictEqual(roomy.inodeError, null);
      assert.strictEqual(roomy.minFreeInodes, 0);
      assert.strictEqual(roomy.lowInodes, false);

      const tight = checkStorageWritable(dir, { statfs, minFreeInodes: 100 });
      assert.strictEqual(tight.writable, true);
      assert.strictEqual(tight.freeInodes, 12);
      assert.strictEqual(tight.lowInodes, true);
      // Low inode headroom is a warning, so readiness must stay true.
      assert.strictEqual(tight.error, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports unknown inode headroom when statfs exposes no inode counts', () => {
    const dir = tempDir();
    try {
      const storage = checkStorageWritable(dir, {
        statfs: () => ({ bsize: 4096, bavail: 10, files: 0, ffree: 0 }),
        minFreeInodes: 100
      });
      assert.strictEqual(storage.writable, true);
      assert.strictEqual(storage.freeInodes, null);
      assert.strictEqual(storage.inodeError, 'statfs returned no inode counts');
      assert.strictEqual(storage.lowInodes, false);
      // Byte accounting still works when inodes are unavailable.
      assert.strictEqual(storage.freeBytes, 40960);
      assert.strictEqual(storage.freeBytesError, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a statfs failure without failing the writability verdict', () => {
    const dir = tempDir();
    const failingStatfs = () => {
      const err = new Error('statfs failed');
      err.code = 'EIO';
      throw err;
    };
    try {
      const storage = checkStorageWritable(dir, { statfs: failingStatfs });
      assert.strictEqual(storage.writable, true);
      assert.strictEqual(storage.freeBytes, null);
      assert.strictEqual(storage.freeBytesError, 'EIO');
      assert.strictEqual(storage.freeInodes, null);
      assert.strictEqual(storage.inodeError, 'EIO');
      assert.strictEqual(storage.lowSpace, false);
      assert.strictEqual(storage.lowInodes, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an empty statfs result as unknown without failing readiness', () => {
    const dir = tempDir();
    try {
      const storage = checkStorageWritable(dir, { statfs: () => null });
      assert.strictEqual(storage.writable, true);
      assert.strictEqual(storage.error, null);
      assert.strictEqual(storage.freeBytes, null);
      assert.strictEqual(storage.freeInodes, null);
      assert.ok(storage.freeBytesError);
      assert.ok(storage.inodeError);
      assert.strictEqual(storage.lowSpace, false);
      assert.strictEqual(storage.lowInodes, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to safe thresholds for invalid values', () => {
    const dir = tempDir();
    try {
      const storage = checkStorageWritable(dir, {
        minFreeBytes: 'not-a-number',
        minFreeInodes: -5,
        maxWriteMs: 'not-a-number'
      });
      assert.strictEqual(storage.minFreeBytes, 64 * 1024 * 1024);
      assert.strictEqual(storage.minFreeInodes, 1000);
      assert.strictEqual(storage.maxWriteMs, 100);
      assert.strictEqual(storage.writable, true);

      // An empty setting is missing, not a request to disable the warning.
      const blank = checkStorageWritable(dir, { maxWriteMs: '   ' });
      assert.strictEqual(blank.maxWriteMs, 100);
      assert.strictEqual(blank.slowWrite, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks the health endpoint unhealthy when the data directory cannot be written', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ healthTtl: 60000 });
    try {
      // Replace the data directory with a file so the probe write must fail.
      fs.rmSync(dir, { recursive: true, force: true });
      fs.writeFileSync(dir, '');
      server.healthCache.reset();

      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 503);
      assert.strictEqual(body.status, 'unhealthy');
      assert.strictEqual(body.chainValid, true);
      assert.strictEqual(body.storage.writable, false);
      assert.ok(body.storage.error);
      // A storage failure is a failed refresh, just like a bad chain verdict.
      assert.strictEqual(body.healthCache.lastRefreshFailed, true);
      assert.ok(body.healthCache.failures >= 1);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { force: true });
    }
  });

  it('warns about low free space without failing readiness', async () => {
    const { server, dir, port } = await startOnEphemeralPort({
      healthTtl: 60000,
      minFreeBytes: Number.MAX_SAFE_INTEGER
    });
    try {
      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.status, 'ok');
      assert.strictEqual(body.storage.writable, true);
      assert.strictEqual(body.storage.lowSpace, true);
      assert.ok(body.storage.freeBytes < body.storage.minFreeBytes);
      // Low space is a warning; it must not count as a failed refresh.
      assert.strictEqual(body.healthCache.lastRefreshFailed, false);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns about low inode headroom without failing readiness', async () => {
    const { server, dir, port } = await startOnEphemeralPort({
      healthTtl: 60000,
      minFreeInodes: 100,
      statfs: () => ({ bsize: 4096, bavail: 100000, files: 1000000, ffree: 7 })
    });
    try {
      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.status, 'ok');
      assert.strictEqual(body.storage.writable, true);
      assert.strictEqual(body.storage.freeInodes, 7);
      assert.strictEqual(body.storage.minFreeInodes, 100);
      assert.strictEqual(body.storage.lowInodes, true);
      assert.strictEqual(body.storage.inodeError, null);
      // Low inodes are a warning; they must not count as a failed refresh.
      assert.strictEqual(body.healthCache.lastRefreshFailed, false);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a slow probe write without failing readiness', async () => {
    let reading = 0;
    const clock = () => (reading++ % 2 === 0 ? 1000 : 1260);
    const { server, dir, port } = await startOnEphemeralPort({
      healthTtl: 60000,
      maxWriteMs: 100,
      clock
    });
    try {
      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.status, 'ok');
      assert.strictEqual(body.storage.writable, true);
      assert.strictEqual(body.storage.writeDurationMs, 260);
      assert.strictEqual(body.storage.maxWriteMs, 100);
      assert.strictEqual(body.storage.slowWrite, true);
      // Slow storage is a warning, so it must not count as a failed refresh.
      assert.strictEqual(body.healthCache.lastRefreshFailed, false);
      assert.strictEqual(body.healthCache.slowWriteStreak, 1);
      assert.strictEqual(body.healthCache.longestSlowWriteStreak, 1);
      assert.strictEqual(body.healthCache.slowWrites, 1);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks sustained slow writes across health refreshes', async () => {
    let slow = true;
    let reading = 0;
    const clock = () => {
      const delay = slow ? 260 : 20;
      const value = 1000 + (reading % 2 === 0 ? 0 : delay);
      reading += 1;
      return value;
    };
    const { server, dir, port } = await startOnEphemeralPort({
      healthTtl: 60000,
      maxWriteMs: 100,
      clock
    });
    const url = `http://127.0.0.1:${port}/health`;
    try {
      let observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.writeDurationMs, 260);
      assert.strictEqual(observed.body.healthCache.slowWriteStreak, 1);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodes, 1);
      assert.ok(Number.isFinite(observed.body.healthCache.slowWriteEpisodeStartedAt));
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodeEndedAt, null);
      assert.strictEqual(observed.body.healthCache.longestSlowWriteEpisodeDurationMs, null);

      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.slowWrite, true);
      assert.strictEqual(observed.body.healthCache.slowWriteStreak, 2);
      assert.strictEqual(observed.body.healthCache.longestSlowWriteStreak, 2);
      assert.strictEqual(observed.body.healthCache.slowWrites, 2);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodes, 1);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodeEndedAt, null);

      slow = false;
      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.writeDurationMs, 20);
      assert.strictEqual(observed.body.storage.slowWrite, false);
      assert.strictEqual(observed.body.healthCache.slowWriteStreak, 0);
      assert.strictEqual(observed.body.healthCache.longestSlowWriteStreak, 2);
      assert.strictEqual(observed.body.healthCache.slowWrites, 2);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodes, 1);
      assert.ok(Number.isFinite(observed.body.healthCache.slowWriteEpisodeEndedAt));
      assert.ok(observed.body.healthCache.slowWriteEpisodeDurationMs >= 0);

      slow = true;
      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.slowWrite, true);
      assert.strictEqual(observed.body.healthCache.slowWriteStreak, 1);
      assert.strictEqual(observed.body.healthCache.longestSlowWriteStreak, 2);
      assert.strictEqual(observed.body.healthCache.slowWrites, 3);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodes, 2);
      assert.strictEqual(observed.body.healthCache.slowWriteEpisodeEndedAt, null);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks sustained resource warnings across health refreshes', async () => {
    let lowSpace = true;
    let lowInodes = true;
    const statfs = () => ({
      bsize: 4096,
      bavail: lowSpace ? 1 : 1000000,
      files: 1000000,
      ffree: lowInodes ? 5 : 500000
    });
    const { server, dir, port } = await startOnEphemeralPort({
      healthTtl: 60000,
      minFreeBytes: 1000000,
      minFreeInodes: 100,
      statfs
    });
    const url = `http://127.0.0.1:${port}/health`;
    try {
      let observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.lowSpace, true);
      assert.strictEqual(observed.body.storage.lowInodes, true);
      assert.strictEqual(observed.body.healthCache.lowSpaceStreak, 1);
      assert.strictEqual(observed.body.healthCache.lowInodeStreak, 1);
      assert.strictEqual(observed.body.healthCache.lowSpaceEpisodes, 1);
      assert.strictEqual(observed.body.healthCache.lowInodeEpisodes, 1);
      assert.ok(Number.isFinite(observed.body.healthCache.lowSpaceEpisodeStartedAt));
      assert.ok(Number.isFinite(observed.body.healthCache.lowInodeEpisodeStartedAt));
      assert.strictEqual(observed.body.healthCache.lowSpaceEpisodeEndedAt, null);
      assert.strictEqual(observed.body.healthCache.lowInodeEpisodeEndedAt, null);

      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.body.healthCache.lowSpaceStreak, 2);
      assert.strictEqual(observed.body.healthCache.longestLowSpaceStreak, 2);
      assert.strictEqual(observed.body.healthCache.lowSpaceWarnings, 2);
      assert.strictEqual(observed.body.healthCache.lowInodeStreak, 2);
      assert.strictEqual(observed.body.healthCache.longestLowInodeStreak, 2);
      assert.strictEqual(observed.body.healthCache.lowInodeWarnings, 2);

      lowSpace = false;
      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.status, 200);
      assert.strictEqual(observed.body.storage.lowSpace, false);
      assert.strictEqual(observed.body.healthCache.lowSpaceStreak, 0);
      assert.strictEqual(observed.body.healthCache.lowSpaceWarnings, 2);
      assert.ok(Number.isFinite(observed.body.healthCache.lowSpaceEpisodeEndedAt));
      assert.ok(observed.body.healthCache.lowSpaceEpisodeDurationMs >= 0);
      assert.strictEqual(observed.body.healthCache.lowInodeStreak, 3);
      assert.strictEqual(observed.body.healthCache.lowInodeWarnings, 3);

      lowInodes = false;
      server.healthCache.reset();
      observed = await get(url);
      assert.strictEqual(observed.body.storage.lowInodes, false);
      assert.strictEqual(observed.body.healthCache.lowInodeStreak, 0);
      assert.strictEqual(observed.body.healthCache.longestLowInodeStreak, 3);
      assert.strictEqual(observed.body.healthCache.lowInodeWarnings, 3);
      assert.ok(Number.isFinite(observed.body.healthCache.lowInodeEpisodeEndedAt));
      assert.ok(observed.body.healthCache.lowInodeEpisodeDurationMs >= 0);
      assert.strictEqual(observed.body.healthCache.lastRefreshFailed, false);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers when the data directory becomes writable again', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ healthTtl: 60000 });
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.writeFileSync(dir, '');
      server.healthCache.reset();
      assert.strictEqual((await get(`http://127.0.0.1:${port}/health`)).status, 503);

      fs.rmSync(dir, { force: true });
      server.healthCache.reset();
      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.status, 'ok');
      assert.strictEqual(body.storage.writable, true);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('API Server health caching', () => {
  it('serves the startup verdict to probes inside the TTL', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ healthTtl: 60000 });
    try {
      const first = await get(`http://127.0.0.1:${port}/health`);
      const second = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(first.status, 200);
      assert.strictEqual(second.status, 200);
      assert.strictEqual(first.body.chainValid, true);
      assert.strictEqual(second.body.blocks, first.body.blocks);
      // Both probes read the startup verdict; neither walked the chain.
      assert.strictEqual(server.healthCache.validations, 1);

      // Cached chain data must not freeze the per-request fields.
      assert.ok(Math.abs(Date.now() - second.body.timestamp) < 2000);
      assert.ok(typeof second.body.uptime === 'number');

      // Freshness metadata accompanies the cached verdict.
      assert.strictEqual(second.body.healthCache.ttlMs, 60000);
      assert.strictEqual(second.body.healthCache.validations, 1);
      assert.strictEqual(second.body.healthCache.running, true);
      assert.ok(Number.isFinite(second.body.healthCache.lastRefreshAt));
      assert.ok(Number.isFinite(second.body.healthCache.lastRefreshDurationMs));
      assert.ok(second.body.healthCache.ageMs >= 0);
      // Refresh history reports a clean run without any flapping.
      assert.strictEqual(second.body.healthCache.failures, 0);
      assert.strictEqual(second.body.healthCache.recentFailures, 0);
      assert.strictEqual(second.body.healthCache.recentSamples, 1);
      assert.strictEqual(second.body.healthCache.historySize, 20);
      assert.strictEqual(second.body.healthCache.lastRefreshFailed, false);
      assert.ok(Number.isFinite(second.body.healthCache.lastSuccessAt));
      assert.strictEqual(second.body.healthCache.lastFailureAt, null);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes in the background once the TTL expires', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ healthTtl: 50 });
    try {
      // The initial verdict is computed at startup and the timer refreshes it
      // without any probe traffic.
      assert.strictEqual(server.healthCache.validations, 1);
      await new Promise((resolve) => setTimeout(resolve, 140));
      assert.ok(server.healthCache.validations > 1);

      const observed = server.healthCache.validations;
      const { status, body } = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.chainValid, true);
      // The probe read the cached verdict instead of validating the chain.
      assert.strictEqual(server.healthCache.validations, observed);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('revalidates every probe when the TTL is disabled', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ healthTtl: 0 });
    try {
      assert.strictEqual(server.healthCache.ttlMs, 0);
      assert.strictEqual(server.healthCache.running, false);
      for (let i = 0; i < 3; i++) {
        const { status } = await get(`http://127.0.0.1:${port}/health`);
        assert.strictEqual(status, 200);
      }
      assert.strictEqual(server.healthCache.validations, 3);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops the refresh timer when the server closes', async () => {
    const { server, dir } = await startOnEphemeralPort({ healthTtl: 20 });
    assert.strictEqual(server.healthCache.running, true);
    await closeServer(server);
    assert.strictEqual(server.healthCache.running, false);
    assert.strictEqual(server.healthCache.snapshot().running, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('API rate limit store', () => {
  const T0 = 1700000000000;

  it('sweeps buckets whose window has expired', () => {
    const limiter = createRateLimiter({ windowMs: 1000, sweepIntervalMs: 1, maxClients: 100 });
    limiter.check('10.0.0.1', 5, T0);
    limiter.check('10.0.0.2', 5, T0);
    assert.strictEqual(limiter.size, 2);

    limiter.check('10.0.0.3', 5, T0 + 5000);
    assert.strictEqual(limiter.size, 1);
  });

  it('keeps counting requests inside the window and resets afterwards', () => {
    const limiter = createRateLimiter({ windowMs: 1000, sweepIntervalMs: 1, maxClients: 100 });
    assert.strictEqual(limiter.check('10.0.0.1', 3, T0), false);
    assert.strictEqual(limiter.check('10.0.0.1', 3, T0 + 100), false);
    assert.strictEqual(limiter.check('10.0.0.1', 3, T0 + 200), false);
    // The fourth request inside the window pushes the client over the limit.
    assert.strictEqual(limiter.check('10.0.0.1', 3, T0 + 300), true);
    // The bucket expired, so the client starts a fresh window.
    assert.strictEqual(limiter.check('10.0.0.1', 3, T0 + 5000), false);
    assert.strictEqual(limiter.size, 1);
  });

  it('never grows past the configured client cap', () => {
    const limiter = createRateLimiter({ maxClients: 8, sweepIntervalMs: 60000 });
    for (let i = 0; i < 500; i++) {
      limiter.check(`192.168.${Math.floor(i / 256)}.${i % 256}`, 5, T0 + i);
    }
    assert.strictEqual(limiter.maxClients, 8);
    assert.strictEqual(limiter.size, 8);
  });

  it('evicts idle clients before active ones', () => {
    const limiter = createRateLimiter({ maxClients: 3, sweepIntervalMs: 60000 });
    assert.strictEqual(limiter.check('steady', 5, T0), false);

    for (let i = 0; i < 100; i++) {
      limiter.check('steady', 1000, T0 + 10 + i);
      limiter.check(`churn-${i}`, 1000, T0 + 10 + i);
    }
    assert.ok(limiter.size <= 3);

    // A still lower limit only trips if the steady bucket survived the churn,
    // because an evicted bucket would come back empty.
    assert.strictEqual(limiter.check('steady', 5, T0 + 5000), true);
  });

  it('falls back to defaults for invalid configuration', () => {
    const limiter = createRateLimiter({ maxClients: 0, windowMs: -5, sweepIntervalMs: 'abc' });
    assert.ok(limiter.maxClients > 0);
    limiter.check('10.0.0.1', 1, T0);
    assert.strictEqual(limiter.size, 1);
  });
});

describe('API Server rate limiting', () => {
  it('answers 429 once the client exceeds the configured limit', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ rateLimit: 3 });
    try {
      const statuses = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await get(`http://127.0.0.1:${port}/api/info`)).status);
      }
      assert.deepStrictEqual(statuses, [200, 200, 200, 429, 429]);

      // Health probes stay reachable while the client is throttled.
      const health = await get(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(health.status, 200);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not throttle when the limit is 0', async () => {
    const { server, dir, port } = await startOnEphemeralPort({ rateLimit: 0 });
    try {
      for (let i = 0; i < 5; i++) {
        const { status } = await get(`http://127.0.0.1:${port}/api/info`);
        assert.strictEqual(status, 200);
      }
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a separate store per server instance', async () => {
    const first = await startOnEphemeralPort({ rateLimit: 1 });
    const second = await startOnEphemeralPort({ rateLimit: 1 });
    try {
      const a = await get(`http://127.0.0.1:${first.port}/api/info`);
      const aAgain = await get(`http://127.0.0.1:${first.port}/api/info`);
      const b = await get(`http://127.0.0.1:${second.port}/api/info`);
      assert.strictEqual(a.status, 200);
      assert.strictEqual(aAgain.status, 429);
      assert.strictEqual(b.status, 200);
    } finally {
      await closeServer(first.server);
      await closeServer(second.server);
      fs.rmSync(first.dir, { recursive: true, force: true });
      fs.rmSync(second.dir, { recursive: true, force: true });
    }
  });

  it('applies the configured client cap to the server store', async () => {
    const { server, dir, port } = await startOnEphemeralPort({
      rateLimit: 1000,
      rateLimitMaxClients: 4
    });
    try {
      assert.strictEqual(server.rateLimiter.maxClients, 4);
      for (let i = 0; i < 50; i++) {
        server.rateLimiter.check(`10.1.${Math.floor(i / 256)}.${i % 256}`, 5);
      }
      assert.strictEqual(server.rateLimiter.size, 4);

      const { status } = await get(`http://127.0.0.1:${port}/api/info`);
      assert.strictEqual(status, 200);
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('API Server CORS origins', () => {
  it('trusts exact local origins and rejects lookalike hosts', async () => {
    const { server, dir, port } = await startOnEphemeralPort();
    const base = `http://127.0.0.1:${port}/api/info`;
    try {
      const local = await getOrigin(base, { Origin: 'http://localhost:3000' });
      assert.strictEqual(local.allowOrigin, 'http://localhost:3000');

      const loopback = await getOrigin(base, { Origin: 'http://127.0.0.1:8080' });
      assert.strictEqual(loopback.allowOrigin, 'http://127.0.0.1:8080');

      const lookalike = await getOrigin(base, { Origin: 'http://localhost.attacker.example' });
      assert.strictEqual(lookalike.allowOrigin, 'null');

      const foreign = await getOrigin(base, { Origin: 'https://evil.example' });
      assert.strictEqual(foreign.allowOrigin, 'null');

      const none = await getOrigin(base);
      assert.strictEqual(none.allowOrigin, '*');
    } finally {
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors a comma-separated origin allowlist', async () => {
    const { server, dir, port } = await startOnEphemeralPort();
    const base = `http://127.0.0.1:${port}/api/info`;
    process.env.FEMTOCHAIN_CORS_ORIGIN = 'http://localhost:3000, https://app.example';
    try {
      const allowed = await getOrigin(base, { Origin: 'https://app.example' });
      assert.strictEqual(allowed.allowOrigin, 'https://app.example');

      const denied = await getOrigin(base, { Origin: 'https://attacker.example' });
      assert.strictEqual(denied.allowOrigin, 'null');
    } finally {
      delete process.env.FEMTOCHAIN_CORS_ORIGIN;
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores an allowlist that only contains separators', async () => {
    const { server, dir, port } = await startOnEphemeralPort();
    const base = `http://127.0.0.1:${port}/api/info`;
    process.env.FEMTOCHAIN_CORS_ORIGIN = ' , ';
    try {
      const none = await getOrigin(base);
      assert.strictEqual(none.allowOrigin, '*');

      const local = await getOrigin(base, { Origin: 'http://localhost:3000' });
      assert.strictEqual(local.allowOrigin, 'http://localhost:3000');
    } finally {
      delete process.env.FEMTOCHAIN_CORS_ORIGIN;
      await closeServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
