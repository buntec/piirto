use crate::json::{named, named_list};
use serde::{Deserialize, Deserializer, Serialize, de};
use std::collections::HashSet;
use std::fmt;

pub const VERSION: u32 = 1;
pub(crate) const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Endpoints {
    pub from: String,
    pub to: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Object {
    Rectangle {
        id: String,
        #[serde(deserialize_with = "named")]
        position: Point,
        #[serde(deserialize_with = "named")]
        size: Size,
        label: String,
    },
    Stroke {
        id: String,
        #[serde(deserialize_with = "named_list")]
        points: Vec<Point>,
    },
    Arrow {
        id: String,
        #[serde(deserialize_with = "named")]
        endpoints: Endpoints,
    },
}

pub(crate) fn validate_object_id(id: &str, revision: u64) -> Result<(), EditError> {
    if id.trim().is_empty() {
        return Err(
            EditError::new(ErrorCode::InvalidId, revision, "object ID cannot be blank").on(id),
        );
    }
    Ok(())
}

impl Object {
    pub fn id(&self) -> &str {
        match self {
            Self::Rectangle { id, .. } | Self::Stroke { id, .. } | Self::Arrow { id, .. } => id,
        }
    }

    pub(crate) fn attached_to(&self, id: &str) -> bool {
        matches!(self, Self::Arrow { endpoints, .. } if endpoints.from == id || endpoints.to == id)
    }

    pub(crate) fn patch(&mut self, patch: &Patch, revision: u64) -> Result<(), EditError> {
        match (self, patch) {
            (Self::Rectangle { position, .. }, Patch::Position(p)) => position.clone_from(p),
            (Self::Rectangle { size, .. }, Patch::Size(s)) => size.clone_from(s),
            (Self::Rectangle { label, .. }, Patch::Label(s)) => label.clone_from(s),
            (Self::Stroke { points, .. }, Patch::Points(p)) => points.clone_from(p),
            (Self::Arrow { endpoints, .. }, Patch::Endpoints(e)) => endpoints.clone_from(e),
            (object, _) => {
                let mut error = EditError::new(
                    ErrorCode::InvalidPatch,
                    revision,
                    "field does not exist on this object type",
                )
                .on(object.id());
                error.field = Some(patch.field());
                return Err(error);
            }
        }
        Ok(())
    }

    pub(crate) fn validate(
        &self,
        snapshot: &Snapshot,
        check_endpoint_history: impl Fn(&str) -> Result<(), EditError>,
    ) -> Result<(), EditError> {
        validate_object_id(self.id(), snapshot.revision)?;
        let error = |code, message| EditError::new(code, snapshot.revision, message).on(self.id());
        match self {
            Self::Rectangle { position, size, .. } => {
                let right = position.x + size.width;
                let bottom = position.y + size.height;
                if !position.is_finite()
                    || !right.is_finite()
                    || !bottom.is_finite()
                    || right <= position.x
                    || bottom <= position.y
                {
                    return Err(error(
                        ErrorCode::InvalidGeometry,
                        "rectangle must have finite edges and positive width and height",
                    ));
                }
            }
            Self::Stroke { points, .. } => {
                if points.len() < 2
                    || !points.iter().all(Point::is_finite)
                    || points.iter().all(|p| p == &points[0])
                {
                    return Err(error(
                        ErrorCode::InvalidGeometry,
                        "stroke must contain at least two distinct points and only finite coordinates",
                    ));
                }
            }
            Self::Arrow { endpoints, .. } => {
                if endpoints.from == endpoints.to {
                    return Err(error(
                        ErrorCode::InvalidReference,
                        "arrow requires two distinct rectangles",
                    ));
                }
                for id in [&endpoints.from, &endpoints.to] {
                    check_endpoint_history(id)?;
                    if !matches!(snapshot.get(id), Some(Self::Rectangle { .. })) {
                        return Err(error(
                            ErrorCode::InvalidReference,
                            &format!("arrow endpoint {id:?} must name an existing rectangle"),
                        ));
                    }
                }
            }
        }
        Ok(())
    }
}

impl Point {
    fn is_finite(&self) -> bool {
        self.x.is_finite() && self.y.is_finite()
    }
}

/// Public read model, in creation order. Use Board::save for durable storage.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Snapshot {
    pub version: u32,
    pub revision: u64,
    pub objects: Vec<Object>,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            version: VERSION,
            revision: 0,
            objects: Vec::new(),
        }
    }
}

impl Snapshot {
    pub fn get(&self, id: &str) -> Option<&Object> {
        self.objects.iter().find(|object| object.id() == id)
    }
}

impl<'de> Deserialize<'de> for Snapshot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            version: u32,
            revision: u64,
            #[serde(deserialize_with = "named_list")]
            objects: Vec<Object>,
        }
        let Wire {
            version,
            revision,
            objects,
        } = named(deserializer)?;
        if version != VERSION {
            return Err(de::Error::custom(format!(
                "unsupported snapshot version {version}"
            )));
        }
        if revision > MAX_REVISION || (revision == 0 && !objects.is_empty()) {
            return Err(de::Error::custom("invalid snapshot revision"));
        }
        let snapshot = Self {
            version,
            revision,
            objects,
        };
        let mut ids = HashSet::new();
        for object in &snapshot.objects {
            if !ids.insert(object.id()) {
                return Err(de::Error::custom(format!(
                    "duplicate object ID {:?}",
                    object.id()
                )));
            }
            object
                .validate(&snapshot, |_| Ok(()))
                .map_err(de::Error::custom)?;
        }
        Ok(snapshot)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ActorKind {
    Human,
    Agent,
}

/// Trusted host input. Never deserialize this from the edit request.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Actor {
    pub id: String,
    pub kind: ActorKind,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub request_id: String,
    pub base_revision: u64,
    pub operations: Vec<Operation>,
}

impl<'de> Deserialize<'de> for Batch {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            request_id: String,
            base_revision: u64,
            #[serde(deserialize_with = "named_list")]
            operations: Vec<Operation>,
        }
        let Wire {
            request_id,
            base_revision,
            operations,
        } = named(deserializer)?;
        Ok(Self {
            request_id,
            base_revision,
            operations,
        })
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Create {
        #[serde(deserialize_with = "named")]
        object: Object,
    },
    Patch {
        id: String,
        patch: Patch,
    },
    Delete {
        id: String,
    },
}

/// Each variant replaces one entire field. Omitted fields are never written.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "field", content = "value", rename_all = "camelCase")]
pub enum Patch {
    Position(Point),
    Size(Size),
    Label(String),
    Points(Vec<Point>),
    Endpoints(Endpoints),
}

impl<'de> Deserialize<'de> for Patch {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "field", rename_all = "camelCase", deny_unknown_fields)]
        enum Wire {
            Position {
                #[serde(deserialize_with = "named")]
                value: Point,
            },
            Size {
                #[serde(deserialize_with = "named")]
                value: Size,
            },
            Label {
                value: String,
            },
            Points {
                #[serde(deserialize_with = "named_list")]
                value: Vec<Point>,
            },
            Endpoints {
                #[serde(deserialize_with = "named")]
                value: Endpoints,
            },
        }
        Ok(match named(deserializer)? {
            Wire::Position { value } => Self::Position(value),
            Wire::Size { value } => Self::Size(value),
            Wire::Label { value } => Self::Label(value),
            Wire::Points { value } => Self::Points(value),
            Wire::Endpoints { value } => Self::Endpoints(value),
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Field {
    Position,
    Size,
    Label,
    Points,
    Endpoints,
}

impl Patch {
    pub(crate) fn field(&self) -> Field {
        match self {
            Self::Position(_) => Field::Position,
            Self::Size(_) => Field::Size,
            Self::Label(_) => Field::Label,
            Self::Points(_) => Field::Points,
            Self::Endpoints(_) => Field::Endpoints,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub revision: u64,
    pub actor: Actor,
    pub request_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Outcome {
    pub change: Change,
    pub replayed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    InvalidId,
    EmptyBatch,
    FutureRevision,
    RevisionLimit,
    RequestIdReused,
    IdTaken,
    UnknownObject,
    InvalidPatch,
    InvalidGeometry,
    InvalidReference,
    Conflict,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditError {
    pub code: ErrorCode,
    pub message: String,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub object_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<Field>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<u64>,
}

impl EditError {
    pub(crate) fn new(code: ErrorCode, revision: u64, message: &str) -> Self {
        Self {
            code,
            message: message.into(),
            revision,
            operation_index: None,
            object_id: None,
            field: None,
            changed_at: None,
        }
    }

    pub(crate) fn on(mut self, id: &str) -> Self {
        self.object_id = Some(id.into());
        self
    }
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(i) = self.operation_index {
            write!(f, "operation {i} ")?;
        }
        if let Some(id) = &self.object_id {
            write!(f, "object {id:?} ")?;
        }
        f.write_str(&self.message)
    }
}

impl std::error::Error for EditError {}
