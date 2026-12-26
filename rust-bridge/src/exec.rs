//! `/v1/exec`: runs an allowlisted program and streams its output lines as events.

use std::{
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use serde::Deserialize;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

use crate::{
    error::ApiError,
    events::{Event, EventBus},
};

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ECHO_BYTES: usize = 8 * 1024;
/// Kept below the event buffer size so one run cannot make a healthy client fall behind.
const MAX_SEQ_LINES: u64 = 10_000;
const MAX_SEQ_VALUE: u64 = 1_000_000;

#[derive(Debug, Deserialize)]
pub(crate) struct ExecRequest {
    #[serde(alias = "command")]
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct ExecSummary {
    pub lines: usize,
    pub bytes: usize,
}

/// Maps a request to an absolute program path, or explains why it is not allowed.
///
/// No shell is involved, so arguments are never interpreted.
fn allowed_program(request: &ExecRequest) -> Result<&'static str, String> {
    match request.cmd.as_str() {
        "echo" => {
            if request.args.iter().map(|arg| arg.len() + 1).sum::<usize>() > MAX_ECHO_BYTES {
                return Err(format!("echo is limited to {MAX_ECHO_BYTES} bytes"));
            }
            if request.args.iter().any(|arg| arg.contains('\0')) {
                return Err("arguments must not contain NUL".into());
            }
            Ok("/bin/echo")
        }
        "seq" => check_seq(&request.args).map(|()| "/usr/bin/seq"),
        _ => Err("command not allowed (use echo or seq)".into()),
    }
}

fn check_seq(args: &[String]) -> Result<(), String> {
    let numbers = args
        .iter()
        .map(|arg| {
            arg.parse::<i64>()
                .ok()
                .filter(|n| n.unsigned_abs() <= MAX_SEQ_VALUE)
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| format!("seq takes whole numbers up to {MAX_SEQ_VALUE}"))?;
    let (first, step, last) = match numbers[..] {
        [last] => (1, 1, last),
        [first, last] => (first, 1, last),
        [first, step, last] => (first, step, last),
        _ => return Err("seq takes 1 to 3 arguments".into()),
    };
    if step == 0 {
        return Err("seq step must not be 0".into());
    }
    if last.abs_diff(first) / step.unsigned_abs() + 1 > MAX_SEQ_LINES {
        return Err(format!("seq is limited to {MAX_SEQ_LINES} lines"));
    }
    Ok(())
}

pub(crate) async fn run(request: &ExecRequest, events: &EventBus) -> Result<ExecSummary, ApiError> {
    let program = allowed_program(request).map_err(ApiError::BadRequest)?;
    timeout(TIMEOUT, stream(program, &request.args, events))
        .await
        .map_err(|_| ApiError::Timeout("command timed out"))?
}

async fn stream(
    program: &str,
    args: &[String],
    events: &EventBus,
) -> Result<ExecSummary, ApiError> {
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let exec_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);

    let mut child = Command::new(program)
        .args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // Covers the timeout and a caller that hangs up: both drop this future.
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| ApiError::Internal(format!("spawn {program}: {err}")))?;
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout is piped"));

    let mut summary = ExecSummary { lines: 0, bytes: 0 };
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = stdout
            .read_until(b'\n', &mut line)
            .await
            .map_err(ApiError::internal)?;
        if read == 0 {
            break;
        }
        events.publish(&Event::ExecChunk {
            exec_id,
            seq: summary.lines,
            line: &String::from_utf8_lossy(line.strip_suffix(b"\n").unwrap_or(&line)),
        });
        summary.lines += 1;
        summary.bytes += read;
    }

    let status = child.wait().await.map_err(ApiError::internal)?;
    if !status.success() {
        return Err(ApiError::Internal(format!("{program} ended with {status}")));
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(cmd: &str, args: &[&str]) -> ExecRequest {
        ExecRequest {
            cmd: cmd.into(),
            args: args.iter().map(ToString::to_string).collect(),
        }
    }

    #[test]
    fn allowlist() {
        for (cmd, args) in [
            ("echo", &["hi; rm -rf /"][..]),
            ("echo", &[]),
            ("seq", &["200"]),
            ("seq", &["1", "200"]),
            ("seq", &["10", "-2", "0"]),
        ] {
            assert!(
                allowed_program(&request(cmd, args)).is_ok(),
                "{cmd} {args:?}"
            );
        }
        let long = "x".repeat(MAX_ECHO_BYTES);
        for (cmd, args) in [
            ("sh", &["-c", "id"][..]),
            ("/bin/echo", &["hi"]),
            ("", &[]),
            ("echo", &[long.as_str()]),
            ("echo", &["a\0b"]),
            ("seq", &[]),
            ("seq", &["1", "1", "1", "1"]),
            ("seq", &["-w", "5"]),
            ("seq", &["1", "0", "5"]),
            ("seq", &["10001"]),
            ("seq", &["9223372036854775807"]),
        ] {
            assert!(
                allowed_program(&request(cmd, args)).is_err(),
                "{cmd} {args:?}"
            );
        }
    }

    #[tokio::test]
    async fn streams_each_line_in_order() {
        let events = EventBus::new();
        let mut rx = events.subscribe();
        let summary = run(&request("seq", &["1", "200"]), &events).await.unwrap();
        assert_eq!(
            summary,
            ExecSummary {
                lines: 200,
                bytes: 692
            }
        );
        for n in 0..200 {
            let event: serde_json::Value =
                serde_json::from_str(rx.try_recv().unwrap().as_str()).unwrap();
            assert_eq!(event["seq"], n);
            assert_eq!(event["line"], (n + 1).to_string());
        }
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn arguments_are_not_interpreted_by_a_shell() {
        let events = EventBus::new();
        let mut rx = events.subscribe();
        run(&request("echo", &["$HOME `id` ; ls"]), &events)
            .await
            .unwrap();
        assert!(
            rx.try_recv()
                .unwrap()
                .contains(r#""line":"$HOME `id` ; ls""#)
        );
    }
}
