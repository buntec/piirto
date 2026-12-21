//! Exercise the actual executable, ephemeral loopback ports and isolated journals.
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    process::{Child, Command, Stdio},
    thread,
    time::Duration,
};
use tempfile::TempDir;
use tungstenite::{Message, WebSocket, client::IntoClientRequest};

const SEED: &str = include_str!("../../../fixtures/seed.json");
const MOVE: &str = include_str!("../../../fixtures/move.json");
const RENAME: &str = include_str!("../../../fixtures/rename.json");
const AGENT: &str = include_str!("../../../fixtures/agent.json");
const ADA: &str = "/api/batches?id=ada&kind=human";
const BOB: &str = "/api/batches?id=bob&kind=human";
const PLANNER: &str = "/api/batches?id=planner&kind=agent";
const UI: &str = "http://127.0.0.1:5173";
type Socket = WebSocket<TcpStream>;

struct Host {
    process: Child,
    address: String,
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.process.kill();
        self.process.wait().unwrap();
    }
}

impl Host {
    fn start(dir: &TempDir) -> Self {
        let mut process = Command::new(env!("CARGO_BIN_EXE_piirto-host"))
            .env("PIIRTO_DATA_DIR", dir.path())
            .env("PIIRTO_PORT", "0")
            .env("PIIRTO_UI_PORT", "5173")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let mut host = Self {
            process,
            address: String::new(),
        };
        host.address = line
            .trim()
            .strip_prefix("http://")
            .expect("host failed to start")
            .into();
        assert!(host.address.starts_with("127.0.0.1:"));
        host
    }

    fn tcp(&self) -> TcpStream {
        let stream = TcpStream::connect(&self.address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
    }

    // Raw HTTP also lets us exercise duplicate headers and lose a response.
    fn request(&self, method: &str, path: &str, headers: &str, body: &str) -> TcpStream {
        let mut stream = self.tcp();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            self.address,
            body.len()
        );
        stream.write_all(request.as_bytes()).unwrap();
        stream
    }

    fn get(&self, path: &str) -> Value {
        response(self.request("GET", path, "", ""), 200)
    }

    fn post(&self, path: &str, body: &str, status: u16) -> Value {
        response(
            self.request("POST", path, "Content-Type: application/json\r\n", body),
            status,
        )
    }

    fn connect(&self, id: &str) -> Socket {
        let mut request = format!("ws://{}/api/live?id={id}", self.address)
            .into_client_request()
            .unwrap();
        request.headers_mut().insert("Origin", UI.parse().unwrap());
        tungstenite::client(request, self.tcp()).unwrap().0
    }

    fn rejected_upgrade(&self, path: &str, status: u16, code: &str) {
        let url = format!("ws://{}{path}", self.address);
        let mut stream = self.tcp();
        let Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(reply))) =
            tungstenite::client(url, &mut stream)
        else {
            panic!("expected HTTP rejection for {path}");
        };
        assert_eq!(reply.status(), status);
        assert_eq!(reply.headers()["content-type"], "application/json");
        // Tungstenite returns only the body bytes read alongside the headers.
        let size = reply.headers()["content-length"]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        let buffered = reply.into_body().unwrap();
        let body: Value =
            serde_json::from_reader(buffered.as_slice().chain(stream).take(size)).unwrap();
        assert_eq!(body["code"], code);
    }
}

fn raw(mut stream: TcpStream, status: u16) -> String {
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    assert!(
        response.starts_with(&format!("HTTP/1.1 {status} ")),
        "{response}"
    );
    response
}

fn response(stream: TcpStream, status: u16) -> Value {
    let response = raw(stream, status);
    serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
}

fn event(socket: &mut Socket, kind: &str) -> Value {
    let message = socket.read().unwrap();
    let event: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(event["type"], kind, "{event}");
    event
}

fn update(socket: &mut Socket, body: Value) {
    socket.send(Message::text(body.to_string())).unwrap();
}

#[test]
fn two_sessions_agent_lost_ack_and_process_restart() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let mut ada = host.connect("ada");
    let hello = event(&mut ada, "hello");
    let id = &hello["sessionId"];
    let selection = format!("/api/sessions/{}/selection", id.as_str().unwrap());
    assert_eq!(
        hello["snapshot"],
        json!({"version":1,"revision":0,"objects":[]})
    );
    assert_eq!(hello["change"], Value::Null);

    let mut bob = host.connect("bob");
    let bob_hello = event(&mut bob, "hello");
    assert_ne!(id, &bob_hello["sessionId"]);
    assert_eq!(
        event(&mut ada, "presence")["participants"],
        bob_hello["participants"]
    );

    let seed = host.post(ADA, SEED, 200);
    let journal = dir.path().join("board.json");
    let saved = fs::read(&journal).unwrap();
    let restored = piirto_core::Board::restore(&saved).unwrap();
    assert_eq!(restored.snapshot().revision, 1);
    let seeded = event(&mut ada, "board");
    assert_eq!(seeded["change"], seed["change"]);
    assert_eq!(seeded, event(&mut bob, "board"));

    update(
        &mut ada,
        json!({"cursor":{"x":10.5,"y":-1},"selection":["api"]}),
    );
    let presence = event(&mut bob, "presence");
    assert_eq!(presence, event(&mut ada, "presence"));
    assert_eq!(presence["participants"][0]["cursor"]["x"], 10.5);
    assert_eq!(presence["participants"][1]["selection"], json!([]));
    assert_eq!(
        host.get("/api/sessions"),
        json!([
            {"sessionId":id,"actor":{"id":"ada","kind":"human"}},
            {"sessionId":bob_hello["sessionId"],"actor":{"id":"bob","kind":"human"}}
        ])
    );
    assert_eq!(
        host.get(&selection),
        json!({
            "sessionId":id, "actor":{"id":"ada","kind":"human"}, "selection":["api"], "revision":1
        })
    );
    assert_eq!(host.get("/api/board"), seeded["snapshot"]);
    assert_eq!(fs::read(&journal).unwrap(), saved);

    host.post(BOB, MOVE, 200);
    let pending = host.request("POST", PLANNER, "Content-Type: application/json\r\n", AGENT);
    let moved = event(&mut ada, "board");
    assert_eq!(moved["snapshot"]["revision"], 2);
    assert_eq!(moved, event(&mut bob, "board"));
    let accepted = event(&mut ada, "board");
    drop(pending); // The request reached the board, but we never read the receipt.
    assert_eq!(accepted, event(&mut bob, "board"));
    assert_eq!(accepted["snapshot"]["revision"], 3);
    assert_eq!(accepted["snapshot"]["objects"][0]["label"], "Public API");
    assert_eq!(accepted["snapshot"]["objects"][0]["position"]["x"], 120.0);
    assert_eq!(accepted["snapshot"]["objects"].as_array().unwrap().len(), 6);
    let mut receipt: Value =
        serde_json::from_str(include_str!("../../../fixtures/accepted.json")).unwrap();
    assert_eq!(accepted["change"], receipt["change"]);
    receipt["replayed"] = json!(true);
    assert_eq!(host.post(PLANNER, AGENT, 200), receipt);

    // A replay must not interpose a duplicate board event before the leave.
    drop(ada);
    assert_eq!(
        event(&mut bob, "presence")["participants"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        response(host.request("GET", &selection, "", ""), 404)["code"],
        "unknownSession"
    );
    let mut ada_again = host.connect("ada");
    let reconnect = event(&mut ada_again, "hello");
    assert_ne!(&reconnect["sessionId"], id);
    assert_eq!(reconnect["snapshot"], accepted["snapshot"]);
    assert_eq!(reconnect["change"], accepted["change"]);
    assert_eq!(reconnect["participants"][1]["selection"], json!([]));
    assert_eq!(reconnect["participants"][1]["cursor"], Value::Null);
    update(
        &mut ada_again,
        json!({"cursor":{"x":5,"y":6},"selection":["cache"]}),
    );
    event(&mut ada_again, "presence");

    drop(host); // Kill without a graceful shutdown, with two live sockets.
    let restarted = Host::start(&dir);
    assert_eq!(restarted.get("/api/sessions"), json!([]));
    let mut fresh = restarted.connect("ada");
    let recovered = event(&mut fresh, "hello");
    assert_ne!(recovered["sessionId"], reconnect["sessionId"]);
    assert_eq!(recovered["change"], accepted["change"]);
    assert_eq!(recovered["participants"][0]["selection"], json!([]));
    assert_eq!(recovered["participants"][0]["cursor"], Value::Null);
    assert_eq!(restarted.post(PLANNER, AGENT, 200), receipt);
    assert_eq!(restarted.post(ADA, SEED, 200)["change"]["revision"], 1);
    assert_eq!(restarted.get("/api/board"), accepted["snapshot"]);
    assert_eq!(restarted.post(BOB, RENAME, 409)["changedAt"], 3);
}

#[test]
fn stale_label_is_atomic_and_rejections_leave_no_event_or_receipt() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    host.post(ADA, SEED, 200);
    let mut observer = host.connect("ada");
    host.post(BOB, RENAME, 200);
    // A commit concurrent with subscription belongs either in hello or next in line.
    let hello = event(&mut observer, "hello");
    let before = match hello["snapshot"]["revision"].as_u64().unwrap() {
        1 => event(&mut observer, "board"),
        2 => hello,
        other => panic!("unexpected revision {other}"),
    };
    let expected: Value =
        serde_json::from_str(include_str!("../../../fixtures/conflict.json")).unwrap();
    assert_eq!(host.post(PLANNER, AGENT, 409), expected);
    assert_eq!(host.get("/api/board"), before["snapshot"]);
    let revised = AGENT.replace("\"baseRevision\": 1", "\"baseRevision\": 2");
    assert_eq!(host.post(PLANNER, &revised, 200)["replayed"], false);
    assert_eq!(event(&mut observer, "board")["change"]["revision"], 3);
    assert_eq!(host.post(PLANNER, AGENT, 409)["code"], "requestIdReused");
}

#[test]
fn concurrent_writers_serialize_and_retries_only_publish_once() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    host.post(ADA, SEED, 200);
    let mut observer = host.connect("ada");
    event(&mut observer, "hello");

    let receipts = thread::scope(|scope| {
        let a = scope.spawn(|| host.post(PLANNER, AGENT, 200));
        let b = scope.spawn(|| host.post(PLANNER, AGENT, 200));
        let c = scope.spawn(|| host.post(BOB, MOVE, 200));
        [a.join().unwrap(), b.join().unwrap(), c.join().unwrap()]
    });
    assert_eq!(receipts[0]["change"], receipts[1]["change"]);
    assert_ne!(receipts[0]["replayed"], receipts[1]["replayed"]);
    assert_ne!(
        receipts[0]["change"]["revision"],
        receipts[2]["change"]["revision"]
    );
    for revision in 2..=3 {
        let board = event(&mut observer, "board");
        assert_eq!(board["snapshot"]["revision"], revision);
        assert_eq!(board["change"]["revision"], revision);
    }
    update(&mut observer, json!({"cursor":null,"selection":["cache"]}));
    event(&mut observer, "presence");
    let board = host.get("/api/board");
    assert_eq!(board["objects"][0]["position"]["x"], 120.0);
    assert_eq!(board["objects"][0]["label"], "Public API");
    drop(host);
    assert_eq!(Host::start(&dir).get("/api/board"), board);
}

#[test]
fn same_name_sessions_are_independent_and_deletes_prune_selection() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    host.post(ADA, SEED, 200);
    let mut first = host.connect("ada");
    let id = event(&mut first, "hello")["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut second = host.connect("ada");
    let other = event(&mut second, "hello")["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(id, other);
    event(&mut first, "presence");
    update(
        &mut first,
        json!({"cursor":null,"selection":["api-db","api","missing","api-db","api"]}),
    );
    let presence = event(&mut second, "presence");
    assert_eq!(
        presence["participants"][0]["selection"],
        json!(["api-db", "api"])
    );
    update(&mut second, json!({"cursor":null,"selection":["db"]}));
    event(&mut second, "presence");
    let selection =
        |session| host.get(&format!("/api/sessions/{session}/selection"))["selection"].clone();
    assert_eq!(selection(&id), json!(["api-db", "api"]));
    assert_eq!(selection(&other), json!(["db"]));

    host.post(
        BOB,
        r#"{"requestId":"remove","baseRevision":1,"operations":[{"op":"delete","id":"api"}]}"#,
        200,
    );
    event(&mut second, "board");
    let after = event(&mut second, "presence");
    assert_eq!(after["participants"][0]["selection"], json!([]));
    assert_eq!(selection(&id), json!([]));
    assert_eq!(selection(&other), json!(["db"]));

    // The socket owns its session. It cannot address someone else's selection.
    update(
        &mut first,
        json!({"sessionId":other,"cursor":null,"selection":[]}),
    );
    let left = event(&mut second, "presence");
    assert_eq!(left["participants"].as_array().unwrap().len(), 1);
    assert_eq!(selection(&other), json!(["db"]));
    assert_eq!(host.get("/api/board")["revision"], 2);
}

#[test]
fn live_session_completes_the_close_handshake() {
    use tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let mut socket = host.connect("ada");
    event(&mut socket, "hello");
    let mut invalid = host.connect("bob");
    event(&mut invalid, "hello");
    event(&mut socket, "presence");
    update(
        &mut invalid,
        json!({"selection":[],"cursor":null,"sessionId":"other"}),
    );
    assert!(
        matches!(invalid.read().unwrap(), Message::Close(Some(frame)) if frame.code == CloseCode::Policy)
    );
    event(&mut socket, "presence");

    let close = CloseFrame {
        code: CloseCode::Normal,
        reason: "bye".into(),
    };
    socket.close(Some(close.clone())).unwrap();
    assert_eq!(socket.read().unwrap(), Message::Close(Some(close)));
}

#[test]
fn live_query_errors_are_json_before_upgrade() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    for path in [
        "/api/live",
        "/api/live?id=",
        "/api/live?id=bad%20id",
        "/api/live?id=ada&id=bob",
        "/api/live?id=ada&kind=agent",
    ] {
        host.rejected_upgrade(path, 400, "invalidActor");
        assert_eq!(
            response(host.request("GET", path, "", ""), 400)["code"],
            "invalidActor"
        );
    }
    assert_eq!(host.get("/api/sessions"), json!([]));
}

#[test]
fn full_room_rejects_upgrade_until_a_session_leaves() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let mut clients = Vec::new();
    for count in 1..=16 {
        let mut socket = host.connect("ada");
        let hello = event(&mut socket, "hello");
        assert_eq!(hello["participants"].as_array().unwrap().len(), count);
        clients.push(socket);
    }
    host.rejected_upgrade("/api/live?id=bob", 503, "tooManySessions");
    assert_eq!(host.get("/api/sessions").as_array().unwrap().len(), 16);

    drop(clients.remove(0));
    let left = event(clients.last_mut().unwrap(), "presence");
    assert_eq!(left["participants"].as_array().unwrap().len(), 15);
    let mut replacement = host.connect("bob");
    let hello = event(&mut replacement, "hello");
    assert_eq!(hello["participants"].as_array().unwrap().len(), 16);
}

#[test]
fn failed_save_leaves_readers_and_retry_key_untouched() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let mut observer = host.connect("ada");
    let before = event(&mut observer, "hello");
    let path = dir.path().join("board.json");
    fs::create_dir(&path).unwrap(); // Force atomic replacement to fail.
    assert_eq!(host.post(ADA, SEED, 500)["code"], "storage");
    assert_eq!(host.get("/api/board"), before["snapshot"]);
    fs::remove_dir(path).unwrap();
    let changed = SEED.replace("Database", "Store");
    assert_eq!(host.post(ADA, &changed, 200)["replayed"], false);
    let event = event(&mut observer, "board");
    assert_eq!(event["snapshot"]["objects"][1]["label"], "Store");
    assert_eq!(event["snapshot"]["revision"], 1);
}

#[test]
fn enforces_host_and_origin_on_reads_writes_and_upgrades() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    for headers in [
        "Host: evil.test\r\n",
        "Origin: null\r\n",
        "Origin: http://127.0.0.1:5173.evil.test\r\n",
        "Origin: http://127.0.0.1:5174\r\n",
        "Origin: http://127.0.0.1:5173\r\nOrigin: https://evil.test\r\n",
    ] {
        raw(host.request("GET", "/api/board", headers, ""), 403);
    }
    let mut spoofed = host.tcp();
    write!(
        spoofed,
        "GET /api/board HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    raw(spoofed, 403);
    raw(
        host.request(
            "POST",
            ADA,
            "Origin: https://evil.test\r\nContent-Type: application/json\r\n",
            SEED,
        ),
        403,
    );
    let mut request = format!("ws://{}/api/live?id=ada", host.address)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", "https://evil.test".parse().unwrap());
    assert!(matches!(tungstenite::client(request, host.tcp()),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) if r.status() == 403));
    assert_eq!(host.get("/api/sessions"), json!([]));

    let preflight = raw(
        host.request(
            "OPTIONS",
            ADA,
            &format!("Origin: {UI}\r\nAccess-Control-Request-Method: POST\r\n"),
            "",
        ),
        204,
    );
    assert!(preflight.contains(&format!("access-control-allow-origin: {UI}")));
    let same_origin = format!("Origin: http://{}\r\n", host.address);
    assert_eq!(
        response(host.request("GET", "/api/board", &same_origin, ""), 200)["revision"],
        0
    );
}

#[test]
fn previous_journals_keep_receipts_for_long_ids() {
    use piirto_core::{Actor, ActorKind, Board};

    let dir = TempDir::new().unwrap();
    let mut previous = Board::default();
    let body = json!({
        "requestId":"old-draw", "baseRevision":0,
        "operations":[{"op":"create","object":{
            "type":"stroke","id":"x".repeat(256),"points":[{"x":0,"y":0},{"x":1,"y":1}]
        }}]
    })
    .to_string();
    let ada = Actor {
        id: "ada".into(),
        kind: ActorKind::Human,
    };
    previous
        .apply(ada, serde_json::from_str(&body).unwrap())
        .unwrap();
    fs::write(dir.path().join("board.json"), previous.save().unwrap()).unwrap();

    let host = Host::start(&dir);
    let retry = host.post(ADA, &body, 200);
    assert_eq!(retry["replayed"], true);
    assert_eq!(retry["change"]["revision"], 1);
    assert_eq!(host.get("/api/board")["revision"], 1);
}

#[test]
fn accepted_ids_fit_a_full_selection_even_after_json_escaping() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let create = |id: &str| {
        json!({
            "op":"create","object":{"type":"stroke","id":id,"points":[{"x":0,"y":0},{"x":1,"y":1}]}
        })
    };
    // Each NUL takes six bytes on the wire. Include quotes and four digits.
    let ids: Vec<_> = (0..64)
        .map(|i| format!("{i:04}{}", "\0".repeat(39)))
        .collect();
    for oversized in ["x".repeat(16 * 1024), format!("{}x", ids[0])] {
        let batch = json!({"requestId":"draw","baseRevision":0,"operations":[create("first"),create(&oversized)]});
        assert_eq!(host.post(ADA, &batch.to_string(), 413)["code"], "tooLarge");
        assert_eq!(host.get("/api/board")["revision"], 0);
    }

    let operations: Vec<_> = ids.iter().map(|id| create(id)).collect();
    let batch = json!({"requestId":"draw","baseRevision":0,"operations":operations});
    host.post(ADA, &batch.to_string(), 200);
    let mut ada = host.connect("ada");
    event(&mut ada, "hello");
    update(&mut ada, json!({"cursor":{"x":5,"y":6},"selection":ids}));
    assert_eq!(
        event(&mut ada, "presence")["participants"][0]["selection"],
        json!(ids)
    );
}

#[test]
fn rejects_bad_json_identity_and_oversized_inputs() {
    let dir = TempDir::new().unwrap();
    let host = Host::start(&dir);
    let duplicate = r#"{"requestId":"a","requestId":"b","baseRevision":0,"operations":[]}"#;
    for bad in [
        duplicate,
        "{}",
        "[]",
        r#"{"actor":{},"requestId":"a","baseRevision":0,"operations":[]}"#,
    ] {
        assert_eq!(host.post(ADA, bad, 400)["code"], "invalidJson");
    }
    assert_eq!(
        host.post(
            ADA,
            r#"{"requestId":"a","baseRevision":0,"operations":[]}"#,
            422
        )["code"],
        "emptyBatch"
    );
    assert_eq!(
        host.post("/api/batches?id=&kind=human", SEED, 400)["code"],
        "invalidActor"
    );
    raw(
        host.request("POST", ADA, "Content-Type: text/plain\r\n", SEED),
        415,
    );
    assert_eq!(
        host.post(ADA, &" ".repeat(256 * 1024 + 1), 413)["code"],
        "tooLarge"
    );
    let operations = vec![json!({"op":"delete","id":"x"}); 257];
    let batch = json!({"requestId":"large","baseRevision":0,"operations":operations});
    assert_eq!(host.post(ADA, &batch.to_string(), 413)["code"], "tooLarge");

    let mut observer = host.connect("observer");
    event(&mut observer, "hello");
    for invalid in [
        json!([null, []]),
        json!({"cursor":[0,1],"selection":[]}),
        json!({"cursor":{"x":4},"selection":[]}),
        json!({"cursor":null,"selection":vec!["x"; 65]}),
        json!({"cursor":null,"selection":["x".repeat(16*1024)]}),
    ] {
        let mut socket = host.connect("ada");
        event(&mut socket, "hello");
        event(&mut observer, "presence");
        update(&mut socket, invalid);
        assert_eq!(
            event(&mut observer, "presence")["participants"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    assert_eq!(host.get("/api/board")["revision"], 0);
}
