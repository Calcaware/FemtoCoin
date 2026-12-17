# TODO - FemtoCoin Project

## Project Status
- ✅ All 167 tests pass
- ✅ TypeScript typecheck passes with strict mode
- ✅ `npm audit` reports 0 vulnerabilities (protobufjs upgraded)
- ✅ Phase 1 (hardening) from UPGRADE_PLAN.md is complete
- ✅ Wallet path traversal validation implemented
- ✅ API auth and rate limiting implemented
- ✅ Rate limit store is swept and capped so it cannot grow without bound
- ✅ Health/status endpoint implemented (`GET /health`)
- ✅ API request body size capped (`413 Payload Too Large`)
- ✅ HTTP server timeouts implemented (slowloris protection)
- ✅ Health check verdicts are refreshed on a background timer, so probes never walk the chain
- ✅ `GET /health` reports cache age, last refresh time, and refresh duration so stale verdicts are visible
- ✅ Health refresh history records failed refreshes in a rolling window so flapping readiness stays visible
- ✅ Health probe checks that the chain data directory is writable, so a read-only or full volume reports unhealthy before block writes fail
- ✅ Health endpoint reports free space on the chain data volume and warns below a configurable threshold before writes start failing
- ✅ Health endpoint reports free inode headroom on the chain data volume, warns below a configurable threshold, and reports unknown counts explicitly on platforms that do not expose them
- ✅ Health endpoint times the probe write and warns when it exceeds a configurable latency threshold
- ✅ Health endpoint counts consecutive slow probe writes and exposes the current streak, worst streak, and total slow samples
- ✅ Health endpoint tracks sustained low space and low inode warnings independently of each other
- ✅ Health endpoint timestamps low space and low inode episodes, so an ongoing outage is distinguishable from repeated short dips
- ✅ Health endpoint timestamps slow write episodes, so a sustained slow volume is distinguishable from a single stall
- ✅ Health endpoint tracks readiness transitions, current run length, and the last transition time so flapping stays visible after old refresh samples rotate out

## Phase 1: Completed ✅
- [x] Upgrade protobufjs to patched version (8.8.0+)
- [x] Add wallet name validation to prevent path traversal
- [x] Add API bearer token auth via `FEMTOCHAIN_API_TOKEN`
- [x] Add configurable API rate limiting
- [x] Add peer/message/chain size limits in node layer
- [x] Add security regression tests (wallet validation, API auth)

## Phase 2: Operational Hardening (High Priority)

### P2P & Network Security
- [ ] **Add TLS support for WebSocket (wss://)** - Support TLS for peer-to-peer connections, either direct TLS or via reverse proxy configuration
- [ ] **Implement peer allowlist/blocklist** - Add configurable allowlist for trusted peers and blocklist for abusive ones
- [ ] **Add peer reputation system** - Track peer behavior (invalid blocks, spam, timeouts) and score peers accordingly
- [ ] **Validate peer identities** - Add cryptographic peer authentication before trusting chain data
- [x] **Restrict CORS to trusted origins** - Replace wildcard CORS with configurable allowlist (default to safer model). Only exact `localhost` and `127.0.0.1` origins are trusted by default (lookalike hosts such as `http://localhost.attacker.example` are rejected), and `FEMTOCHAIN_CORS_ORIGIN` accepts a comma-separated list of allowed origins.

### Infrastructure & Operations
- [ ] **Add structured logging** - Replace console.log with structured logging (levels, timestamps, context) for better observability
- [ ] **Add metrics collection** - Track blocks mined, peer counts, rejected messages, validation failures, mempool size
- [x] **Add health check endpoint** - Lightweight health/status endpoint for monitoring and load balancers (`GET /health`, `GET /api/health`)
- [x] **Cache health check results** - `GET /health` no longer walks the whole chain on every unauthenticated probe. `createHealthCache()` in `server/api.js` holds the chain-derived verdict (validity, height, latest hash) for a short TTL (default 1000 ms, `FEMTOCHAIN_API_HEALTH_TTL` or `--health-ttl`, 0 disables caching), while `uptime` and `timestamp` are still produced per request. The cache lives on the server instance as `server.healthCache` and exposes `reset()` for forced revalidation.
- [x] **Revalidate health checks in the background** - `createHealthCache()` in `server/api.js` now owns a refresh timer. It computes one verdict at startup and then refreshes it every `FEMTOCHAIN_API_HEALTH_TTL` milliseconds (default 1000, `--health-ttl`), while `GET /health` only reads the last result, so request latency no longer depends on chain length. The timer is stopped when the server closes, a producer failure is reported as an unhealthy chain instead of killing the timer, and a TTL of 0 still disables the timer and validates on every request. `reset()` revalidates immediately.
- [x] **Expose health cache freshness** - The background refresh hides chain walks from probes, so the cache now tracks the last refresh time and duration. `GET /health` includes a `healthCache` object with `ttlMs`, `ageMs`, `lastRefreshAt`, `lastRefreshDurationMs`, `validations`, and `running`, making a slow or stalled refresh visible to monitoring. `createHealthCache().snapshot()` accepts a clock so age can be sampled against a known time.
- [x] **Track health refresh history** - `createHealthCache()` in `server/api.js` now keeps a bounded, oldest-first window of recent refresh outcomes (default 20, `historySize`). A refresh counts as failed when the producer throws or returns a chain-invalid verdict, and totals are kept separately from the window. `GET /health` exposes `failures`, `recentFailures`, `recentSamples`, `historySize`, `lastRefreshFailed`, `lastSuccessAt`, and `lastFailureAt` in its `healthCache` object, so one failure followed by a success no longer disappears.
- [x] **Check storage readiness** - `GET /health` now verifies the chain data directory can still accept writes by creating and removing a tiny probe file on each refresh. The response includes a `storage` object with `writable`, `path`, and `error`, and a write failure returns `503` and counts as a failed refresh, so a read-only, full, or mispermissioned volume is reported before block writes start failing.
- [x] **Report free space headroom** - `GET /health` now samples free space with `statfs` on each refresh and includes `freeBytes`, `minFreeBytes`, `lowSpace`, and `freeBytesError` in its `storage` object. The threshold defaults to 64 MiB (`FEMTOCHAIN_API_MIN_FREE_BYTES` or `--min-free-bytes`, 0 disables the warning) and low space sets `lowSpace` while readiness stays `200`, so a filling volume is visible before the writability probe starts failing.
- [x] **Report inode headroom** - `GET /health` now samples inode usage with `statfs` on each refresh, because a volume can run out of inodes while bytes remain. The `storage` object adds `freeInodes`, `minFreeInodes`, `lowInodes`, and `inodeError`. The threshold defaults to 1000 free inodes (`FEMTOCHAIN_API_MIN_FREE_INODES` or `--min-free-inodes`, 0 disables the warning) and low inodes set `lowInodes` while readiness stays `200`. Platforms that do not expose inode counts report `freeInodes` as null with an explanation instead of a false shortage, and byte accounting is unaffected by a missing inode count.
- [x] **Measure storage write latency** - `checkStorageWritable()` in `server/api.js` now times each probe write with a monotonic clock and reports `writeDurationMs`, `maxWriteMs`, and `slowWrite` in the `storage` object of `GET /health`. The threshold defaults to 100 ms (`FEMTOCHAIN_API_MAX_WRITE_MS` or `--max-write-ms`, 0 disables the warning) and a slow write sets `slowWrite` while readiness stays `200`, matching the other resource warnings. The write is timed even when it fails so monitoring can tell a fast rejection from a stall. A blank configuration value is now treated as missing instead of zero, which previously could silently disable a threshold or the health cache.
- [x] **Track sustained slow writes** - `createHealthCache()` in `server/api.js` now counts consecutive slow probe writes from the storage verdict and exposes `slowWriteStreak`, `longestSlowWriteStreak`, and `slowWrites` in the `healthCache` object of `GET /health`. A fast refresh clears the current streak, while a refresh with no storage sample leaves it alone because it gives no evidence of recovery. Readiness stays `200` because a slow volume is still writable.
- [x] **Track sustained resource warnings** - `createHealthCache()` now applies the same streak tracking to low free space and low inode warnings, exposing `lowSpaceStreak`, `longestLowSpaceStreak`, `lowSpaceWarnings`, `lowInodeStreak`, `longestLowInodeStreak`, and `lowInodeWarnings` in `GET /health`. The two warnings are tracked independently; a healthy reading clears that warning's current run, while a missing `statfs` reading leaves it untouched. Readiness stays `200` because pressure alone does not stop block writes. An empty `statfs` result is now reported as unknown headroom instead of a write failure.
- [x] **Timestamp resource warning episodes** - `createHealthCache()` in `server/api.js` now records when a low space or low inode streak begins and ends. The `healthCache` object of `GET /health` adds `lowSpaceEpisodeStartedAt`, `lowSpaceEpisodeEndedAt`, `lowSpaceEpisodeDurationMs`, `longestLowSpaceEpisodeDurationMs`, and `lowSpaceEpisodes`, plus the `lowInodeEpisodeStartedAt`, `lowInodeEpisodeEndedAt`, `lowInodeEpisodeDurationMs`, `longestLowInodeEpisodeDurationMs`, and `lowInodeEpisodes` equivalents. An episode starts on the first warned sample and ends on the first healthy one, so a gap in `statfs` samples does not split one episode in two. The duration is the elapsed time of the running episode, or the final length of the most recent one after it ends, and readiness stays `200` throughout.
- [x] **Timestamp slow write episodes** - `createHealthCache()` in `server/api.js` now records when a slow write episode begins and ends, matching the low space and low inode tracking. The `healthCache` object of `GET /health` adds `slowWriteEpisodes`, `slowWriteEpisodeStartedAt`, `slowWriteEpisodeEndedAt`, `slowWriteEpisodeDurationMs`, and `longestSlowWriteEpisodeDurationMs`. An episode starts on the first slow probe write and ends on the first fast one, a refresh with no storage sample leaves it open, and readiness stays `200` throughout.
- [x] **Track readiness transitions** - `createHealthCache()` in `server/api.js` now records when the readiness verdict flips between healthy and unhealthy. The `healthCache` object of `GET /health` exposes `status`, `lastTransitionAt`, `currentRunLength`, `healthyTransitions`, `unhealthyTransitions`, and `transitions`, so flapping stays visible after older refresh samples rotate out of the rolling history window.
- [ ] **Track longest healthy and unhealthy runs** - Record the longest consecutive healthy and unhealthy refresh runs in `createHealthCache()` and expose them in the `healthCache` object, so operators can see the worst outage length and the best stable window without scanning external logs.
- [ ] **Harden Docker containers** - Run as non-root user, add HEALTHCHECK in Dockerfile, proper volume permissions
- [ ] **Improve error handling** - Consistent error reporting and graceful degradation across modules

### Security Testing
- [ ] **Add malicious peer tests** - Simulate invalid JSON, oversized payloads, malformed blocks, chain forks from bad actors
- [ ] **Add DoS/spam resistance tests** - Test rate limiting, peer connection quotas, mempool flooding
- [ ] **Add edge case validation tests** - Test boundary conditions for blocks, transactions, difficulty

## Phase 3: TypeScript Migration (Medium Priority)

### Core Modules (In Progress)
- [x] `src/crypto.ts` - Cryptographic primitives
- [x] `src/transaction.ts` - Transaction model with protobuf serialization
- [x] `src/block.ts` - Block model with PoW mining
- [x] `src/chain.ts` - Blockchain state machine
- [x] `src/unit.ts` - Unit conversion utilities

### Remaining TypeScript Conversions
- [ ] **Convert `lib/wallet.js` → `src/wallet.ts`** - Add proper types for keystore formats, crypto operations
- [ ] **Convert `lib/node.js` → `src/node.ts`** - Add types for peer management, message passing, event handling
- [ ] **Convert `lib/peer.js` → `src/peer.ts`** - Type peer connections and message envelopes
- [ ] **Convert `lib/api.js` → `src/api.ts` (or `server/api.ts`)** - Type HTTP handlers, request/response
- [ ] **Convert CLI (`index.js`)** - Consider migrating to TypeScript or maintain JS wrapper
- [ ] **Update build pipeline** - Ensure dist/ outputs are used by runtime, or update imports to use built modules
- [ ] **Add strict CI typecheck** - Enforce `tsc --noEmit` in CI pipeline
- [ ] **Improve type definitions** - Add interfaces for all domain entities (Transaction, Block, Wallet, Peer, etc.)

## Phase 4: Long-term Production Readiness (Low Priority)

### Scalability & Performance
- [ ] **Implement chain pruning/snapshots** - Allow pruning old blocks while preserving recent state for long-term operation
- [ ] **Add state snapshots** - Periodic snapshot of UTXO/account state to speed up sync
- [ ] **Optimize chain storage** - Consider improvements to binary persistence format
- [ ] **Add mempool eviction policy** - Age-based or fee-based eviction to prevent unbounded growth

### Architecture Improvements
- [ ] **Separate explorer from node API** - Isolate read-only explorer traffic from control-plane operations
- [ ] **Modularize node components** - Split into clearer boundaries: network, consensus, wallet, persistence, RPC/API
- [ ] **Add formal state machine** - Model mempool, block validation, and sync states explicitly
- [ ] **Implement event system** - Cleaner pub/sub for block mined, tx added, peer connected events

### DevOps & Release
- [ ] **Add CI/CD pipeline** - Automated tests, typecheck, linting, security scanning on PRs
- [ ] **Add release automation** - Semantic versioning, changelog generation
- [ ] **Add integration tests for network behavior** - Multi-node integration tests with actual WebSocket connections
- [ ] **Security scanning in CI** - Regular `npm audit`, dependency updates, SAST

## Code Quality & Documentation

- [ ] **Remove the dead `lib/api.js` duplicate** - `lib/api.js` is unreferenced dead code (only `server/api.js` is loaded) that duplicates the API surface but omits the auth, CORS allowlist, and rate-limiting hardening. Delete it or consolidate everything into one API implementation so the insecure variant cannot be shipped by mistake.
- [x] **Cap API request body size** - `readBody()` in `server/api.js` now reads with a fixed maximum length (default 1 MiB, configurable via `FEMTOCHAIN_API_MAX_BODY` or `--max-body`) and returns `413 Payload Too Large` for oversized bodies instead of buffering them in memory.
- [x] **Add HTTP server timeouts** - `headersTimeout`, `requestTimeout`, and `keepAliveTimeout` are now set on the API server (configurable via `FEMTOCHAIN_API_HEADERS_TIMEOUT`, `FEMTOCHAIN_API_REQUEST_TIMEOUT`, `FEMTOCHAIN_API_KEEPALIVE_TIMEOUT`, and `FEMTOCHAIN_API_CONNECTIONS_CHECK_INTERVAL`) so slow or stalled clients cannot hold connections open indefinitely.
- [x] **Bound the API rate-limit store** - The `RATE_LIMIT_STORE` map in `server/api.js` only ever grew: every distinct client IP created a permanent entry, so a large or spoofed address space could slowly exhaust memory. `createRateLimiter()` now owns a per-server store that sweeps buckets once their window expires, caps tracked clients with `FEMTOCHAIN_API_RATE_LIMIT_MAX_CLIENTS` (default 10000, `--rate-limit-clients`), and evicts the least recently used client when the cap is reached.
- [ ] **Add ESLint/Prettier** - Consistent code style enforcement
- [ ] **Improve inline documentation** - Add JSDoc/TSDoc comments for public APIs
- [ ] **Update README with hardening guide** - Document security best practices, env vars, production setup
- [ ] **Create API documentation** - Document REST endpoints with examples
- [ ] **Add contributing guidelines** - CONTRIBUTING.md with development workflow

## Environment Configuration Reference

Key environment variables for hardened deployments:
- `FEMTOCHAIN_API_TOKEN` - Bearer token for API auth
- `FEMTOCHAIN_API_RATE_LIMIT` - Requests per minute (default varies, set to 0 to disable)
- `FEMTOCHAIN_API_RATE_LIMIT_MAX_CLIENTS` - Maximum client buckets tracked by the rate limiter (default 10000, least recently used entries are evicted)
- `FEMTOCHAIN_API_MAX_BODY` - Maximum API request body size in bytes (default 1048576)
- `FEMTOCHAIN_API_HEADERS_TIMEOUT` - Milliseconds allowed to receive request headers (default 60000)
- `FEMTOCHAIN_API_REQUEST_TIMEOUT` - Milliseconds allowed for the whole request (default 300000)
- `FEMTOCHAIN_API_KEEPALIVE_TIMEOUT` - Milliseconds an idle keep-alive socket is retained (default 5000)
- `FEMTOCHAIN_API_CONNECTIONS_CHECK_INTERVAL` - Milliseconds between timeout sweeps of open connections (default 30000)
- `FEMTOCHAIN_API_HEALTH_TTL` - Milliseconds between background health refresh runs (default 1000, set to 0 to disable the timer and validate on every request)
- `FEMTOCHAIN_API_MIN_FREE_BYTES` - Free space warning threshold for the chain data volume in bytes (default 67108864, set to 0 to disable the warning)
- `FEMTOCHAIN_API_MIN_FREE_INODES` - Free inode warning threshold for the chain data volume (default 1000, set to 0 to disable the warning)
- `FEMTOCHAIN_API_MAX_WRITE_MS` - Slow write warning threshold for the health probe on the chain data volume in milliseconds (default 100, set to 0 to disable the warning)
- `FEMTOCHAIN_CORS_ORIGIN` - Allowed CORS origins (comma-separated)
- `FEMTOCHAIN_SECURE_WALLETS` - Require encrypted wallets by default (1/0)
- `FEMTOCHAIN_MAX_PEERS` - Maximum concurrent peer connections
- `FEMTOCHAIN_MAX_CHAIN_LENGTH` - Maximum chain length from peers
- `FEMTOCHAIN_SECURE_WALLETS_DIR` - Restrict wallet directory permissions

---

*This TODO is based on PROJECT_REVIEW.md, UPGRADE_PLAN.md, and the current codebase state.*