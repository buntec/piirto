set positional-arguments

_default:
    @just --list

# Fetch locked dependencies and install Playwright Chromium
setup:
    cargo fetch --locked
    cd web && npm ci --include=dev
    cd web && npx playwright install chromium

# Start the shared demo from a clean checkout
[no-cd]
demo:
    node {{ quote(justfile_directory() / 'web/demo.mjs') }}

# Run the scripted agent (e.g. just agent ada --pause)
agent *args:
    node web/agent.ts "$@"

# Start the Rust board host
[no-cd]
host:
    cargo run --locked -p piirto-host --manifest-path {{ quote(justfile_directory() / 'Cargo.toml') }}

# Start the local Vite playground
dev *args:
    cd web && npm run dev -- "$@"

# Format Rust and web sources in place
fmt:
    cargo fmt --all
    cd web && ./node_modules/.bin/biome format --write .

# Check Rust and TypeScript types
typecheck:
    cargo check --workspace --all-targets --locked
    cd web && ./node_modules/.bin/tsc --noEmit

# Check formatting and lint both projects
lint:
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets --locked -- -D warnings
    cd web && npm run lint

# Build both projects
build: build-rust build-web

# Build the Rust workspace
build-rust:
    cargo build --workspace --locked

# Type-check and bundle the web app
build-web:
    cd web && npm run build

# Run both test suites
test: test-rust test-web

# Run Rust tests with optional Cargo arguments
test-rust *args='--workspace':
    cargo test --locked "$@"

# Run browser tests with optional Playwright arguments
test-web *args:
    cd web && npm test -- "$@"

# Run the CI checks after setup without rewriting sources
verify: lint test-rust build-web test-web
