# One shared board on loopback

`piirto-host` runs one [board](board.md) for local demos. Human gestures
and agent edits use the same HTTP endpoint. A WebSocket carries live
snapshots and transient human presence. The host serves no static files.

## Run the example

From the repository root with stable Rust, start a fresh board. Keep this
terminal open. To restart with the same history, reuse `$data`.

```sh
data=$(mktemp -d)
PIIRTO_DATA_DIR="$data" cargo run --locked -p piirto-host
```

The host prints its HTTP origin once ready. In a second terminal, read the
empty board, then draw the [seed diagram](../fixtures/seed.json) as Ada.
The shell examples use curl and jq.

```sh
base=http://127.0.0.1:8787
submit_batch() {
  curl -sS -H 'Content-Type: application/json' --data-binary "@fixtures/$3.json" \
    "$base/api/batches?id=$1&kind=$2" | jq .
}
curl -fsS "$base/api/board" | jq .
submit_batch ada human seed
```

In a third terminal, run this live client with Node.js 22.4+.
It selects the API box and prints incoming messages. Leave it running
while the other terminal edits the board. Stop it with Ctrl-C to see the
session disappear.

```sh
node --input-type=module <<'JS'
const ws = new WebSocket('ws://127.0.0.1:8787/api/live?id=ada')
ws.onmessage = ({data}) => {
  console.log(data)
  if (JSON.parse(data).type === 'hello') {
    ws.send(JSON.stringify({cursor: {x: 90, y: 100}, selection: ['api']}))
  }
}
JS
```

Back in the second terminal, target Ada's session explicitly. The lookup
requires exactly one match. With several tabs, choose a specific session ID.

```sh
curl -fsS "$base/api/sessions" | jq .
session=$(curl -fsS "$base/api/sessions" | jq -er '
  map(select(.actor.id == "ada")) |
  if length == 1 then .[0].sessionId else error("choose one session") end
') && curl -fsS "$base/api/sessions/$session/selection" | jq .
curl -fsS "$base/api/board" | jq .
```

Expect `["api"]` at revision 1. The [agent fixture](../fixtures/agent.json)
is already prepared against that read. Move the API as Bob, then submit
the agent batch twice.

```sh
submit_batch bob human move
submit_batch planner agent agent
submit_batch planner agent agent
curl -fsS "$base/api/board" | jq .
```

The API keeps Bob's position and gains the label “Public API”. The agent
adds one connected cache. Both submissions return revision 3 and the second
has `replayed: true`. Only one revision 3 event appears on Ada's socket.
To try the conflict path, start with another fresh directory and repeat
the seed, then run `submit_batch bob human rename` and
`submit_batch planner agent agent`. Expect the [label conflict](../fixtures/conflict.json)
at revision 2 and no cache.

## HTTP interface

| Method and path | Result |
| --- | --- |
| GET `/api/board` | Raw [snapshot](../fixtures/snapshot.json) with version, revision and objects. |
| POST `/api/batches?id=planner&kind=agent` | Raw Batch in a JSON body, [outcome](../fixtures/accepted.json) on success. Supply `kind=human` for a person. |
| GET `/api/sessions` | Active identities only, e.g. `[{"sessionId":"s1","actor":{"id":"ada","kind":"human"}}]`. |
| GET `/api/sessions/s1/selection` | One selection, e.g. `{"sessionId":"s1","actor":{"id":"ada","kind":"human"},"revision":1,"selection":["api"]}`. A departed or unknown session returns 404 `unknownSession`. |

Session IDs in the examples are shortened. Treat actual IDs as opaque.
To prepare an agent edit, read the targeted selection and board. If their
revisions differ, repeat the reads. Check that the IDs name objects of the
expected type. Selection describes a moment in time and can change without
an edit. Keep the original base revision while preparing the batch.

Send `Content-Type: application/json` and put the actor in the query only.
Actor IDs match `[A-Za-z0-9_.-]{1,64}` and are case-sensitive. Use a unique
request ID per edit under each actor ID and kind. The receipt and live
event may arrive in either order. After losing a response, repeat the
same actor and batch, including the request ID. Even after restart, a
replay returns the original change without publishing it again. Use
snapshots for current state. An older receipt must never rewind a client.

Keep each new object ID within 240 bytes when encoded as a compact JSON
string, including quotes and escapes. This lets a selection of 64 objects
fit in a single presence message. UUIDs fit comfortably.

Errors from the edit endpoint include a JSON `code` and `message`.

| Status | Meaning |
| --- | --- |
| 400 | `invalidActor` or `invalidJson`, including unknown or duplicate batch fields |
| 403 | Host or origin rejected |
| 409 | `conflict`, `futureRevision` or `requestIdReused` |
| 413 | Over 256 KiB per batch, 256 operations or 240 encoded bytes per new object ID |
| 415 | Missing or unsupported JSON content type |
| 422 | Other board validation errors |
| 500 / 507 | Storage failure / next journal would exceed 8 MiB |

409 and 422 preserve [core error fields](board.md#outcomes-and-recovery).
Read the current snapshot and review the affected object and field before
submitting a new edit. Rejected batches produce no partial edits or events.

## Live protocol

Open `ws://127.0.0.1:8787/api/live?id=ada`. Each socket owns a new human
session, even across tabs with the same ID. The host reserves one of 16
slots before upgrading the connection. A full room returns HTTP 503
`tooManySessions`. Missing, invalid or extra query parameters return
HTTP 400 `invalidActor`. Both responses include JSON `code` and `message`
fields. Browser WebSocket clients should back off on handshake failure
and reset the delay on `hello`. This first frame initializes the entire view.

```json
{
  "type": "hello",
  "sessionId": "s1",
  "snapshot": {"version": 1, "revision": 0, "objects": []},
  "change": null,
  "participants": [
    {"sessionId": "s1", "actor": {"id": "ada", "kind": "human"}, "cursor": null, "selection": []}
  ]
}
```

Snapshot capture and subscription share the publication lock. No separate
GET is needed. Each successful new batch sends a `board` frame with a full
`snapshot` and matching `change` in revision order. For example, deleting the
only object at revision 1 could produce this event.

```json
{
  "type": "board",
  "snapshot": {"version": 1, "revision": 2, "objects": []},
  "change": {"revision": 2, "actor": {"id": "ada", "kind": "human"}, "requestId": "remove-box"}
}
```

Send full presence replacements as text, e.g.
`{"cursor":{"x":90,"y":100},"selection":["api"]}`. Use board coordinates.
Send `{"cursor":null,"selection":[]}` to clear both. Throttle pointer updates.
All participants, including the sender, receive a full roster on changes.

```json
{
  "type": "presence",
  "participants": [
    {"sessionId": "s1", "actor": {"id": "ada", "kind": "human"}, "cursor": {"x": 90, "y": 100}, "selection": ["api"]}
  ]
}
```

Presence never advances the revision. Selections retain the first occurrence
of each existing ID in input order. Missing objects are filtered out,
including arrows removed by cascade. Leave camera and tool
state in the editor. Key the roster by session ID, including when deciding
which participant is self.

Invalid presence or more than 64 selected IDs closes the session with
code 1008. Binary messages get 1003. Fix the payload before retrying.
Frames or messages over 16 KiB also end the session. The host pings every
15 seconds and drops unresponsive sockets. A blocked send times out after
5 seconds. If a client falls behind the 32-event buffer, the host attempts
to send close code 1013 to request a fresh subscription. On disconnect,
clear remote presence and reconnect with backoff. Replace the board and
roster from the new hello. Its change identifies the latest edit, or is
null at revision 0.
The new session starts with no cursor or selection.

## Trust and storage

Use only on a trusted local machine. The host binds IPv4 loopback and
requires the exact `127.0.0.1` host and port. HTTP and WebSocket requests
with an Origin must match the host's HTTP origin or the explicitly enabled
playground origin. For example, set `PIIRTO_UI_PORT=5173` to allow
`http://127.0.0.1:5173` and use that exact URL in the browser. Only enable
a port you control. Requests without Origin work for command-line clients.
Any local process can claim any identity, read selections, subscribe to
all presence and edit the board. There is no authentication, encryption,
per-user access control or protection against local resource exhaustion.
Keep this host off public proxies and tunnels.

`PIIRTO_PORT` defaults to 8787. Set it to 0 to pick a free port and read
the origin from stdout. `PIIRTO_DATA_DIR` defaults to
`~/.local/state/piirto/demo`. Use a private directory on a local filesystem
outside the web root. Only one host may use it at a time. Keep
`board.json` private. The journal includes actors, retry data and deleted
content. Cursors, selections and session IDs never enter the journal.

The writer applies to a clone, syncs a temporary file, atomically replaces
the journal and syncs the directory on Unix before publishing and replying.
If directory sync fails after replacement, the process exits without an
acknowledgment. Restart and retry the same batch. Startup replays the
journal to restore conflict checks and receipts. Invalid history stops
startup, as does a symbolic link or other non-regular file at `board.json`.
Journal rewrites and replay grow with edit history. There is no
compaction. Use a fresh directory for a new demo.

Run `cargo test --locked -p piirto-host` to exercise the actual binary on
isolated loopback ports and temporary directories.
