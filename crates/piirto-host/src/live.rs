use crate::{App, error, valid_id};
use axum::{
    Json,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, Utf8Bytes, WebSocket},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use piirto_core::{Actor, ActorKind, Board, Change, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{sync::broadcast, time};

const MAX_MESSAGE: usize = 16 * 1024;
const MAX_SESSIONS: usize = 16;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Participant {
    session_id: String,
    actor: Actor,
    cursor: Cursor,
    selection: Vec<String>,
}

// Untagged struct variants require named fields, ruling out positional
// arrays. Only the socket itself identifies the sender.
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum ClientMessage {
    Presence {
        cursor: Cursor,
        selection: Vec<String>,
    },
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(untagged, deny_unknown_fields)]
enum Cursor {
    Visible { x: f64, y: f64 },
    Hidden,
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Event<'a> {
    Hello {
        session_id: &'a str,
        snapshot: &'a Snapshot,
        change: Option<Change>,
        participants: &'a [Participant],
    },
    Board {
        snapshot: &'a Snapshot,
        change: &'a Change,
    },
    Presence {
        participants: &'a [Participant],
    },
}

impl Event<'_> {
    fn encode(self) -> Utf8Bytes {
        serde_json::to_string(&self).unwrap().into()
    }
}

pub struct Room {
    pub board: Arc<Board>,
    participants: Vec<Participant>,
    events: broadcast::Sender<Utf8Bytes>,
}

impl Room {
    pub fn new(board: Board) -> Self {
        Self {
            board: Arc::new(board),
            participants: Vec::new(),
            events: broadcast::Sender::new(32),
        }
    }

    pub fn publish(&mut self, board: Board, change: &Change) {
        self.board = Arc::new(board);
        let snapshot = self.board.snapshot();
        let _ = self.events.send(Event::Board { snapshot, change }.encode());

        // A single rectangle deletion may also have removed selected arrows.
        let mut changed = false;
        for p in &mut self.participants {
            let before = p.selection.len();
            p.selection.retain(|id| snapshot.get(id).is_some());
            changed |= before != p.selection.len();
        }
        if changed {
            self.broadcast_presence();
        }
    }

    fn broadcast_presence(&self) {
        let _ = self.events.send(
            Event::Presence {
                participants: &self.participants,
            }
            .encode(),
        );
    }

    fn join(
        &mut self,
        id: String,
        session_id: &str,
    ) -> Option<(Utf8Bytes, broadcast::Receiver<Utf8Bytes>)> {
        if self.participants.len() >= MAX_SESSIONS {
            return None;
        }
        self.participants.push(Participant {
            session_id: session_id.into(),
            actor: Actor {
                id,
                kind: ActorKind::Human,
            },
            cursor: Cursor::Hidden,
            selection: Vec::new(),
        });
        self.broadcast_presence();

        // Capture state and subscribe under the same lock used to publish. Any
        // commit after this point queues behind hello, even during its send.
        let hello = Event::Hello {
            session_id,
            snapshot: self.board.snapshot(),
            change: self.board.last_change(),
            participants: &self.participants,
        };
        Some((hello.encode(), self.events.subscribe()))
    }

    fn update(&mut self, session_id: &str, cursor: Cursor, mut selection: Vec<String>) {
        let p = self
            .participants
            .iter_mut()
            .find(|p| p.session_id == session_id)
            .unwrap();
        // A presence update may race a delete. Never reintroduce removed IDs.
        selection.retain(|id| self.board.snapshot().get(id).is_some());
        if p.cursor != cursor || p.selection != selection {
            p.cursor = cursor;
            p.selection = selection;
            self.broadcast_presence();
        }
    }

    fn leave(&mut self, session_id: &str) {
        self.participants.retain(|p| p.session_id != session_id);
        self.broadcast_presence();
    }
}

pub async fn sessions(State(app): State<App>) -> Response {
    let room = app.room.lock().unwrap();
    Json(
        room.participants
            .iter()
            .map(|p| json!({ "sessionId": p.session_id, "actor": p.actor }))
            .collect::<Vec<_>>(),
    )
    .into_response()
}

pub async fn selection(State(app): State<App>, Path(id): Path<String>) -> Response {
    let room = app.room.lock().unwrap();
    let Some(p) = room.participants.iter().find(|p| p.session_id == id) else {
        return error(
            StatusCode::NOT_FOUND,
            "unknownSession",
            "Session is no longer present",
        );
    };
    Json(json!({
        "sessionId": p.session_id,
        "actor": p.actor,
        "selection": p.selection,
        "revision": room.board.snapshot().revision,
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    id: String,
}

pub async fn upgrade(
    State(app): State<App>,
    Query(Identity { id }): Query<Identity>,
    ws: WebSocketUpgrade,
) -> Response {
    if !valid_id(&id) {
        return error(
            StatusCode::BAD_REQUEST,
            "invalidActor",
            "Provide a valid human id",
        );
    }
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let session_id = format!("{:032x}", rand::random::<u128>());
            let joined = app.room.lock().unwrap().join(id, &session_id);
            if let Some((hello, events)) = joined {
                stream(socket, &app, &session_id, hello, events).await;
                app.room.lock().unwrap().leave(&session_id);
            }
        })
}

async fn stream(
    mut socket: WebSocket,
    app: &App,
    session_id: &str,
    hello: Utf8Bytes,
    mut events: broadcast::Receiver<Utf8Bytes>,
) {
    if !send(&mut socket, Message::Text(hello)).await {
        return;
    }

    let mut heartbeat = time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    let mut waiting = false;
    loop {
        let outgoing = tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let Ok(ClientMessage::Presence { cursor, selection }) = serde_json::from_str(&text) else { break };
                    if selection.len() > 64 {
                        break;
                    }
                    app.room.lock().unwrap().update(session_id, cursor, selection);
                    continue;
                }
                Some(Ok(Message::Pong(_))) => {
                    waiting = false;
                    continue;
                }
                Some(Ok(Message::Ping(_))) => continue,
                _ => break,
            },
            event = events.recv() => match event {
                Ok(text) => Message::Text(text),
                // A lagging reader must reconnect for a fresh snapshot.
                Err(_) => break,
            },
            _ = heartbeat.tick() => {
                if waiting {
                    break;
                }
                waiting = true;
                Message::Ping(Default::default())
            }
        };
        if !send(&mut socket, outgoing).await {
            break;
        }
    }
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        time::timeout(Duration::from_secs(5), socket.send(message)).await,
        Ok(Ok(()))
    )
}
