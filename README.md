# herdr-bridge-bench

The core of the Herdr Pocket bridge, built against one [contract](contract.md) in **Node.js**, **Rust**, **[Blood](https://github.com/anomalyco/blood) v0.0.23** and **C++23**. Each one serves the same HTTP API, stores data in SQLite (WAL mode), streams to 60 live WebSocket clients and runs subprocesses.

## Part 2: Adding C++23 (Apple Clang 21 vs FTLC 0.4.23)

A fourth bridge, written in C++23 and built from the same source by two compilers: Apple Clang and [FTLC](https://rysana.com/ftlc). All five builds passed the same 42 contract checks before any speed test.

![Benchmark results for Node.js, Rust, Blood, C++ with Clang and C++ with FTLC](bench/herdr-bridge-benchmark-5way-card.png)

- **FTLC builds the whole C++ bridge, SQLite included, in 0.71 s.** Clang takes 18.81 s for the same files.
- **The two C++ builds run at close to the same speed.** FTLC was slightly ahead on reads and writes, but the ranges overlap.
- **C++ was the fastest and lightest here, with the most code.** Much of that probably comes from the bridge's design, not the language.

Medians on an Apple M1 Pro (16 GB, macOS 27.3). Bold marks the best build, size and code numbers.

| Measure | Node.js | Rust | Blood | C++ (Clang) | C++ (FTLC) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Contract checks | 42/42 | 42/42 | 42/42 | 42/42 | 42/42 |
| Full clean build | none | 40.10 s | 25.19 s | 18.81 s | **0.71 s** |
| Clean build, CPU time | none | 102.07 s | 102.65 s | 28.94 s | **2.35 s** |
| One-line edit to new binary | none | 12.11 s | 0.83 s | 1.44 s | **0.68 s** |
| One-line edit, CPU time | none | 24.29 s | **0.50 s** | 1.22 s | 2.28 s |
| Size to ship | 111.7 MB | 3.8 MB | 6.2 MB | **2.1 MB** | 2.3 MB |
| Cold start | 67.3 ms | 8.1 ms | 57.2 ms | 12.0 ms | 8.3 ms |
| Idle memory (RSS) | 53.4 MB | 5.8 MB | 7.2 MB | 3.5 MB | 3.6 MB |
| Memory after load (RSS) | 78.0 MB | 19.8 MB | 10.8 MB | 5.0 MB | 4.5 MB |
| SQLite reads per second | 9,067 | 17,346 | 17,949 | 27,390 | 29,906 |
| Read p99 | 3.95 ms | 3.12 ms | 1.94 ms | 1.41 ms | 1.18 ms |
| Writes per second, 60 WebSocket clients | 2,515 | 7,384 | 6,906 | 13,256 | 14,725 |
| Write p50 | 6.17 ms | 1.98 ms | 0.98 ms | 0.90 ms | 0.85 ms |
| Write p99 | 9.27 ms | 7.54 ms | 19.56 ms | 3.54 ms | 2.96 ms |
| Peak memory, 200 stalled clients (footprint) | 48 MB | 38 MB | 475 MB | 177 MB | 215 MB |
| Lines of code | **468** | 813 | 794 | 1,720 | 1,720 |

Node's size is its runtime plus the scripts. Blood's one-line edit is in a tiny file, its best case; the same test in a larger file took 5.0 s. Rust kept its memory low in the stalled client test by disconnecting clients that fell behind.

The full tables, method and caveats are in [BENCHMARK-REPORT-5WAY.md](bench/BENCHMARK-REPORT-5WAY.md). The raw data is in [results-5way.json](bench/results-5way.json), with an earlier run in [results-5way-run1.json](bench/results-5way-run1.json).

### Caveats for Part 2

- **FTLC on macOS is experimental.** This is one program on one Mac.
- **Five programs, not five languages.** The C++ bridge uses one thread and its own HTTP, JSON and WebSocket code, which has had far less use than the libraries in the other bridges.
- **The C++ bridge can drop stalled clients.** In a trial before the official run, the Clang build dropped 42 of 200. It did not happen in the official runs, and the cause is not proven.

### Reproduce Part 2

SQLite 3.55.0 is included, so the C++ bridge builds with no downloads. You need the Xcode command line tools, and FTLC at `~/.ftlc/bin/ftlc` for the second build.

```sh
cd cpp-bridge
make -j clang            # build/bridge-clang
make ftlc                # build/bridge-ftlc
./build/bridge-clang --port 18790 --db ./bridge.sqlite --token bench-secret-token
```

To run the whole benchmark, install everything listed under [Reproduce Part 1](#reproduce-part-1) and FTLC, then start from the repository root:

```sh
(cd rust-bridge && cargo fetch --locked)
node bench/run.mjs build --5way      # clean release builds
node bench/run.mjs check --5way      # one-line edit checks, sizes, line counts
node bench/run.mjs edit --5way       # one-line edit to a new binary
node bench/run.mjs contract --5way   # the 42 checks on each bridge
node bench/run.mjs speed --5way      # cold start, memory, throughput, latency
node bench/run.mjs slow --5way       # 200 clients that stop reading
node bench/card-5way.mjs             # redraw the chart (needs Google Chrome)
node bench/run.mjs clean --5way      # delete the temporary work folder
```

Each stage updates `bench/results-5way.json`.

## Part 1: Node.js, Rust and Blood

All three passed the same 42 contract checks before any speed test.

![Benchmark results for Node.js, Rust and Blood](bench/herdr-bridge-benchmark-card.png)

### Part 1 results

Medians on an Apple M1 Pro (16 GB, macOS 27.3). Bold marks a lead that held in both full runs.

| Measure | Node.js | Rust | Blood |
| --- | ---: | ---: | ---: |
| Cold start | 55.1 ms | **6.6 ms** | 49.2 ms |
| Size to ship | 111.7 MB | **3.8 MB** | 6.2 MB |
| Idle memory (RSS) | 53.4 MB | **5.8 MB** | 7.2 MB |
| Memory after load (RSS) | 77.7 MB | 19.8 MB | **10.9 MB** |
| SQLite reads per second | 9,759 | 18,891 | 18,684 |
| Read p99 | 3.63 ms | 2.83 ms | 1.67 ms |
| Writes per second, 60 WebSocket clients | 2,787 | **8,281** | 6,590 |
| Write p50 | 5.63 ms | 1.82 ms | **0.97 ms** |
| Write p99 | 8.42 ms | **5.32 ms** | 20.59 ms |
| Clean release build | none | 45.8 s | **19.6 s** |
| One-line edit check | 29 ms (syntax only) | 319 ms | **127 ms** |
| Lines of code | **468** | 813 | 794 |

Node's size is its runtime plus the scripts. For the edit check, bold compares Rust and Blood only.

The full tables and method are in [BENCHMARK-REPORT.md](bench/BENCHMARK-REPORT.md). The raw data is in [results.json](bench/results.json).

### Caveats for Part 1

- **Different database engines.** Blood uses its own rewrite of SQLite. Rust and Node use the SQLite C library. The read and write tests compare databases as well as languages.
- **Blood is pre-alpha and its cryptography is unaudited.** The token check and WebSocket handshake use it. Treat this as an experiment, not something to ship.
- **Blood has a slow write tail.** Its p99 was the worst of the three, and we did not find the cause.
- **The Mac was in normal use.** Trust the large gaps and ignore the small ones. An earlier, noisier run is in [results-run1-noisy.json](bench/results-run1-noisy.json).
- **Short bursts on one machine.** No long soak, slow network, Linux or Intel test.
- **Claude Opus wrote the bridges and the benchmark.** An expert in any of the three could probably improve theirs.

### Reproduce Part 1

The harness needs macOS. Memory is read with `/usr/bin/footprint`.

You need Node 22.13 or later (measured on 22.22.0), Rust (measured on 1.100.0) and Blood 0.0.23 at `~/.blood/bin/blood` ([install steps](https://github.com/anomalyco/blood#readme)).

```sh
git clone https://github.com/adshine/herdr-bridge-bench.git
cd herdr-bridge-bench
(cd rust-bridge && cargo fetch --locked)   # the timed build runs offline

cd bench
node run.mjs build       # clean release builds, a few minutes
node run.mjs check       # one-line edit checks, sizes, line counts
node run.mjs contract    # the 42 checks on each bridge
node run.mjs speed       # cold start, memory, throughput, latency
node card.mjs            # redraw the chart (needs Google Chrome)
node run.mjs clean       # delete the temporary work folder
```

Each stage updates `bench/results.json`. Add `--quick` for a short run that saves nothing. The bridges use port 18790; set `PORT` to change it.

To run one bridge by hand:

```sh
node node-bridge/src/main.mjs --port 18790 --db ./bridge.sqlite --token bench-secret-token
```

The Rust and Blood commands are in their build logs. `bench-secret-token` is a public dummy value, so pass your own `--token` for anything else.

## What is here

| Path | Contents |
| --- | --- |
| [`contract.md`](contract.md) | The API every bridge implements |
| [`node-bridge/`](node-bridge) | Node.js, built-in modules only |
| [`rust-bridge/`](rust-bridge) | Rust with axum and rusqlite ([build log](rust-bridge/BUILD-LOG.md)) |
| [`blood-bridge/`](blood-bridge) | Blood ([build log](blood-bridge/BUILD-LOG.md)) |
| [`cpp-bridge/`](cpp-bridge) | C++23, with SQLite as its only library |
| [`bench/`](bench) | Harness, reports, raw results and charts |

## License

[MIT](LICENSE). The copy of SQLite in `cpp-bridge/vendor/sqlite/` is in the public domain.
