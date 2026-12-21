# piirto

An embeddable whiteboard for humans and agents to sketch ideas together.

The first planned integration is a shared canvas for oodi epics.

## Two people and an agent

From a clean checkout on macOS or Linux with stable Rust, Node.js 24 and npm,
run one command from the repository root.

```sh
node web/demo.mjs
```

Open [Ada's board](http://127.0.0.1:5173/?id=ada) and choose **Open as bob**.
Draw and select an API rectangle as Ada. In another terminal run
`node web/agent.ts ada --pause`. As Bob, move the API before pressing Enter
in the terminal. Both tabs should show Public API and a connected Cache.

The [demo guide](docs/demo.md) walks through a competing rename, retries,
and restart. Everything runs on loopback with self-declared demo identities.
No model account or external service is needed.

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
