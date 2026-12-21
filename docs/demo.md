# Two people and an agent on one board

## Launch

Use macOS or Linux with stable Rust (edition 2024, Cargo and a native
linker), Node.js 24 with npm, and a current browser such as Chromium.
Run this command from the repository root.

```sh
node web/demo.mjs
```

The [launcher](../web/demo.mjs) installs the locked web packages with
`npm ci`, builds the playground in a temporary directory for this run,
serves it on IPv4 loopback and runs the locked Rust host. A separate
`npm run build` in `web/` leaves the running demo intact.
From another directory, use the full path to
`web/demo.mjs`. A relative `PIIRTO_DATA_DIR` resolves from the directory
where you launched the demo. Allow access to npm and Cargo dependencies on first use.
The demo itself needs no model, credentials or external service.

Open the printed link for [Ada](http://127.0.0.1:5173/?id=ada) and click
**Open as bob**, or open [Bob](http://127.0.0.1:5173/?id=bob) separately.
Arrange the windows side by side. Use exactly `127.0.0.1`. Each tab has a
separate session. The header identifies you and the other participants.
The latest revision shows who wrote it, with a purple badge for an agent.

Use a trusted machine. Anyone with local access can claim an identity,
read selections and edit the board. The [host](host.md#trust-and-storage)
keeps private history including deleted content in
`~/.local/state/piirto/demo`. For an empty board or alternate ports,
choose a fresh directory outside the web root and two free ports.
Run the printed agent command to use the matching port.

```sh
data=$(mktemp -d)
PIIRTO_DATA_DIR="$data" PIIRTO_PORT=8788 PIIRTO_UI_PORT=5174 node web/demo.mjs
```

## Move while the agent plans

1. As Ada, choose **Rectangle**, click near the upper left of the canvas,
   type `API` and press Enter. Add a second rectangle labeled `Database`
   to its right. Choose **Arrow** and click API then Database.
2. Click API again to select it. Bob sees Ada's name and a dashed outline.
   Try zooming or panning in only one window. Each camera stays local.
3. In another terminal at the repository root, run
   `node web/agent.ts ada --pause`. Wait for the prompt. The
   [script](../web/agent.ts) prints the original label and exact JSON batch
   prepared from the selection and board at one revision.
4. As Bob, drag the API a little to the right. After Ada sees the move,
   press Enter in the terminal. Both windows show **Public API** at Bob's
   position, a **Cache** below and to the right of the original API, and
   two attached arrows. The script moves the proposed cache down to
   clear rectangles visible at the time of the read. It keeps this
   position through the pause. The three agent operations advance the
   revision once, attributed to **Agent · planner**.

The script only uses the [public HTTP endpoints](host.md#http-interface).
Run `node web/agent.ts --help` from the repository root for its options.
Participant IDs are case-sensitive. If several sessions use `ada`, hover
over the name in the header and pass its ID with `--session ID`. Select
exactly one rectangle. Omit `--pause` to submit immediately. Ctrl-C while
paused cancels the request.

## Compete for the same label

Leave the renamed API selected as Ada. In the second terminal run
`node web/agent.ts ada --pause --label Gateway`. As Bob, double-click
Public API, type `Private API` and press Enter. Wait for the board to update
before pressing Enter in the terminal.

Expect exit code 2. The script identifies the conflicting object, field
and revision and tries to reread the current label. Bob's label stays.
No extra cache or connector appears. Review the change before running
the suggested command. It keeps the proposed label and pauses again
with a fresh selection, revision and request ID.

For a lost response or to verify idempotency, save just the printed JSON
line to a private file such as `/path/to/batch.json`. Repeat the exact
request as the same agent with curl, using the original host port.

```sh
curl -sS -H 'Content-Type: application/json' --data-binary @/path/to/batch.json \
  'http://127.0.0.1:8787/api/batches?id=planner&kind=agent'
```

A previously accepted request returns the original receipt with
`replayed: true`. It creates no new revision or objects.

## Pending edits and restart

The editor shows confirmed snapshots. A drag previews locally and may
briefly return to the previous position while saving. New edits pause
until the pending batch is visible or rejected. Conflict feedback identifies
the revision and reports a deleted object, a competing label with its
current value, or another affected field. Review the current board, copy
anything needed from **Unapplied edit**, then **Dismiss** and edit again.

Stop the launcher with Ctrl-C. Leave one window open and close the other.
Restart with the same command, ports and data directory. The open tab
reconnects with its own camera and republishes its selection in a new
session. The closed participant's presence is gone. New tabs start with
no selection. The host restores the board and accepted request IDs.

There is no offline editing. Keep a tab open until saving finishes. The
client retries an uncertain batch unchanged on reconnect and also saves
it in tab-scoped session storage for reloads when available. Closing the
tab can discard an unsent edit. Finish pending work before changing the
board directory on the same ports.

## Automated checks

Follow the [editor checks](editor.md#checks) or run
`npm test -- shared.spec.ts` from `web/` after installing the dependencies
and Playwright Chromium. Each shared test launches a real Rust host with
a temporary directory. The agent tests run the same Node script as above.
