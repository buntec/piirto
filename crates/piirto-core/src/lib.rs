//! In-memory authority for a single board. The host supplies identity and storage.
//!
//! ```
//! use piirto_core::{Actor, ActorKind, Batch, Board};
//!
//! let mut board = Board::default();
//! let ada = Actor { id: "ada".into(), kind: ActorKind::Human };
//! let body = include_str!("../../../fixtures/seed.json");
//! let batch: Batch = serde_json::from_str(body)?;
//! let outcome = board.apply(ada, batch)?;
//! assert_eq!(outcome.change.revision, 1);
//! assert!(board.snapshot().get("api").is_some());
//!
//! let saved = board.save()?;
//! assert_eq!(Board::restore(&saved)?.snapshot(), board.snapshot());
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```

mod board;
mod json;
mod model;

pub use board::*;
pub use model::*;
