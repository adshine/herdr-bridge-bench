use std::{ops::ControlFlow, time::Duration};

use axum::{
    extract::{
        Query, State, WebSocketUpgrade,
        rejection::QueryRejection,
        ws::{
            CloseFrame, Message, Utf8Bytes, WebSocket, close_code,
            rejection::WebSocketUpgradeRejection,
        },
    },
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::broadcast::{
        self,
        error::{RecvError, TryRecvError},
    },
    time::timeout,
};

use crate::{AppState, error::ApiError};

/// Clients only send pings, so anything large is a mistake.
const MAX_CLIENT_MESSAGE: usize = 64 * 1024;
/// A client whose socket stays full this long is dropped.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// Most events written to the socket before flushing.
const MAX_BATCH: usize = 256;

#[derive(Deserialize)]
pub(crate) struct WsQuery {
    token: String,
}

/// `GET /ws?token=...`. The token is checked before anything else, so a bad one is always a 401.
pub(crate) async fn upgrade(
    State(state): State<AppState>,
    query: Result<Query<WsQuery>, QueryRejection>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    if !query.is_ok_and(|Query(query)| state.token_matches(&query.token)) {
        return Err(ApiError::Unauthorized);
    }
    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(rejection) => return Ok(rejection.into_response()),
    };
    // Subscribe before replying, so nothing published after the handshake is missed.
    let events = state.0.events.subscribe();
    Ok(upgrade
        .max_message_size(MAX_CLIENT_MESSAGE)
        .on_upgrade(move |socket| client(socket, events)))
}

type Sink = SplitSink<WebSocket, Message>;

/// Runs one client until it leaves, errors, or falls too far behind.
async fn client(socket: WebSocket, mut events: broadcast::Receiver<Utf8Bytes>) {
    let (mut sink, mut stream) = socket.split();
    loop {
        let flow = tokio::select! {
            event = events.recv() => match event {
                Ok(event) => timed(send_batch(&mut sink, event, &mut events)).await,
                Err(RecvError::Lagged(_)) => close_lagged(&mut sink).await,
                Err(RecvError::Closed) => return,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => match pong(&text) {
                    Some(reply) => timed(sink.send(Message::Text(reply.into()))).await,
                    None => ControlFlow::Continue(()),
                },
                // axum answers protocol-level pings itself.
                Some(Ok(_)) => ControlFlow::Continue(()),
                Some(Err(_)) | None => return,
            },
        };
        if flow.is_break() {
            return;
        }
    }
}

async fn timed(send: impl Future<Output = Result<(), axum::Error>>) -> ControlFlow<()> {
    match timeout(SEND_TIMEOUT, send).await {
        Ok(Ok(())) => ControlFlow::Continue(()),
        Ok(Err(_)) | Err(_) => ControlFlow::Break(()),
    }
}

/// Writes `first` plus whatever else is already queued, then flushes once.
async fn send_batch(
    sink: &mut Sink,
    first: Utf8Bytes,
    events: &mut broadcast::Receiver<Utf8Bytes>,
) -> Result<(), axum::Error> {
    sink.feed(Message::Text(first)).await?;
    for _ in 1..MAX_BATCH {
        match events.try_recv() {
            Ok(event) => sink.feed(Message::Text(event)).await?,
            // The next `recv` also reports `Closed`. `Lagged` is reported only once, so act now.
            Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            Err(TryRecvError::Lagged(_)) => {
                let _ = close_lagged(sink).await;
                return Ok(());
            }
        }
    }
    sink.flush().await
}

/// Tells a client that lost events to reconnect and reload, rather than leaving a silent gap.
async fn close_lagged(sink: &mut Sink) -> ControlFlow<()> {
    let frame = CloseFrame {
        code: close_code::AGAIN,
        reason: Utf8Bytes::from_static("fell behind, reconnect and reload"),
    };
    let _ = timeout(SEND_TIMEOUT, sink.send(Message::Close(Some(frame)))).await;
    ControlFlow::Break(())
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ClientFrame {
    Ping { ts: serde_json::Number },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ServerFrame {
    Pong { ts: serde_json::Number },
}

/// The reply to a JSON ping, or `None` for frames this bridge does not understand.
fn pong(text: &str) -> Option<String> {
    let ClientFrame::Ping { ts } = serde_json::from_str(text).ok()?;
    serde_json::to_string(&ServerFrame::Pong { ts }).ok()
}

#[cfg(test)]
mod tests {
    use super::pong;

    #[test]
    fn pong_echoes_the_timestamp_exactly() {
        for ts in ["1760000000123", "12.5", "0", "-3"] {
            assert_eq!(
                pong(&format!(r#"{{"type":"ping","ts":{ts}}}"#)).unwrap(),
                format!(r#"{{"type":"pong","ts":{ts}}}"#)
            );
        }
    }

    #[test]
    fn other_frames_are_ignored() {
        for text in [
            "",
            "hello",
            "{}",
            r#"{"type":"ping"}"#,
            r#"{"type":"pong","ts":1}"#,
        ] {
            assert_eq!(pong(text), None, "{text}");
        }
    }
}
