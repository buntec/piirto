//! Loopback-only, single-board demo. See docs/host.md for the wire contract.
mod live;
mod storage;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, Request, State, rejection::JsonRejection},
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use live::Room;
use piirto_core::{Actor, Batch, ErrorCode, Operation};
use serde_json::json;
use std::{
    env, io,
    net::Ipv4Addr,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use storage::Journal;
use tokio::{net::TcpListener, sync::Mutex as AsyncMutex};

#[derive(Clone)]
struct App {
    room: Arc<Mutex<Room>>,
    journal: Arc<AsyncMutex<Journal>>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = match env::var_os("PIIRTO_DATA_DIR") {
        Some(path) if !path.is_empty() => PathBuf::from(path),
        Some(_) => return Err("PIIRTO_DATA_DIR cannot be empty".into()),
        None => env::home_dir()
            .ok_or("Set PIIRTO_DATA_DIR")?
            .join(".local/state/piirto/demo"),
    };
    let (journal, board) = Journal::open(dir.clone())
        .map_err(|e| format!("Cannot open board in {}: {e}", dir.display()))?;
    let app = App {
        room: Arc::new(Mutex::new(Room::new(board))),
        journal: Arc::new(AsyncMutex::new(journal)),
    };

    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, port("PIIRTO_PORT")?.unwrap_or(8787))).await?;
    let host = authority(listener.local_addr()?.port());
    let origin = format!("http://{host}");
    let access = LocalAccess {
        host,
        origin: origin.clone(),
        ui: port("PIIRTO_UI_PORT")?.map(|port| format!("http://{}", authority(port))),
    };
    let router = Router::new()
        .route("/api/board", get(snapshot))
        .route("/api/batches", post(submit).options(preflight))
        .route("/api/sessions", get(live::sessions))
        .route("/api/sessions/{id}/selection", get(live::selection))
        .route("/api/live", get(live::upgrade))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(access, local_only))
        .with_state(app);

    println!("{origin}");
    axum::serve(listener, router).await?;
    Ok(())
}

fn port(key: &str) -> Result<Option<u16>, Box<dyn std::error::Error>> {
    match env::var(key) {
        Ok(value) => Ok(Some(value.parse().map_err(|_| format!("Invalid {key}"))?)),
        Err(env::VarError::NotPresent) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn authority(port: u16) -> String {
    if port == 80 {
        "127.0.0.1".into()
    } else {
        format!("127.0.0.1:{port}")
    }
}

#[derive(Clone)]
struct LocalAccess {
    host: String,
    origin: String,
    ui: Option<String>,
}

async fn local_only(State(access): State<LocalAccess>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let valid_host = headers
        .get_all(header::HOST)
        .iter()
        .eq([access.host.as_str()]);
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let origin = origins.next().cloned();
    let valid_origin = origin.as_ref().is_none_or(|o| {
        o == access.origin.as_str() || access.ui.as_ref().is_some_and(|ui| o == ui.as_str())
    }) && origins.next().is_none();
    if req.uri().authority().is_some() || !valid_host || !valid_origin {
        return error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Unexpected host or origin",
        );
    }

    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response
}

async fn preflight() -> impl IntoResponse {
    (
        StatusCode::NO_CONTENT,
        [
            (header::ACCESS_CONTROL_ALLOW_METHODS, "POST"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type"),
        ],
    )
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "code": code, "message": message }))).into_response()
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

async fn snapshot(State(app): State<App>) -> Response {
    let board = app.room.lock().unwrap().board.clone();
    Json(board.snapshot()).into_response()
}

async fn submit(
    State(app): State<App>,
    actor: Result<Query<Actor>, axum::extract::rejection::QueryRejection>,
    body: Result<Json<Batch>, JsonRejection>,
) -> Response {
    let actor = match actor {
        Ok(Query(actor)) if valid_id(&actor.id) => actor,
        _ => {
            return error(
                StatusCode::BAD_REQUEST,
                "invalidActor",
                "Provide id and kind",
            );
        }
    };
    let batch = match body {
        Ok(Json(batch)) => batch,
        Err(e) => {
            let (status, code) = match e.status() {
                StatusCode::PAYLOAD_TOO_LARGE => (e.status(), "tooLarge"),
                StatusCode::UNSUPPORTED_MEDIA_TYPE => (e.status(), "contentType"),
                _ => (StatusCode::BAD_REQUEST, "invalidJson"),
            };
            return error(status, code, &e.body_text());
        }
    };
    if batch.operations.len() > 256 {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "tooLarge",
            "At most 256 operations",
        );
    }

    // Acquire the sole writer permit asynchronously. Move it into the blocking
    // job so losing an HTTP connection cannot cancel half a commit. Readers
    // and presence can use the last durable board while the next one syncs.
    let mut journal = app.journal.lock_owned().await;
    tokio::task::spawn_blocking(move || commit(&app.room, &mut journal, actor, batch))
        .await
        .expect("board writer panicked")
}

fn commit(room: &Mutex<Room>, journal: &mut Journal, actor: Actor, batch: Batch) -> Response {
    let oversized_id = batch
        .operations
        .iter()
        .any(|op| matches!(op, Operation::Create { object } if !live::selectable_id(object.id())));
    let current = room.lock().unwrap().board.clone();
    let mut candidate = (*current).clone();
    let outcome = match candidate.apply(actor, batch) {
        // Honor existing receipts even if an earlier host allowed larger IDs.
        Ok(outcome) if outcome.replayed => return Json(outcome).into_response(),
        Ok(_) if oversized_id => {
            return error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "tooLarge",
                "New object IDs must fit in 240 bytes as JSON strings",
            );
        }
        Ok(outcome) => outcome,
        Err(edit) => {
            let status = match edit.code {
                ErrorCode::Conflict | ErrorCode::RequestIdReused | ErrorCode::FutureRevision => {
                    StatusCode::CONFLICT
                }
                _ => StatusCode::UNPROCESSABLE_ENTITY,
            };
            return (status, Json(edit)).into_response();
        }
    };
    if let Err(e) = journal.store(&candidate) {
        eprintln!("Cannot store board: {e}");
        return match e.kind() {
            io::ErrorKind::FileTooLarge => error(
                StatusCode::INSUFFICIENT_STORAGE,
                "journalFull",
                "Journal exceeds 8 MiB",
            ),
            _ => error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage",
                "Could not save board",
            ),
        };
    }
    room.lock().unwrap().publish(candidate, &outcome.change);
    Json(outcome).into_response()
}
