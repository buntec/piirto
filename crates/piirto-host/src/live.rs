use crate::{App, error, valid_id};
use axum::{
    Json,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        rejection::QueryRejection,
        ws::{
            CloseFrame, Message, Utf8Bytes, WebSocket, close_code,
            rejection::WebSocketUpgradeRejection,
        },
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::SinkExt;
use piirto_core::{Actor, ActorKind, Board, Change, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, broadcast},
    time,
};

const MAX_MESSAGE: usize = 16 * 1024;
const MAX_SELECTION: usize = 64;
// Leave room for the cursor, keys and separators in a full selection.
const MAX_ID_JSON_BYTES: usize = 240;
const MAX_SESSIONS: usize = 16;
const SEND_TIMEOUT: Duration = Duration::from_secs(5);

pub fn selectable_id(id: &str) -> bool {
    serde_json::to_vec(id).unwrap().len() <= MAX_ID_JSON_BYTES
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Participant {
    #[serde(skip)]
    _slot: OwnedSemaphorePermit,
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
    slots: Arc<Semaphore>,
    participants: Vec<Participant>,
    events: broadcast::Sender<Utf8Bytes>,
}

impl Room {
    pub fn new(board: Board) -> Self {
        Self {
            board: Arc::new(board),
            slots: Arc::new(Semaphore::new(MAX_SESSIONS)),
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
        slot: OwnedSemaphorePermit,
    ) -> (Utf8Bytes, broadcast::Receiver<Utf8Bytes>) {
        self.participants.push(Participant {
            _slot: slot,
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
        (hello.encode(), self.events.subscribe())
    }

    fn update(&mut self, session_id: &str, cursor: Cursor, mut selection: Vec<String>) {
        let p = self
            .participants
            .iter_mut()
            .find(|p| p.session_id == session_id)
            .unwrap();
        // Keep the first occurrence of each live ID, even across a racing delete.
        let snapshot = self.board.snapshot();
        let mut seen = HashSet::new();
        selection.retain(|id| {
            snapshot
                .get(id)
                .is_some_and(|object| seen.insert(object.id()))
        });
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
    identity: Result<Query<Identity>, QueryRejection>,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let id = match identity {
        Ok(Query(Identity { id })) if valid_id(&id) => id,
        _ => {
            return error(
                StatusCode::BAD_REQUEST,
                "invalidActor",
                "Provide a valid human id",
            );
        }
    };
    let ws = match ws {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };

    // Reserve before sending 101, including upgrades still in flight. A failed
    // upgrade drops the callback and its permit. Otherwise leave releases it.
    let slots = app.room.lock().unwrap().slots.clone();
    let Ok(slot) = slots.try_acquire_owned() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "tooManySessions",
            "Room is full. Retry after a session leaves",
        );
    };
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let session_id = format!("{:032x}", rand::random::<u128>());
            let (hello, events) = app.room.lock().unwrap().join(id, &session_id, slot);
            stream(socket, &app, &session_id, hello, events).await;
            app.room.lock().unwrap().leave(&session_id);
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
    let (code, reason) = loop {
        let outgoing = tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let Ok(ClientMessage::Presence { cursor, selection }) = serde_json::from_str(&text) else {
                        break (close_code::POLICY, "Invalid presence message");
                    };
                    if selection.len() > MAX_SELECTION {
                        break (close_code::POLICY, "At most 64 selected IDs");
                    }
                    app.room.lock().unwrap().update(session_id, cursor, selection);
                    continue;
                }
                Some(Ok(Message::Pong(_))) => {
                    waiting = false;
                    continue;
                }
                Some(Ok(Message::Ping(_))) => continue,
                Some(Ok(Message::Binary(_))) => break (close_code::UNSUPPORTED, "Expected JSON text"),
                Some(Ok(Message::Close(_))) => {
                    // The WebSocket queues the reply. Dropping it here would
                    // turn a normal client close into an abnormal disconnect.
                    let _ = time::timeout(SEND_TIMEOUT, socket.flush()).await;
                    return;
                }
                Some(Err(_)) | None => return,
            },
            event = events.recv() => match event {
                Ok(text) => Message::Text(text),
                Err(_) => break (close_code::AGAIN, "Reconnect for a fresh snapshot"),
            },
            _ = heartbeat.tick() => {
                if waiting {
                    return;
                }
                waiting = true;
                Message::Ping(Default::default())
            }
        };
        if !send(&mut socket, outgoing).await {
            return;
        }
    };
    let close = CloseFrame {
        code,
        reason: reason.into(),
    };
    send(&mut socket, Message::Close(Some(close))).await;
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        time::timeout(SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}
