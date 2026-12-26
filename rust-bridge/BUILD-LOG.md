# Rust bridge build log

Verified. Every endpoint in the contract works, nothing is stubbed, and the release binary was tested on this Mac on 2026-12-25. The build timings were taken while the Mac was heavily loaded by other work, so re-measure them on an idle machine before publishing.

## What was checked

| Check | Result |
| --- | --- |
| Unit tests | 13 passed |
| End-to-end tests against the debug binary | 11 passed, 5 runs in a row |
| Data after the process is killed (SIGKILL) and restarted | Panes and messages identical |
| 100 WebSocket clients, 100 messages posted at the same time | Every client got every message in commit order |
| Release binary, driven by a separate Node client | 60 clients each got the same 252 events in order, 1,200 pings answered, clean stop in 15 ms with all clients connected, data intact after restart |
| Test servers left running | None |

Not checked: clippy (not installed for this toolchain), Linux, request throughput and latency. The Node client was a throwaway script and is not in this folder.

## Measurements

Apple M1 Pro, 10 cores, macOS 27.3, rustc and cargo 1.100.0. Load average was about 77 to 105 throughout, caused mostly by browser tests from another session. On 10 cores that inflates wall time a lot. CPU time is less affected.

| Measurement | Result |
| --- | --- |
| Clean `cargo build --release`, run 1 | 41.5 s wall, 92.1 s user CPU |
| Clean `cargo build --release`, run 2 | 65.3 s wall, 94.7 s user CPU |
| `cargo check` after a one-line edit, 6 runs | 2.39, 0.62, 0.52, 0.42, 0.45, 0.40 s wall |
| `cargo check` after a one-line edit, earlier batch of 5 | 0.28 to 0.29 s wall |
| `cargo check` with no edit | 0.12 s wall |
| Release binary | 3.7 MB (3,828,048 bytes), stripped, SQLite included |
| `src/` | 1,220 lines including unit tests, 813 without tests, blanks and comments |
| `tests/api.rs` | 413 lines |

Clean builds started from `cargo clean` with crates already downloaded. They include compiling SQLite from C. The release profile uses thin LTO and one codegen unit, which makes the build slower and the binary smaller. State this next to any build time comparison.

## Where the contract was open

The Blood bridge and the benchmark harness need to match these choices for a fair comparison.

- **Exec request:** `{"cmd":"seq","args":["1","200"]}`. `command` also works as the key. Only `echo` and `seq` are allowed, with no shell. `seq` is limited to 10,000 lines, `echo` to 8 KB, and a run to 10 seconds.
- **Events:**
  - `{"type":"pane_created","pane":{...}}`
  - `{"type":"pane_renamed","paneId","title","updatedAt"}`
  - `{"type":"pane_message","paneId","message":{...}}`
  - `{"type":"exec_chunk","execId","seq","line"}`, one per output line
- **Message list:** the newest `limit` messages, returned oldest first. The default is 50 and the maximum is 1,000.
- **Unknown pane:** 404 for messages as well as rename.
- **Duplicate pane id:** 409.
- **Posting a message** does not change the pane's `updated_at`.
- **Extra index:** `messages(pane_id, id)`, so reading messages stays fast as the table grows. The other bridges need the same index for a fair read test.
- **SQLite settings:** WAL with `synchronous=NORMAL`, the same as the production Node bridge. A killed process loses nothing, but a power cut can lose the last few writes.
- **Network:** listens on 127.0.0.1 only, because the default token is public. `--host` changes that. `--port 0` picks a free port.
- **Slow clients:** one that falls more than 16,384 events behind is disconnected with close code 1013 where possible, so it can reload instead of silently missing events.

## Friction

- No compiler or library bugs, and no workarounds in the bridge code.
- The default toolchain has no `rustfmt` or `clippy`. The code was formatted with the `rustfmt` from the installed 1.97.1 toolchain. Nothing was installed.
- Two early versions of the oversized body test failed because of how the test sent its data, not because of the bridge. The final version sends exactly one byte over the 2 MB limit.
- `/v1/exec` uses `/bin/echo` and `/usr/bin/seq`, so both must exist on the host.

## Run it

```sh
cargo build --release
./target/release/rust-bridge --port 18790 --db ./bridge.sqlite --token bench-secret-token
cargo test
```

The compile benchmark edits the number marked `BENCH_MARKER` in `src/bench.rs`.
