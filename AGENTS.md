# Fovea engineering workflow

Read `docs/DESIGN.md` for product intent. The HTML prototype is a design reference, not a specification for storage or execution. Discuss major changes in interaction, permission boundaries and data ownership before implementing them.

## Toolchain

- Work in the actual Cargo workspace. Keep `Cargo.lock` under version control. Do not copy crates into temporary workspaces to report passing checks.
- Respect the developer's Cargo configuration, target directory, compiler wrapper, job count and linker. Inspect `cargo metadata --format-version 1 --no-deps` and `sccache --show-stats` to diagnose caching. Do not hard-code machine paths, disable caches, run `cargo clean`, or install a toolchain without approval.
- Use the installed Rust toolchain. If the host linker is unavailable, report it and identify the toolchain used for validation. Do not claim coverage for untested targets.
- Use NSH's own check, test and build commands. `nsh run apps/fovea` is the only supported development launch; do not reintroduce wrapper scripts, hidden token environment injection (`FOVEA_LOCAL_*` or similar), or `--auto-reload` as a default. Use pnpm or Bun for JS tooling, uv for Python; prefer Scoop then winget for new tools.
- Root `package.json` scripts are the aggregate entry points: `bun run dev`, `bun run check`, `bun run test`, `bun run build` (no dependencies are installed; pnpm can run the same scripts). `rust-toolchain.toml` pins stable with rustfmt and clippy; report if a host needs a different installed linker toolchain.

## Verification

During iteration scope Rust checks to the changed package with `-p`. Before review, run from the repository root:

```sh
cargo fmt --all -- --check
cargo build --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo nextest run --workspace --locked
cargo test --workspace --locked --doc
bun test tests/daemon.test.ts
```

Nextest does not run doctests. For client or protocol changes, also run from the repository root:

```sh
nsh check apps/fovea
bun test apps/fovea/src/bridge.test.ts
bun test tests/daemon.test.ts
nsh test apps/fovea
nsh build apps/fovea
```

Start the desktop client with `nsh run apps/fovea`. It opens offline and connects through the Connect panel; keep the daemon token out of source, logs, and wrapper scripts. The app has no hidden credential path: no environment token is read, and the token lives only in process memory. Its `nsh.json` grants clipboard plus WebSocket-handshake-only network rules (loopback `ws` for local daemon or SSH forward ports; `GET https /ws` for user-entered remote `wss` hosts). Keep those rules narrow when changing them.

## Test layers and mocks

- Rust unit tests live in `crates/*/src`; integration tests live in `crates/*/tests`.
- `fovea-acp` and `fovead` ACP tests spawn a compiled mock ACP agent (`crates/fovea-acp/tests/fixtures/mock_agent.rs`), not a live external agent. `fovea-connect` tests use a fake `CommandRunner`; `fovea-store` tests use temporary fixtures.
- `tests/daemon.test.ts` starts the real `fovead` binary (build it first) and uses the Bun WebSocket client. `bun test apps/fovea/src/bridge.test.ts` uses an in-process fake WebSocket server.
- `nsh test apps/fovea` renders real NSH views against the in-process `src/testing/fake-transport.ts` (no socket). No automated test drives a real external ACP agent or a physical phone.
- GitHub Actions (`.github/workflows/ci.yml`) runs only Rust fmt, Clippy and tests on Ubuntu; it does not install NSH or Bun. Client and protocol commands above are local checks.

For dependency changes review the lockfile diff and run `cargo audit` against an up-to-date advisory DB. Explicitly report skipped checks, failures, mock-only coverage, and platform limitations. Do not weaken assertions or bypass hooks to make checks pass.

## Commits and pull requests

- Commit, publish, change remotes, or merge only when explicitly authorized. Check `git status -sb`, the intended base, and the staged diff before each commit. Exclude credentials, local configuration, caches, generated binaries, and unrelated edits.
- Work on short-lived `<type>/<topic>` branches. Use English Conventional Commits, e.g. `feat(store): preserve selected context across home migration`. Keep tests with the change they verify. Each commit should build and have one purpose.
- Use GitCafe (`cafe`) as the primary forge. Verify bidirectional GitHub synchronization before relying on a mirror. Do not independently publish duplicate PRs or force divergent histories into sync.
- Inspect the full base-to-head diff and run applicable checks before opening a draft PR. Use a Conventional Commit title suitable for squash merge. Document user-visible behavior, evidence, permission changes, and migration or rollback requirements. Keep related changes together; stack dependent PRs only when necessary.
- Track checks and review threads on the latest head. Address feedback with focused follow-up commits. Do not mark ready, merge, rewrite published history or delete branches without authorization. After an authorized squash merge, verify the resulting commit and mirror state.
