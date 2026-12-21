# piirto

An embeddable whiteboard for humans and agents to sketch ideas together.

The first planned integration is a shared canvas for oodi epics.

## Two people and an agent

From a clean checkout on macOS or Linux with stable Rust, Node.js 24 and npm,
run one command from the repository root.

```sh
node web/demo.mjs
```

1. Open [Ada's board](http://127.0.0.1:5173/?id=ada) and choose **Open as bob**.
   As Ada, draw two rectangles labeled API and Database. Choose **Arrow**,
   click API then Database, and click API again to select it. Zoom in as Ada.
2. When Bob sees Ada's name on API, run `node web/agent.ts ada --pause`
   in another terminal. At the prompt, drag API a little to the right as Bob.
   Wait for Ada to see the move, then press Enter in the terminal. Both views
   should show **Public API** connected to Database and Cache in one
   **Agent · planner** revision. Only Ada's view should be zoomed.
3. Run `node web/agent.ts ada --pause --label Gateway`. While paused, have
   Bob double-click Public API and rename it Private API. After Ada sees the
   change, press Enter in the terminal. Expect a label conflict and no extra Cache.
4. Stop the launcher with Ctrl-C, close Bob's tab and restart with the same
   command. Ada should reconnect to the saved diagram without Bob's presence.

The [demo guide](docs/demo.md) covers isolated storage and exact retries.
Everything runs on loopback with self-declared demo identities. No model
account or external service is needed.

### Verify the workflow

From the repository root, run the Chromium regression with the same prerequisites.

```sh
cd web && npm ci && npx playwright install chromium && npm test -- -g "two people and an agent"
```

Playwright starts the UI on port 5289, a Rust host with temporary storage,
two independent browser contexts and the real agent script. The test also
replays the accepted batch before and after restart. It leaves your demo
board untouched. See [editor checks](docs/editor.md#checks) for Linux
browser dependencies and the full suite.

## Board core

[`piirto-core`](crates/piirto-core) is an unpublished Rust library. It validates
edits to one board and returns a structured snapshot and attributed changes.
See the [board contract](docs/board.md) and [JSON fixtures](fixtures) for
the editor and agent examples.

With stable Rust (edition 2024), rustfmt and Clippy installed, run the same
checks as CI from the repository root.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

## Local board host

Run `cargo run --locked -p piirto-host` for one shared board on
`http://127.0.0.1:8787`. This demo trusts local clients and stores history
in `~/.local/state/piirto/demo`. See the [host guide](docs/host.md) for
runnable shell examples, live sessions and recovery.

## Local editor playground

The playground runs independently of the Rust host.
With Node.js 24 and npm, run the following from the repository root.

```sh
cd web && npm ci && npm run dev
```

Open the printed loopback URL (normally http://127.0.0.1:5173).
Choose **Add rectangle** to start drawing or **Try example** to edit the
[core snapshot](fixtures/snapshot.json). Both boards live in memory until
reload. See the [editor guide](docs/editor.md) for controls, embedding and
browser tests.

## Development shortcuts

With [just](https://github.com/casey/just) installed, run `just` at the root
to list recipes. Use `just setup` to fetch locked dependencies and install
Playwright Chromium, then `just verify` to run the CI checks. To focus on
one test, try `just test-rust competing_rename` or
`just test-web -g "a competing rename"`.

`just demo` works without setup. Run `just agent ada --pause` in another
terminal. The same `PIIRTO_PORT`, `PIIRTO_UI_PORT` and `PIIRTO_DATA_DIR`
settings apply as in the [demo guide](docs/demo.md).
