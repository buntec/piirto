# piirto

An embeddable whiteboard for humans and agents to sketch ideas together.

The first planned integration is a shared canvas for oodi epics.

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

## Local editor playground

With Node.js 24 and npm, run the following from the repository root.

```sh
cd web && npm ci && npm run dev
```

Open the printed loopback URL (normally http://127.0.0.1:5173).
Choose **Add rectangle** to start drawing or **Try example** to edit the
[core snapshot](fixtures/snapshot.json). Both boards live in memory until
reload. See the [editor guide](docs/editor.md) for controls, embedding and
browser tests.
