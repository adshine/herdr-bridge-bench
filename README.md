# herdr-bridge-bench

The core of the Herdr Pocket bridge, built three times against one [contract](contract.md): **Node.js**, **Rust** and **[Blood](https://github.com/anomalyco/blood) v0.0.23**. Each one serves the same HTTP API, stores data in SQLite (WAL mode), streams to 60 live WebSocket clients and runs subprocesses.

All three passed the same 42 contract checks before any speed test.

![Benchmark results for Node.js, Rust and Blood](bench/herdr-bridge-benchmark-card.png)

## Results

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

## Caveats

- **Different database engines.** Blood uses its own rewrite of SQLite. Rust and Node use the SQLite C library. The read and write tests compare databases as well as languages.
- **Blood is pre-alpha and its cryptography is unaudited.** The token check and WebSocket handshake use it. Treat this as an experiment, not something to ship.
- **Blood has a slow write tail.** Its p99 was the worst of the three, and we did not find the cause.
- **The Mac was in normal use.** Trust the large gaps and ignore the small ones. An earlier, noisier run is in [results-run1-noisy.json](bench/results-run1-noisy.json).
- **Short bursts on one machine.** No long soak, slow network, Linux or Intel test.
- **Claude Opus wrote the bridges and the benchmark.** An expert in any of the three could probably improve theirs.

## Reproduce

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
| [`bench/`](bench) | Harness, report, raw results and chart |

## License

[MIT](LICENSE)
