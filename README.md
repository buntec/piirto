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

## Local board host

Run `cargo run --locked -p piirto-host` for one shared board on
`http://127.0.0.1:8787`. This demo trusts local clients and stores history
in `~/.local/state/piirto/demo`. See the [host guide](docs/host.md) for
runnable shell examples, live sessions and recovery.
