# blood-bridge build log

Verified. Every endpoint in the contract works in the release binary, and no Blood compiler bug blocked any of them. The live check (`verify/live.mjs`) passes 60 of 60, with 60 and then 200 WebSocket clients connected at once. `blood test` passes 8 of 8.

Date: 25 December 2026. Machine: Apple M1 Pro, macOS 27.3, Apple clang 21. Compiler: `blood 0.0.23 (#d1b78d0b)`.

## The short version

- The whole server is Blood. There is no C code, no FFI and no hand-written SQLite or WebSocket framing. The binary links only to `libSystem`.
- I hit no compiler crash and no miscompile. Every refusal I got pointed at a real line, and most named the fix.
- The hard part was ownership across tasks. Wiring three kinds of task together took more attempts than the rest of the server combined.
- Editing one line and rechecking takes about 0.14 seconds.

## Numbers

The machine was very busy during all of these (load average 63 to 99 on this laptop, from other work). Treat times as upper bounds, and rerun both bridges on a quiet machine before publishing a comparison.

| Measure | Result |
|---|---|
| Clean release build, empty cache, 2 runs | 33.6 s and 29.1 s (about 94 s of CPU time) |
| Clean `blood check`, empty cache | 11.9 s |
| Edit `bench_marker()`, then `blood check`, 5 runs | 0.14, 0.13, 0.54, 0.18, 0.13 s (median 0.14 s) |
| Same edit with the optional daemon, 4 runs | 0.10, 0.10, 0.12, 0.09 s |
| Edit a constant in `hub.blood`, then check | 1.44 s |
| Edit a function body in `store.blood`, then check | 1.34 s |
| Edit `bench_marker()`, then full release build | 2.2 s |
| Binary size | 6,197,945 bytes (5.9 MiB); `strip` does not shrink it |
| Source, without tests | 938 lines, of which 797 are code |
| Tests | 118 lines of Blood, plus the live check script |

Notes on fairness:

- "Clean" means an empty `BLOOD_CACHE_DIR`. The dependency source was already downloaded, and Blood ships a precompiled standard library.
- I confirmed the 0.1 second check is real: changing the marker to return `"x"` was refused with `type_mismatch` in 0.10 s.
- `bench_marker()` has one small test calling it, so it is the best case. The 1.3 to 1.4 second rows are closer to everyday edits.

Numbers seen during the live check. These include the Node test client's own time, so they are not a benchmark:

| Measure | 60 clients | 200 clients |
|---|---|---|
| JSON ping round trip, p50 | 1.9 ms | 7.7 ms |
| JSON ping round trip, p99 | 3.2 ms | 14.0 ms |
| 4 parallel `seq 1 10000`, delivered to every client | 2.4 million events in 1.7 s | 8 million events in 5.1 s |
| Memory (RSS) straight after that burst | 30 MB | 485 MB |

The 485 MB is output queued for clients that read slower than the server writes. The hub drops a client that falls 16 MiB behind.

## What was checked live

- `401` on all six `/v1` routes with no token, a wrong token and the wrong scheme. `401` on `/ws` with no token and a wrong token.
- Every route's success answer, plus duplicate pane (409), missing pane (404), bad JSON, bad role and refused commands (400).
- Text with quotes, newlines, emoji and SQL injection attempts. Pane ids with spaces, slashes and accents.
- All clients received the same events in the same order.
- WebSocket details: split messages, control pings, close handshake, close code 1002 for unmasked frames, abrupt disconnects, close code 1001 on shutdown.
- `/health` answered in about 1 ms while four commands were running.
- Same data after a SIGTERM restart. The last write survived `kill -9`.
- The system `sqlite3` tool read the live file, reported `wal`, and its `integrity_check` returned `ok`.
- Port in use, unusable database path and bad flags exit with a clear message.

Not checked: the 10 second command timeout, long soak runs, power loss, Linux, and any run on a quiet machine.

## How it is built

| Part | What it uses |
|---|---|
| HTTP and routing | `pkg/http` (`Exchange`, `BoundServer`) |
| Database | `pkg/bsqlite` in WAL mode, `synchronous=NORMAL` |
| WebSocket | `pkg/http` handshake and frame codec, plus a hub I wrote (`hub.blood`) |
| Commands | `std.sys.spawn_io` on a 4-worker `http.WorkerPool` |
| JSON, flags, tasks, channels | `std` |

One task runs HTTP, one owns every WebSocket, and four workers run commands. They talk through a channel, so no lock is held while sockets are written.

`bsqlite` is Blood's own rewrite of SQLite, not the SQLite C library. A comparison with Rust's `rusqlite` therefore compares database engines as well as languages.

The contract does not define event fields, the exec body, message order or the sync setting. I read the Rust bridge's source (without changing it) and matched its choices, so one harness can drive both. The exec body is `{"cmd":"seq","args":["1","200"]}`. The Rust version also accepts `command`; this one accepts only `cmd`.

## Wins

- HTTP, SQLite, WebSocket framing, subprocess streaming, signals and JSON all come from the same project at the same version.
- `needs { ... }` in a signature shows what a function can touch. Tests swapped the disk for `std.sys.MemFs` with one line, including the close and reopen test.
- The checker refused every socket, task or waker I forgot to clean up, before the program ever ran.
- After it first type-checked, the server worked on the first run. The live check then found one real bug, described below.
- Dependency permissions are explicit: adding `http` lists the network and file access it wants, and waits for approval.

## Friction log

Each of these was a correct refusal unless marked "papercut".

1. **Papercut, misleading message.** `Mutex.with` passes failures through by itself, so a second `?` outside is refused. The message reads as if the call cannot fail:
   `rejected type_mismatch: ? needs a call that can fail ... if this can't fail, drop the ?`
   Fix: `db.with({ mut d => select_panes(mut d)? })`, with no outer `?`.
2. **Papercut, bug found only at run time.** `Request.param()` returns the path segment exactly as sent, so `p%202` never becomes `p 2`. Its doc comment does not say so. Fix: decode with `std.url.decode_component`. A test now covers it.
3. **Default that surprised me.** The router answers `400` to any `%2F` in a path. Fix: `RoutePolicy { encoding: .Encoded }`.
4. **No typed catch-all.** `err: StoreError => ...` in a `catch` is a syntax error: ``expected `=>`, found `:` ``. When a block can raise several error types, you list each variant.
5. **Method or function?** `cmd.arg(x)` is refused with ``no method `.arg` on `std.sys.Command` ``. It is `std.sys.arg(mut cmd, x)`.
6. **Default layers are only automatic in `main`.** My `serve` helper had to provide `http.SseHub.None`, `http.Ticker.None` and `http.PipeLane.None` by hand. The first two were reported one per run (`service_wiring`).
7. **Values that must be used exactly once.** `let _ = ready.send(waker)` is refused (`linear_not_consumed`) because a failed send hands the waker back. Channels of such values need `close_drain`, not `release`.
8. **Ownership across tasks took five rounds in `main.blood`:**
   - `live_view` and `view_escapes`: a layer cannot borrow a waker that the same scope later releases. Fix: the layer owns the waker and closes the hub when it ends.
   - `live_view: borrow_expr`: a task that uses a layer needs its own `scope` inside that layer. The text `borrow_expr` did not explain this (papercut).
   - `use_after_move`: `errdefer server.close()` conflicts with handing `server` to `run_on_signals`. Fix: bind the port last.
   - `linear_not_consumed`: every early exit must still join the forked task. Fix: catch into a `Result`, join, then fail again.
9. **Papercut, daemon.** Setting `BLOOD_PKG_CACHE` turns the daemon off. `blood check` did not say so; I only learned it from `blood daemon stop`.
10. **Slow first native test run.** The first test runs took 37 to 40 s because they compile the database engine. Later full runs took 18 to 84 s while the machine was busy.
11. **One lint warning left on purpose.** `unwired_export` on `bench_marker()`, because only the benchmark harness uses it.

Two failures were my live check's fault, not Blood's: it stopped the server while clients were still reading, and one count depended on the failed `%2F` request.

Blood describes itself as pre-alpha, with unaudited cryptography that is not for production. The WebSocket handshake and the token comparison use that code.

## Run it

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood build bridge.main -o build/blood-bridge
./build/blood-bridge --port 18790 --db ./bridge.sqlite --token bench-secret-token
node verify/live.mjs build/blood-bridge 60
```

The marker for the harness is line 5 of `src/marker.blood`.
