# Herdr Core Bridge, Part 2: Node.js, Rust, Blood, and C++ from two compilers

Verified. All five bridges passed the same 42 contract checks with the same JSON shapes before the speed test. Every number in the results tables comes from `results-5way.json`. The Mac was in use by other programs, so trust the large gaps and ignore the small ones.

## The answer

- **FTLC builds the whole C++ bridge, SQLite included, in 0.71 s.** Clang takes 18.8 s for the same files, about 26 times longer.
- **Its output is not slower.** The FTLC build was slightly ahead of Clang on reads (9%) and writes (11%), and won 12 of 15 rounds on each. The ranges overlap, so call them close.
- **On a one-line edit the gap is small.** FTLC takes 0.68 s and Clang 1.44 s, but FTLC uses about twice the processor time because it recompiles everything, SQLite included.
- **The C++ bridge is the fastest and lightest of the five, with the most code.** It is 1,720 lines against 813 for Rust. Much of its lead probably comes from its design, not the language (see Caveats).
- **FTLC on a Mac is experimental.** This is one program on one machine.

## Build and edit

| Measure | Node.js | Rust | Blood v0.0.23 | C++ (Clang 21) | C++ (FTLC 0.4.23) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Contract checks | 42/42 | 42/42 | 42/42 | 42/42 | 42/42 |
| Full clean build, wall | none | 40.1 s | 25.2 s | 18.8 s | **0.71 s** |
| Full clean build, CPU | none | 102.1 s | 102.7 s | 28.9 s | **2.35 s** |
| One-line edit to new optimized binary, wall | none | 12.1 s | 0.83 s (5.0 s in a larger file) | 1.44 s | **0.68 s** |
| One-line edit to new optimized binary, CPU | none | 24.3 s | **0.50 s** (6.5 s in a larger file) | 1.22 s | 2.28 s |
| One-line edit, check only, wall | 37 ms (syntax only) | 442 ms | 177 ms (1.55 s in a larger file) | not measured | not measured |
| One-line edit, check only, CPU | 35 ms (syntax only) | 319 ms | 127 ms (2.13 s in a larger file) | not measured | not measured |
| Size to ship | 111.7 MB | 3.8 MB | 6.2 MB | **2.1 MB** | 2.3 MB |
| Lines of code | **468** | 813 | 794 | 1,720 | 1,720 |

What each edit test does:

- **Node:** `node --check`. It reads the syntax of one file and does not check types.
- **Rust check:** `cargo check`. Types are checked but there is no program to run.
- **Rust build:** `cargo build --release`, with thin link-time optimization and one codegen unit. Those settings make rebuilds slow. A debug `cargo build` after the same edit took 2.1 s.
- **Blood:** `blood check` and `blood build`. The edited line is in a tiny file, which is Blood's best case, so an edit in `hub.blood` is shown too.
- **Clang:** `make clang` at `-O3`. It recompiles `api.cpp`, keeps the other objects and `sqlite3.o`, then links.
- **FTLC:** `make ftlc` at `-O3`. It recompiles the whole program every time.

Notes on size:

- Node's 111.7 MB is its runtime plus 19 KB of scripts.
- Clang uses the system `libc++`. FTLC uses only `libSystem`, so its file carries more of its own library code.
- `strip` takes Clang to 1.96 MB. It rejects the FTLC file.
- C++ lines leave out the vendored `sqlite3.c` (276,609 lines). The other bridges' libraries are left out too.

## Running

| Measure | Node.js | Rust | Blood v0.0.23 | C++ (Clang 21) | C++ (FTLC 0.4.23) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold start to `/health` | 67.3 ms | 8.1 ms | 57.2 ms | 12.0 ms | 8.3 ms |
| Idle memory (RSS) | 53.4 MB | 5.8 MB | 7.2 MB | 3.5 MB | 3.6 MB |
| Memory after load (RSS) | 78.0 MB | 19.8 MB | 10.8 MB | 5.0 MB | 4.5 MB |
| Memory after load (macOS footprint) | 41.2 MB | 17.0 MB | 5.5 MB | 3.4 MB | 2.5 MB |
| SQLite reads per second | 9,067 | 17,346 | 17,949 | 27,390 | 29,906 |
| Read p99 | 3.95 ms | 3.12 ms | 1.94 ms | 1.41 ms | 1.18 ms |
| Writes per second, 60 WebSocket clients | 2,515 | 7,384 | 6,906 | 13,256 | 14,725 |
| Write p50 | 6.17 ms | 1.98 ms | 0.98 ms | 0.90 ms | 0.85 ms |
| Write p99 | 9.27 ms | 7.54 ms | 19.56 ms | 3.54 ms | 2.96 ms |
| Last of 30,000 broadcasts delivered | 200 ms | 69 ms | 75 ms | 39 ms | 36 ms |
| One write to all 60 clients, p50 | 0.61 ms | 0.58 ms | 0.54 ms | 0.49 ms | 0.50 ms |
| One write to all 60 clients, p99 | 1.45 ms | 1.34 ms | 1.37 ms | 1.54 ms | 1.33 ms |
| WebSocket ping p50 / p99 | 0.051 / 0.166 ms | 0.044 / 0.115 ms | 0.040 / 0.128 ms | 0.039 / 0.124 ms | 0.037 / 0.107 ms |
| Run `seq 1 200` and stream it | 3.4 ms | 2.9 ms | 2.5 ms | 4.0 ms | 3.6 ms |

How to read these:

- **Broadcasts:** every bridge delivered all 450,000 over 15 rounds, in the same order to every client.
- **Treat as ties:** cold start for Rust, Clang and FTLC (their ranges overlap widely), single-write delivery to 60 clients, and pings.
- **Subprocess streaming:** C++ was the slowest here. Blood was the fastest.
- **Blood's slow writes are still there.** Its p99 was again the worst, near 20 ms, as in Part 1.

## 200 clients that stop reading

200 WebSocket clients connect and stop reading. The bridge streams 40,000 lines to each, then the clients read again. 5 runs each.

| Measure | Node.js | Rust | Blood v0.0.23 | C++ (Clang 21) | C++ (FTLC 0.4.23) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Peak memory (macOS footprint) | 48 MB | 38 MB | 475 MB | 177 MB | 215 MB |
| Range over 5 runs | 47 to 48 | 37 to 41 | 473 to 477 | 170 to 207 | 181 to 377 |
| Peak memory (RSS, sampled) | 84 MB | 41 MB | 479 MB | 179 MB | 216 MB |
| Clients that got everything (median) | 200 | 5 | 200 | 200 | 200 |
| Clean exit | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |

- **Node did best.** It kept every client and stayed at 48 MB, most likely because its clients share the same queued data.
- **Rust's low number is a choice.** It disconnects clients that fall too far behind, so it dropped about 195 of 200.
- **Blood and C++ queue a copy for each client.** Memory stayed high one second after the clients caught up.
- **A C++ warning.** In a trial before the official run, the Clang build dropped 42 of 200 clients. In a separate probe with two bursts at once, one Clang client never got all its events. Neither happened in the 5 official runs of each build, or in 18 more probe runs across both builds. We suspect macOS ran short of network memory and the bridge treated that as a lost connection, but did not prove it. Both compilers build the same source, so do not read it as a Clang fault.

## FTLC on this Mac: the limits

- It recompiles SQLite on every edit, so it uses more processor time per edit than Clang.
- Apple's `strip` rejects its files: "symbol table out of place".
- It refuses prebuilt objects and libraries, so everything must be built from source.
- The task brief also lists missing DNS support. This bridge does not use DNS, so it was not tested.
- It prints an "experimental" notice on macOS.
- The C++ build log found no compiler crash and no wrong output. The source needed no FTLC workaround.

## Mac load during the run

Load average is roughly how many tasks want a processor. This Mac has 10 cores.

| Stage | Median load at each timed step | Range |
| --- | ---: | ---: |
| Clean builds (published run) | 16.4 | 12.8 to 41.5 |
| One-line checks | 56.7 | 46.4 to 87.9 |
| One-line edit to binary | 10.7 | 8.3 to 44.0 |
| Speed | 10.1 | 6.4 to 101.3 |
| Slow clients | 19.5 | 9.9 to 38.2 |

- **The Mac was not fully calm.** Other projects kept starting browsers and type checks.
- **Every timed step waited for idle time.** It started only after the processor was at least 60% idle in two samples in a row. That check never looks at which bridge is next.
- **The one-line checks ran at the highest load.** They are slower than Part 1 (Rust 319 ms, Blood 127 ms), so use them for order, not exact values.
- **The clean builds were run twice.** The first run had a median load of 73, so we decided to repeat it and publish the repeat before seeing the new numbers. The first run gave Rust 41.9 s, Blood 22.5 s, Clang 21.3 s and FTLC 0.70 s. It is in `results-5way-run1.json`.

## Method

- **Machine:** Apple M1 Pro, 10 cores, 16 GB, macOS 27.3, on mains power.
- **Versions:** Node v22.22.0, rustc 1.100.0, Blood 0.0.23, Apple clang 21.0.0, FTLC 0.4.23.
- **Same code path:** `run.mjs --5way` uses Part 1's harness and traffic for all five. Bridges run one at a time and the order rotates.
- **Runs:** 3 clean builds, 5 edits, 10 cold starts and 15 speed rounds each. All results are medians.
- **Traffic per round:** 500 warm-up reads and 500 warm-up writes, then 2,000 reads and 500 writes over 16 connections, with 60 WebSocket clients during the writes. Then 200 single writes timed until all 60 clients have each one, 500 pings and 20 subprocess runs.
- **Load client limit:** 52,004 requests per second against a server that does no work. C++ reads reached over half of that, so the test client may be holding the C++ numbers down.

## Caveats

- **Different designs.** The C++ bridge runs sockets and SQLite on one thread with its own HTTP, JSON and WebSocket code. Rust uses axum and hands database work to other threads. This compares five programs, not five languages.
- **Different SQLite.** Blood uses its own rewrite. Rust and both C++ builds run the C library at 3.55.0 with the same options. Node runs the C library at 3.50.4.
- **Different build work.** Rust compiles its libraries from source. Blood ships a precompiled standard library. C++ has only SQLite to bring in.
- **Less proven C++.** Its hand-written HTTP and JSON code has had far less use than the libraries in the other bridges.
- **Short tests on one laptop.** No long soak, slow network, Linux or Intel run.
- **The author.** Claude Opus wrote the bridges and this benchmark. An expert in any of them could probably improve theirs.

## Run it again

```sh
node run.mjs build --5way
node run.mjs check --5way
node run.mjs edit --5way
node run.mjs contract --5way
node run.mjs speed --5way
node run.mjs slow --5way
node card-5way.mjs
node run.mjs clean --5way
```
