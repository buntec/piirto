# Board contract v1

One `piirto_core::Board` owns one document. It starts empty at revision 0.
The host serializes calls to `Board::apply(actor, batch)`. Humans and agents
use the same edit rules. The host handles identity, access, input limits,
storage and transport. Presence and selections belong to live sessions.
Cameras, tools and drag previews stay local to the editor.

## Read the board

`Board::snapshot()` gives the current [snapshot](../fixtures/snapshot.json).
Use `Snapshot::get(id)` for a single object. JSON has three fields.

| Field | Meaning |
| --- | --- |
| `version` | Format version, currently `1`. |
| `revision` | Number of accepted batches, a nonnegative JSON safe integer. |
| `objects` | Current objects in creation order. Patching preserves this order. |

Each object has an immutable `type` and a client-chosen string `id`.
Use a fresh ID for every creation, even after deletion. IDs are case-sensitive
and must contain a non-whitespace character. Snapshot decoding checks version,
revision, unique IDs, geometry and references.

| Type | Required editable fields | Rules |
| --- | --- | --- |
| `rectangle` | `position: {x,y}`, `size: {width,height}`, `label: string` | Position is the top left. Width and height are positive and the right and bottom edges must be finite and strictly beyond the top left. Empty labels are allowed. |
| `stroke` | `points: [{x,y}, …]` | At least two distinct points. Translate a stroke by replacing the list of absolute board coordinates. |
| `arrow` | `endpoints: {from,to}` | Two distinct rectangle IDs. Derive the directed line from their current geometry, including during drag previews. |

Use finite numbers in board units. Positive x points right and positive y
points down. Coordinates can be fractional or negative.

## Submit a gesture or an agent edit

Deserialize the request body directly as `Batch`. Supply `Actor { id, kind }`
separately from the host's trusted context. Kind is `human` or `agent`.
Use JSON objects with named fields for batches, operations, patches and
geometry. Only `operations`, `objects` and `points` are lists. Unknown or
duplicate fields, including an actor in the body, fail decoding. Keep the
actor ID stable across reconnects so retries still identify the same writer.

```json
{
  "requestId": "ada-adjust",
  "baseRevision": 1,
  "operations": [
    { "op": "patch", "id": "db", "patch": { "field": "label", "value": "Storage" } },
    { "op": "delete", "id": "underline" }
  ]
}
```

Use the revision read when preparing the edit, even if another snapshot
arrives mid-gesture. Supply a nonblank request ID and at least one operation.
An accepted batch advances the revision exactly once. Each operation sees
earlier operations in that batch. Any failure discards all staged changes,
including ID reservations. A future base revision fails.

- **Create** supplies `{"op":"create","object":…}` with a complete typed
  object. Create rectangles before referencing them in an arrow. Each
  endpoint must still exist and have existed at the base revision or been
  created earlier in the same batch.
- **Patch** replaces one whole field from the table using its exact name
  and value shape. For example, both coordinates form one `position`.
  Multiple fields on one object can be patched in separate operations.
  Conflicts are checked against writes since the base revision, including
  writes that restored an earlier value. A move and a rename can both
  succeed. Two renames based on the same read conflict.
- **Delete** takes an ID. Deleting a rectangle also removes every incoming
  and outgoing arrow. Deleting an arrow leaves its rectangles intact.
  A delete conflicts if the target or any arrow it would remove was
  created or edited since the base revision.

Avoid overlapping writes in a batch. A create or delete covers the whole
object. Each patch writes one field at most once, even if the value is
unchanged. For a multi-selection delete, omit arrows already covered by
a rectangle deletion. Patching or deleting an object already removed in the
same batch returns `invalidPatch`, including for arrows removed by a cascade.

When creating or retargeting an arrow, a rectangle that existed at the
base revision and was subsequently deleted by another batch causes a
`conflict`. The error names the rectangle and its deletion revision.
An endpoint already absent at the base and still missing, or an ID for
another object type, gives `invalidReference` on the arrow.

## Outcomes and recovery

A successful [outcome](../fixtures/accepted.json) includes the change's
revision, host actor, request ID and a separate `replayed` flag.
`Board::last_change()` returns the most recent accepted change, or `None`
for an empty history. Pair each new change with its snapshot for readers.

For a lost acknowledgment, resubmit the **same parsed batch** under the same
actor kind and ID. The board returns the original change with `replayed: true`
even after later edits or a restart. Do not broadcast it as new or roll a
client back to its older revision. A different batch under that key fails
with `requestIdReused`. Rejected requests leave their key available.

Decoding errors come from Serde. Semantic failures return `EditError` with
`code`, `message` and the current `revision`. Operations include a zero-based
`operationIndex` and `objectId`, which may identify an affected arrow or
endpoint. A [conflict](../fixtures/conflict.json) includes `changedAt` and,
for field writes, `field`. Reread the named object and reconsider the edit
before submitting a fresh batch. Other codes include `invalidId`, `idTaken`,
`unknownObject`, `invalidPatch`, `invalidGeometry`, `invalidReference`,
`emptyBatch`, `futureRevision` and `revisionLimit`.

Use `Board::save()` for **private host storage**. It returns a versioned
JSON journal of accepted batches and actors, including deleted content.
`Board::restore(bytes)` validates and replays the journal to rebuild the
board, field revisions, retired IDs and retry records. A public snapshot
alone omits this history. For a small host, apply to a clone, atomically
persist the candidate on success, then install it and notify readers before
acknowledging. Discard the candidate on storage failure. Journal size and
recovery work grow with edit history. This demo has no compaction.

## Replay the fixtures

The [integration tests](../crates/piirto-core/tests/contract.rs) run both
paths. Start each from an empty board, apply [seed.json](../fixtures/seed.json)
as human `ada` and check [snapshot.json](../fixtures/snapshot.json). At
revision 1, prepare [agent.json](../fixtures/agent.json) as agent `planner`.

| Human `bob` acts first | Then submit the prepared agent batch |
| --- | --- |
| [move.json](../fixtures/move.json) | [accepted.json](../fixtures/accepted.json) at revision 3. The API keeps Bob's position, gains the new label and connects to the new cache. |
| [rename.json](../fixtures/rename.json) | [conflict.json](../fixtures/conflict.json) at revision 2. Bob's label stays and no cache or new arrow appears. |
