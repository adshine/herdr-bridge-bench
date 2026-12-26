# Herdr Core Bridge: Node.js vs Rust vs Blood

Verified. All three bridges passed the same 42 contract checks with the same JSON shapes before any speed test. Every number in the results tables comes from `results.json`. The Mac was in normal use, not idle, so trust the large gaps and ignore the small ones.

## The answer

- **Rust is the best all-round result.** It starts in 6.6 ms, ships as a 3.8 MB file, and handles about 2x the reads and 3x the writes of Node.
- **Blood is close to Rust on speed and lighter after load.** It matches Rust on reads and uses about half of Rust's memory after load. It has slower worst-case writes, and it is pre-alpha software.
- **Node is the slowest and largest, but still quick.** It served 9,759 reads per second with a p99 of 3.6 ms, in the least code.
- These results do not show that Herdr Pocket needs a rewrite. We did not measure whether bridge speed limits the real app.

## Results

Medians. Bold marks a lead that held in both full runs.

| Measure | Node.js | Rust | Blood |
| --- | ---: | ---: | ---: |
| Cold start to `/health` 200 | 55.1 ms | **6.6 ms** | 49.2 ms |
| Size to ship | 111.7 MB | **3.8 MB** | 6.2 MB |
| Idle memory (RSS) | 53.4 MB | **5.8 MB** | 7.2 MB |
| Idle memory (macOS footprint) | 20.1 MB | 3.1 MB | **2.4 MB** |
| Memory after load (RSS) | 77.7 MB | 19.8 MB | **10.9 MB** |
| Memory after load (macOS footprint) | 40.8 MB | 17.0 MB | **5.6 MB** |
| Clean release build | none | 45.8 s | **19.6 s** |
| One-line edit check | 29 ms (syntax only) | 319 ms | **127 ms** |
| Lines of code | **468** | 813 | 794 |

For the one-line check, bold compares Rust and Blood only. `node --check` looks at syntax and does not check types.

| Traffic | Node.js | Rust | Blood |
| --- | ---: | ---: | ---: |
| SQLite reads per second | 9,759 | 18,891 | 18,684 |
| Read p50 / p95 / p99 | 1.45 / 2.89 / 3.63 ms | 0.78 / 1.60 / 2.83 ms | 0.79 / 1.53 / 1.67 ms |
| Writes per second, 60 WebSocket clients | 2,787 | **8,281** | 6,590 |
| Write p50 / p99 | 5.63 / 8.42 ms | 1.82 / **5.32** ms | **0.97** / 20.59 ms |
| Last of 30,000 broadcasts delivered | 182 ms | **62 ms** | 78 ms |
| WebSocket ping p50 / p99 | 0.056 / 0.109 ms | 0.046 / 0.088 ms | 0.039 / 0.098 ms |
| Run `seq 1 200` and stream it | 2.9 ms | 2.3 ms | 2.0 ms |

How to read these:

- **Reads:** Rust and Blood are tied.
- **Writes:** Blood's typical write is the fastest, but its slowest 1% is the worst, at about 21 ms. That tail appeared in every pass (lowest pass: 16.5 ms). We did not find the cause.
- **Pings and subprocess:** treat these as ties. The subprocess order changed between the two full runs.
- **Broadcasts:** each bridge delivered all 450,000 across 15 passes, in the same order to every client.

## The real production bridge, for context only

The installed Herdr Pocket bridge does far more than this contract, so it is not ranked above.

| Full production Node bridge | |
| --- | ---: |
| Source without tests | 47,944 lines in 85 files, 2.1 MB |
| Node binary inside the app | 225.2 MB |
| Memory (RSS), 5 samples | 71.2 MB median, 66.1 to 113.4 MB |
| Memory (macOS footprint), 5 samples | 129.7 MB median, 126.2 to 157.9 MB |

The app ships a larger Node binary (225.2 MB) than the one used in the benchmark (111.7 MB). Both report v22.22.0.

## Method

- **Machine:** Apple M1 Pro, 10 cores, 16 GB, macOS 27.3 (26C62), on battery, low power mode off.
- **Versions:** Node v22.22.0, rustc 1.100.0, Blood 0.0.23 (#d1b78d0b).
- **Load average at the start:** 19 for builds, 52 for edit checks, 31 for speed.
- **Order:** one bridge at a time, fully stopped before the next. The order rotated each round so background work was shared out.
- **Noise gate:** before each speed pass, a server that does no work was tested. If it managed under 50,000 requests per second, the harness waited. This never looks at a bridge, so it cannot favour one. It waited 4.3 s in total, and no pass started below the limit.
- **Load client limit:** 70,094 requests per second against that empty server, well above every bridge.
- **Cold start:** 10 launches each, new process and new database. One earlier launch was discarded because macOS scans new binaries.
- **Traffic:** 15 passes each, on a new database. 500 warm-up reads and 500 warm-up writes, then 2,000 reads of 50 panes (7.4 KB) and 500 writes, both over 16 connections.
- **Live clients:** 60 subscribers in a separate process. Then 500 pings, one at a time, and 20 subprocess runs.
- **Memory:** idle is after one health check. "After load" is measured with the 60 clients still connected, so it is not the peak.
- **Builds:** 3 clean builds each, with dependencies already downloaded. Rust used thin LTO and one codegen unit, which slows the build.
- **Edit checks:** 5 one-line edits each, on copies. The Rust and Blood source folders are unchanged, confirmed by checksum.
- **Lines of code:** no tests, comments or blanks.

The Node bridge uses only built-in modules, like the production bridge. It uses `node:sqlite` with the same WAL mode, sync setting and index as the others.

## Caveats

- **Different database engines.** Blood uses its own rewrite of SQLite. Rust and Node use the SQLite C library. The read and write tests compare databases as well as languages.
- **Different designs.** Node runs database calls on its main thread. Rust hands them to worker threads.
- **A busy laptop.** An earlier full run without the noise gate is in `results-run1-noisy.json`. The same bridge led on cold start, memory, writes per second and write p99. Its absolute speeds were lower.
- **Short bursts.** There was no long soak, slow network, Linux or Intel test.
- **The edit check is the best case.** Blood's build log measured 1.3 to 1.4 s after edits to larger modules. We did not run that test for Rust.
- **The author.** Claude Opus wrote the bridges and this benchmark. An expert in any of the three could probably improve theirs.

## What the build logs say

These points come from each `BUILD-LOG.md` and were not measured again here.

**Rust**

- No compiler or library bugs, and no workarounds.
- `rustfmt` and `clippy` were missing from the toolchain, so clippy was not run.

**Blood, the good parts**

- HTTP, SQLite, WebSocket framing, subprocesses and JSON all come from one project. No C code was needed.
- No compiler crash or wrong output was found.
- The compiler refused every forgotten socket and task before the program ran.

**Blood, the rough parts**

- **URL decoding:** a route parameter comes back undecoded, so `p%202` never becomes `p 2`. The docs do not mention it, and only a live test caught it. The log calls this a papercut, not a compiler bug.
- **Ownership:** connecting tasks in `main.blood` took five rounds, more than the rest of the server combined.
- **Slow clients:** memory reached 485 MB with 200 clients during a burst of 8 million events, because output queues for slow readers. This bridge drops a client that falls 16 MB behind.
- **Maturity:** Blood calls itself pre-alpha, and its cryptography is unaudited. The token check and WebSocket handshake use it.

## Run it again

```sh
node run.mjs build       # about 4 minutes
node run.mjs check
node run.mjs contract
node run.mjs speed       # about 40 seconds
PROD_BRIDGE=<path to the production bridge source> node run.mjs production
node card.mjs
node run.mjs clean
```
