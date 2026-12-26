//! End-to-end tests: every test drives the real `rust-bridge` binary over real sockets.

use std::{
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt, future::join_all};
use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error as WsError, Message},
};

const TOKEN: &str = "test-token";

struct Bridge {
    child: Child,
    addr: String,
    http: Client,
}

impl Bridge {
    fn start(db: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_rust-bridge"))
            .args(["--port", "0", "--token", TOKEN, "--db"])
            .arg(db)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let addr = line.trim().rsplit("http://").next().unwrap().to_owned();
        Self {
            child,
            addr,
            http: Client::new(),
        }
    }

    fn fresh() -> (Self, TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (Self::start(&dir.path().join("t.sqlite")), dir)
    }

    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = self
            .http
            .request(method, format!("http://{}{path}", self.addr))
            .bearer_auth(TOKEN);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        (response.status(), response.json().await.unwrap())
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        self.call(Method::GET, path, None).await
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(Method::POST, path, Some(body)).await
    }

    async fn create_pane(&self, id: &str) -> Value {
        let (status, body) = self
            .post(
                "/v1/panes",
                json!({ "id": id, "workspace_id": "w1", "title": "First", "cwd": "/tmp" }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        body["pane"].clone()
    }

    async fn ws(&self) -> Ws {
        let url = format!("ws://{}/ws?token={TOKEN}", self.addr);
        Ws(connect_async(url).await.unwrap().0)
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        // SIGKILL, so the restart test also covers an unclean stop.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Ws(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Ws {
    async fn next(&mut self) -> Value {
        let frame = timeout(Duration::from_secs(10), self.0.next())
            .await
            .expect("no frame within 10 s")
            .unwrap()
            .unwrap();
        serde_json::from_str(frame.to_text().unwrap()).unwrap()
    }

    async fn send(&mut self, text: &str) {
        self.0.send(Message::text(text)).await.unwrap();
    }
}

#[tokio::test]
async fn health_needs_no_token() {
    let (bridge, _dir) = Bridge::fresh();
    let response = bridge
        .http
        .get(format!("http://{}/health", bridge.addr))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["engine"], "rust");
    assert!(body["uptime_ms"].is_u64());
}

#[tokio::test]
async fn every_v1_route_rejects_bad_tokens() {
    let (bridge, _dir) = Bridge::fresh();
    for (method, path) in [
        (Method::GET, "/v1/panes"),
        (Method::POST, "/v1/panes"),
        (Method::POST, "/v1/panes/p1/rename"),
        (Method::GET, "/v1/panes/p1/messages"),
        (Method::POST, "/v1/panes/p1/messages"),
        (Method::POST, "/v1/exec"),
        (Method::GET, "/v1/unknown"),
    ] {
        for header in [None, Some("Bearer wrong"), Some("Bearer "), Some(TOKEN)] {
            let mut request = bridge
                .http
                .request(method.clone(), format!("http://{}{path}", bridge.addr));
            if let Some(header) = header {
                request = request.header("authorization", header);
            }
            let response = request.send().await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {path} {header:?}"
            );
            assert_eq!(response.json::<Value>().await.unwrap()["ok"], false);
        }
    }
}

#[tokio::test]
async fn websocket_rejects_bad_tokens() {
    let (bridge, _dir) = Bridge::fresh();
    for query in ["", "?token=", "?token=wrong", "?other=1"] {
        match connect_async(format!("ws://{}/ws{query}", bridge.addr)).await {
            Err(WsError::Http(response)) => assert_eq!(response.status().as_u16(), 401, "{query}"),
            other => panic!("{query}: expected a 401, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn pane_lifecycle_with_events() {
    let (bridge, _dir) = Bridge::fresh();
    let mut ws = bridge.ws().await;

    let pane = bridge.create_pane("p1").await;
    assert_eq!(pane["workspace_id"], "w1");
    assert_eq!(pane["status"], "idle");
    assert_eq!(
        ws.next().await,
        json!({ "type": "pane_created", "pane": pane })
    );

    tokio::time::sleep(Duration::from_millis(5)).await;
    bridge.create_pane("p2").await;
    assert_eq!(ws.next().await["pane"]["id"], "p2");
    let (status, body) = bridge.get("/v1/panes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["panes"][0]["id"], "p2");
    assert_eq!(body["panes"][1], pane);

    tokio::time::sleep(Duration::from_millis(5)).await;
    let renamed = bridge
        .post("/v1/panes/p1/rename", json!({ "title": "Second" }))
        .await;
    assert_eq!(
        renamed,
        (
            StatusCode::OK,
            json!({ "ok": true, "paneId": "p1", "title": "Second" })
        )
    );
    let event = ws.next().await;
    assert_eq!(event["type"], "pane_renamed");
    assert_eq!(event["paneId"], "p1");
    assert_eq!(event["title"], "Second");
    let (_, body) = bridge.get("/v1/panes").await;
    assert_eq!(body["panes"][0]["id"], "p1");
    assert_eq!(body["panes"][0]["title"], "Second");
}

#[tokio::test]
async fn messages_with_events_and_limit() {
    let (bridge, _dir) = Bridge::fresh();
    bridge.create_pane("p1").await;
    let mut ws = bridge.ws().await;

    for n in 1..=60 {
        let role = if n % 2 == 0 { "agent" } else { "user" };
        let (status, body) = bridge
            .post(
                "/v1/panes/p1/messages",
                json!({ "role": role, "body": format!("m{n} é") }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(body, json!({ "ok": true, "messageId": n }));
        let event = ws.next().await;
        assert_eq!(event["type"], "pane_message");
        assert_eq!(event["paneId"], "p1");
        assert_eq!(event["message"]["id"], n);
        assert_eq!(event["message"]["role"], role);
        assert_eq!(event["message"]["body"], format!("m{n} é"));
    }

    let (status, body) = bridge.get("/v1/panes/p1/messages").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 50);
    let (_, body) = bridge.get("/v1/panes/p1/messages?limit=2").await;
    assert_eq!(body["messages"][0]["id"], 59);
    assert_eq!(body["messages"][1]["id"], 60);
}

#[tokio::test]
async fn bad_requests_get_json_errors() {
    let (bridge, _dir) = Bridge::fresh();
    bridge.create_pane("p1").await;
    let pane = json!({ "id": "p1", "workspace_id": "w", "title": "t", "cwd": "/" });
    let message = json!({ "role": "user", "body": "x" });
    for (path, body, expected) in [
        ("/v1/panes", pane, 409),
        (
            "/v1/panes",
            json!({ "id": " ", "workspace_id": "w", "title": "t", "cwd": "/" }),
            400,
        ),
        ("/v1/panes", json!({ "id": "p2" }), 422),
        ("/v1/panes/nope/rename", json!({ "title": "x" }), 404),
        ("/v1/panes/nope/messages", message, 404),
        (
            "/v1/panes/p1/messages",
            json!({ "role": "root", "body": "x" }),
            422,
        ),
        (
            "/v1/exec",
            json!({ "cmd": "sh", "args": ["-c", "id"] }),
            400,
        ),
        ("/v1/unknown", json!({}), 404),
        ("/health", json!({}), 405),
    ] {
        let (status, body) = bridge.post(path, body).await;
        assert_eq!(status.as_u16(), expected, "{path}: {body}");
        assert_eq!(body["ok"], false);
        assert!(body["error"].is_string());
    }
    assert_eq!(
        bridge.get("/v1/panes/nope/messages").await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        bridge.get("/v1/panes/p1/messages?limit=x").await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn oversized_bodies_are_refused() {
    const LIMIT: usize = 2 * 1024 * 1024;
    let (bridge, _dir) = Bridge::fresh();
    bridge.create_pane("p1").await;
    let overhead = json!({ "title": "" }).to_string().len();
    // One byte over, so the server has read the whole body by the time it refuses.
    for (size, expected) in [(LIMIT, 200), (LIMIT + 1, 413)] {
        let title = "x".repeat(size - overhead);
        let (status, _) = bridge
            .post("/v1/panes/p1/rename", json!({ "title": title }))
            .await;
        assert_eq!(status.as_u16(), expected, "{size} bytes");
    }
}

#[tokio::test]
async fn exec_streams_lines_and_reports_totals() {
    let (bridge, _dir) = Bridge::fresh();
    let mut ws = bridge.ws().await;
    let result = bridge
        .post("/v1/exec", json!({ "cmd": "seq", "args": ["1", "200"] }))
        .await;
    assert_eq!(
        result,
        (
            StatusCode::OK,
            json!({ "ok": true, "lines": 200, "bytes": 692 })
        )
    );
    for n in 0..200 {
        let event = ws.next().await;
        assert_eq!(event["type"], "exec_chunk");
        assert_eq!(event["seq"], n);
        assert_eq!(event["line"], (n + 1).to_string());
    }
}

#[tokio::test]
async fn json_ping_gets_a_matching_pong() {
    let (bridge, _dir) = Bridge::fresh();
    let mut ws = bridge.ws().await;
    ws.send("not json").await;
    ws.send(r#"{"type":"ping","ts":1760000000123}"#).await;
    assert_eq!(
        ws.next().await,
        json!({ "type": "pong", "ts": 1_760_000_000_123_u64 })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hundred_clients_get_every_event_in_order() {
    const CLIENTS: usize = 100;
    const MESSAGES: usize = 100;
    let (bridge, _dir) = Bridge::fresh();
    bridge.create_pane("p1").await;
    let clients = join_all((0..CLIENTS).map(|_| bridge.ws())).await;

    let receive = join_all(clients.into_iter().map(|mut ws| async move {
        let mut ids = Vec::with_capacity(MESSAGES);
        let mut pong = false;
        ws.send(r#"{"type":"ping","ts":1}"#).await;
        while ids.len() < MESSAGES || !pong {
            let event = ws.next().await;
            match event["type"].as_str().unwrap() {
                "pong" => pong = true,
                "pane_message" => ids.push(event["message"]["id"].as_u64().unwrap()),
                other => panic!("unexpected {other}"),
            }
        }
        ids
    }));
    // Posted concurrently, so this also checks that events follow commit order.
    let send = join_all((0..MESSAGES).map(|n| {
        bridge.post(
            "/v1/panes/p1/messages",
            json!({ "role": "agent", "body": n.to_string() }),
        )
    }));
    let (received, sent) = tokio::join!(receive, send);

    assert!(
        sent.iter()
            .all(|(status, _)| *status == StatusCode::CREATED)
    );
    let expected: Vec<u64> = (1..=MESSAGES as u64).collect();
    assert_eq!(received.len(), CLIENTS);
    for ids in received {
        assert_eq!(ids, expected);
    }
}

#[tokio::test]
async fn data_survives_a_killed_process() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("t.sqlite");

    let bridge = Bridge::start(&db);
    bridge.create_pane("p1").await;
    bridge
        .post("/v1/panes/p1/rename", json!({ "title": "Kept" }))
        .await;
    bridge
        .post(
            "/v1/panes/p1/messages",
            json!({ "role": "user", "body": "hello" }),
        )
        .await;
    let panes = bridge.get("/v1/panes").await;
    let messages = bridge.get("/v1/panes/p1/messages").await;
    assert_eq!(panes.1["panes"][0]["title"], "Kept");
    assert_eq!(messages.1["messages"][0]["body"], "hello");
    drop(bridge);

    let bridge = Bridge::start(&db);
    assert_eq!(bridge.get("/v1/panes").await, panes);
    assert_eq!(bridge.get("/v1/panes/p1/messages").await, messages);
    let (_, body) = bridge
        .post(
            "/v1/panes/p1/messages",
            json!({ "role": "agent", "body": "again" }),
        )
        .await;
    assert_eq!(body["messageId"], 2);
}
