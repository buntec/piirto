use crate::json::{Named, named, named_list};
use crate::model::*;
use serde::{Deserialize, Serialize, de};
use std::collections::HashMap;

/// Single-writer authority. Persist with save() before acknowledging an edit.
#[derive(Clone, Debug, Default)]
pub struct Board {
    state: State,
    edits: Vec<Edit>,
    requests: HashMap<(Actor, String), usize>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    #[serde(deserialize_with = "named")]
    actor: Actor,
    batch: Batch,
}

impl Edit {
    fn change(&self, revision: u64) -> Change {
        Change {
            revision,
            actor: self.actor.clone(),
            request_id: self.batch.request_id.clone(),
        }
    }
}

impl Board {
    pub fn snapshot(&self) -> &Snapshot {
        &self.state.snapshot
    }

    pub fn last_change(&self) -> Option<Change> {
        self.edits
            .last()
            .map(|edit| edit.change(self.snapshot().revision))
    }

    /// An identical retry returns its original change even after intervening edits.
    pub fn apply(&mut self, actor: Actor, batch: Batch) -> Result<Outcome, EditError> {
        let revision = self.snapshot().revision;
        let invalid = |code, message| EditError::new(code, revision, message);
        if actor.id.trim().is_empty() || batch.request_id.trim().is_empty() {
            return Err(invalid(
                ErrorCode::InvalidId,
                "actor and request IDs cannot be blank",
            ));
        }
        let key = (actor.clone(), batch.request_id.clone());
        if let Some(&index) = self.requests.get(&key) {
            let edit = &self.edits[index];
            if edit.batch != batch {
                return Err(invalid(
                    ErrorCode::RequestIdReused,
                    "use a new request ID because this one already identifies another batch",
                ));
            }
            return Ok(Outcome {
                change: edit.change(index as u64 + 1),
                replayed: true,
            });
        }
        if batch.operations.is_empty() {
            return Err(invalid(
                ErrorCode::EmptyBatch,
                "expected at least one operation",
            ));
        }
        if batch.base_revision > revision {
            return Err(invalid(
                ErrorCode::FutureRevision,
                "base revision is ahead of the board. Read the current snapshot",
            ));
        }
        if revision == MAX_REVISION {
            return Err(invalid(
                ErrorCode::RevisionLimit,
                "board reached the JSON safe integer limit",
            ));
        }

        // Stage only the materialized board. The journal and retry index are append-only.
        let mut next = self.state.clone();
        for (index, operation) in batch.operations.iter().enumerate() {
            next.apply(operation, batch.base_revision)
                .map_err(|mut error| {
                    error.operation_index = Some(index);
                    error
                })?;
        }
        next.snapshot.revision += 1;
        let edit = Edit { actor, batch };
        let change = edit.change(next.snapshot.revision);
        self.state = next;
        self.requests.insert(key, self.edits.len());
        self.edits.push(edit);
        Ok(Outcome {
            change,
            replayed: false,
        })
    }

    /// Host-only JSON journal. Revisions are one-based positions in the edit list.
    pub fn save(&self) -> serde_json::Result<Vec<u8>> {
        #[derive(Serialize)]
        struct Journal<'a> {
            version: u32,
            edits: &'a [Edit],
        }
        serde_json::to_vec(&Journal {
            version: VERSION,
            edits: &self.edits,
        })
    }

    /// Replay through the same validation path to rebuild clocks, retired IDs and receipts.
    pub fn restore(bytes: &[u8]) -> serde_json::Result<Self> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Journal {
            version: u32,
            #[serde(deserialize_with = "named_list")]
            edits: Vec<Edit>,
        }
        let Named(journal): Named<Journal> = serde_json::from_slice(bytes)?;
        if journal.version != VERSION {
            return Err(de::Error::custom(format!(
                "unsupported journal version {}",
                journal.version
            )));
        }
        let mut board = Board::default();
        for Edit { actor, batch } in journal.edits {
            let outcome = board.apply(actor, batch).map_err(de::Error::custom)?;
            if outcome.replayed {
                return Err(de::Error::custom("duplicate request in journal"));
            }
        }
        Ok(board)
    }
}

#[derive(Clone, Debug, Default)]
struct State {
    snapshot: Snapshot,
    // Retain an entry even after deletion so a stale ID can never name a different object.
    versions: HashMap<String, Versions>,
}

#[derive(Clone, Debug)]
struct Versions {
    created: u64,
    is_rectangle: bool,
    fields: HashMap<Field, u64>,
    deleted: Option<u64>,
}

impl State {
    fn apply(&mut self, operation: &Operation, base: u64) -> Result<(), EditError> {
        let revision = self.snapshot.revision;
        let next = revision + 1;
        match operation {
            Operation::Create { object } => {
                if self.versions.contains_key(object.id()) {
                    return Err(EditError::new(
                        ErrorCode::IdTaken,
                        revision,
                        "object ID already used. Choose a fresh ID",
                    )
                    .on(object.id()));
                }
                self.validate(object, base)?;
                self.versions.insert(
                    object.id().into(),
                    Versions {
                        created: next,
                        is_rectangle: matches!(object, Object::Rectangle { .. }),
                        fields: HashMap::new(),
                        deleted: None,
                    },
                );
                self.snapshot.objects.push(object.clone());
            }
            Operation::Patch { id, patch } => {
                let field = patch.field();
                self.check_write(id, Some(field), base)?;
                let index = self
                    .snapshot
                    .objects
                    .iter()
                    .position(|o| o.id() == id)
                    .expect("a live version always has an object");
                self.snapshot.objects[index].patch(patch, revision)?;
                self.validate(&self.snapshot.objects[index], base)?;
                self.versions
                    .get_mut(id)
                    .expect("checked before patching")
                    .fields
                    .insert(field, next);
            }
            Operation::Delete { id } => {
                self.check_write(id, None, base)?;
                for arrow in self.snapshot.objects.iter().filter(|o| o.attached_to(id)) {
                    self.check_write(arrow.id(), None, base)?;
                }
                self.snapshot.objects.retain(|o| {
                    if o.id() == id || o.attached_to(id) {
                        let versions = self
                            .versions
                            .get_mut(o.id())
                            .expect("checked before deleting");
                        versions.deleted = Some(next);
                        false
                    } else {
                        true
                    }
                });
            }
        }
        Ok(())
    }

    fn validate(&self, object: &Object, base: u64) -> Result<(), EditError> {
        let concurrent = |rev| base < rev && rev <= self.snapshot.revision;
        object.validate(&self.snapshot, |id| {
            let Some(v) = self.versions.get(id).filter(|v| v.is_rectangle) else {
                return Ok(());
            };
            // Only a rectangle visible at the base can have disappeared concurrently.
            match v.deleted {
                Some(deleted) if v.created <= base && concurrent(deleted) => {
                    Err(self.conflict(id, None, deleted))
                }
                None if concurrent(v.created) => Err(self.conflict(id, None, v.created)),
                _ => Ok(()),
            }
        })
    }

    fn check_write(&self, id: &str, field: Option<Field>, base: u64) -> Result<(), EditError> {
        let revision = self.snapshot.revision;
        validate_object_id(id, revision)?;
        let missing = || {
            EditError::new(
                ErrorCode::UnknownObject,
                revision,
                "object does not exist. Read the current snapshot",
            )
            .on(id)
        };
        let versions = self.versions.get(id).ok_or_else(missing)?;
        let changed = match (versions.deleted, field) {
            (Some(deleted), _) if deleted <= base => return Err(missing()),
            (Some(deleted), _) => Some(deleted),
            (None, Some(field)) => versions.fields.get(&field).copied(),
            (None, None) => versions.fields.values().copied().max(),
        }
        .unwrap_or(versions.created);
        if changed > revision {
            return Err(EditError::new(
                ErrorCode::InvalidPatch,
                revision,
                "combine overlapping writes in the same batch into one operation",
            )
            .on(id));
        }
        if changed > base {
            return Err(self.conflict(id, field, changed));
        }
        Ok(())
    }

    fn conflict(&self, id: &str, field: Option<Field>, changed: u64) -> EditError {
        let mut error = EditError::new(
            ErrorCode::Conflict,
            self.snapshot.revision,
            &format!(
                "object changed at revision {changed}. Read the current snapshot before retrying"
            ),
        )
        .on(id);
        error.field = field;
        error.changed_at = Some(changed);
        error
    }
}
