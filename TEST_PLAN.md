Full test plan for FemtoCoin
============================

This project has a full test suite covering the main blockchain modules, the wallet flow, the API, and the networking support layer.

Core modules
------------
- lib/crypto.js: hashing, key generation, signing, verification
- lib/unit.js: unit conversion and bigint formatting
- lib/transaction.js: transaction hashing, signing, validation, serialization
- lib/block.js: block hashing, PoW, protobuf encode/decode, size limits
- lib/chain.js: block validation, reward logic, persistence, replacement rules
- lib/wallet.js: wallet creation, encrypted keystore behavior, input validation
- lib/node.js: peer communication, mempool handling, peer limits
- lib/peer.js: socket metadata and message send semantics
- server/api.js: HTTP API behavior, auth enforcement, rate limiting, CORS

Test files
----------
- test/crypto.test.js
- test/unit.test.js
- test/transaction.test.js
- test/block.test.js
- test/chain.test.js
- test/wallet.test.js
- test/node.test.js
- test/peer.test.js
- test/api.test.js

Coverage intent
---------------
The suite verifies:
- deterministic hash and cryptographic correctness
- transaction and block validation rules
- chain persistence and replacement behavior
- wallet file safety and encrypted keystore handling
- API request and error handling
- oversized API request bodies are rejected with 413 rather than buffered
- HTTP header/request/keep-alive timeouts are configured and stalled clients are dropped
- rate limit buckets are swept when they expire and evicted once the client cap is hit
- health check verdicts are refreshed by a background timer, probes never walk the chain, and the timer stops when the server closes
- setting the health refresh interval to 0 disables the timer and validates the chain on every probe
- health responses report cache age, last refresh time, and refresh duration
- failed health refreshes are counted, timestamped, and retained in a rolling history window that forgets old failures
- the health probe verifies the chain data directory is writable, reports the storage verdict in the response, and returns 503 when a probe write fails
- free space on the chain data volume is reported with a configurable low-space warning that does not fail readiness
- free inode headroom is reported separately from free bytes, warns below its own threshold without failing readiness, and is reported as unknown on platforms that do not expose inode counts
- storage probe writes are timed with a monotonic clock, report their duration even on failure, and set a configurable slow write warning without failing readiness
- consecutive slow probe writes are counted across refreshes, cleared by a fast refresh, and reported without failing readiness
- consecutive low space and low inode warnings are counted independently, cleared by a healthy sample, and left alone when statfs provides no sample
- low space and low inode episodes record when they start and end, keep the duration of the running or most recent episode, and only close on a real healthy sample
- slow write episodes record when they start and end, keep the duration of the running or most recent episode, and only close on a real fast sample
- an empty statfs result is reported as unknown storage headroom without failing readiness
- blank numeric settings fall back to defaults instead of disabling a threshold or the health cache
- each server instance keeps its own rate limit store
- CORS responses only trust configured or exact local origins
- node-level limits for peer and message abuse
- peer metadata and communication logic

Execution
---------
Run the full suite with:

```bash
node --test
```

Recommended CI usage:

```bash
npm test
npm run typecheck
npm run audit
```
