//! Live events and their fan-out to WebSocket subscribers.

use axum::extract::ws::Utf8Bytes;
use serde::Serialize;
use tokio::sync::broadcast;

use crate::store::{Message, Pane};

/// Events a subscriber may fall behind by before it is disconnected.
const CAPACITY: usize = 16_384;

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Event<'a> {
    PaneCreated {
        pane: &'a Pane,
    },
    PaneRenamed {
        pane_id: &'a str,
        title: &'a str,
        updated_at: i64,
    },
    PaneMessage {
        pane_id: &'a str,
        message: &'a Message,
    },
    ExecChunk {
        exec_id: u64,
        seq: usize,
        line: &'a str,
    },
}

/// Each event is serialized once; subscribers share the same bytes.
pub struct EventBus(broadcast::Sender<Utf8Bytes>);

impl EventBus {
    pub(crate) fn new() -> Self {
        Self(broadcast::channel(CAPACITY).0)
    }

    pub fn publish(&self, event: &Event<'_>) {
        if self.0.receiver_count() == 0 {
            return;
        }
        let json = serde_json::to_string(event).expect("events contain only strings and integers");
        // An error only means the last subscriber just left.
        let _ = self.0.send(json.into());
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Utf8Bytes> {
        self.0.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_subscriber_gets_the_wire_format() {
        let bus = EventBus::new();
        let mut subscribers = [bus.subscribe(), bus.subscribe()];
        bus.publish(&Event::PaneRenamed {
            pane_id: "p1",
            title: "T",
            updated_at: 7,
        });
        bus.publish(&Event::ExecChunk {
            exec_id: 1,
            seq: 0,
            line: "a\"b",
        });
        for rx in &mut subscribers {
            assert_eq!(
                rx.try_recv().unwrap().as_str(),
                r#"{"type":"pane_renamed","paneId":"p1","title":"T","updatedAt":7}"#
            );
            assert_eq!(
                rx.try_recv().unwrap().as_str(),
                r#"{"type":"exec_chunk","execId":1,"seq":0,"line":"a\"b"}"#
            );
        }
    }
}
