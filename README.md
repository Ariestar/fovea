# Fovea

**Keep everything running. Keep one thing in focus.**

Fovea is a native, cross-platform workspace for coding agents. Start with a thought, not a repository. Fork a conversation with just the messages worth keeping, send work to an agent, and come back to the decisions that need you.

The name comes from the fovea, the small part of the retina where detail is sharpest. The rest of the scene stays in view.

## How it works

- **Start anywhere.** Write without choosing a working directory. Keep a thought locally or start a conversation without a project.
- **Branch deliberately.** Pick context from a conversation without copying an entire transcript. A branch does not grant execution permissions.
- **Leave the window.** The Rust daemon owns agent processes. In the default local mode, closing the window hides Fovea to the system tray and keeps the app-owned daemon running; an explicit Quit from the tray or the platform quit key stops the daemon and exits. Recent events can be replayed while the daemon is running.
- **Bring your own machines.** Connect to a running daemon through an SSH tunnel or Tailscale Serve.

**Development status:** Early implementation, not a packaged release. The desktop and phone layouts share an NSH client. The Rust daemon hosts ACP agents with text streaming, tool and plan updates, permission requests, explicit permission policy, selected-context injection, and resumable event streams while it is running. Live run events are not yet fully persisted across daemon restarts. End-to-end unattended scheduling, real Git/PR evidence, and physical-device testing are still in progress.

## Run from source

Use stable Rust, [NSH](https://nsh.dev/) and [Bun](https://bun.sh/). From the repository root:

```sh
cargo build --workspace --locked
```

Root `package.json` exposes the same tasks without dependencies: `bun run dev`, `bun run check`, `bun run test` and `bun run build`.

Create a private `fovead.json` outside version control. Use an absolute data directory and a unique random token of at least 32 characters. For example, this generates a local config without printing the token or overwriting an existing file:

```sh
bun -e 'const fs = require("node:fs"); const path = require("node:path"); fs.writeFileSync("fovead.json", JSON.stringify({dataDir:path.join(require("node:os").homedir(),".fovea"),token:crypto.randomUUID(),agents:{}}), {flag:"wx",mode:0o600})'
cargo run --locked -p fovead -- fovead.json
```

In another terminal, run `nsh run apps/fovea` (or `bun run dev`, which runs the same command). This is the only supported way to start the client: it opens offline, and the client never reads `FOVEA_LOCAL_*` or any other injected token from the environment. Connect to `ws://127.0.0.1:47831/ws` through the in-app Connect panel using the token from your local config. The token grants access to the daemon's Homes; keep it private. This starts with no agents configured.

You can configure execution directly in the app: open 设置 →「工作区与 Agent」to add project folders and trusted [ACP agents](crates/fovea-acp/README.md) (executable, arguments, model) for the current workspace. Access modes, effort, and permission requests come from the agent itself. The optional `agents` map in `fovead.json` only seeds profiles into the workspace once on first start (each entry needs `name`, `workspaceId`, an absolute `executable`, optional `args`, an absolute `cwd`, and optional `model`); after seeding, profiles and projects are managed in the app without restarting the daemon. The working directory is **not a sandbox**. Agents run with the daemon user's operating-system privileges.

## Checks

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs Rust formatting, Clippy and tests on Ubuntu. It does not install NSH or Bun. Client checks (`nsh check`, `nsh test`, `nsh build`, Bun protocol tests) run locally as described in [AGENTS.md](AGENTS.md). Rust and client tests currently use a mock ACP agent and in-process fake transports; they do not cover a live external agent or physical mobile devices.

## Explore

- [Product design notes (中文)](docs/DESIGN.md) · [Attention horizon (中文)](docs/ATTENTION-HORIZON.md) · [Attention horizon prototype](docs/prototypes/attention-horizon.html) · [Interaction prototype](docs/prototypes/attention-first-ade.html)
- [Native client](apps/fovea/README.md) · [SSH and Tailscale](crates/fovea-connect/README.md)
- [Workspace storage and offline migration](crates/fovea-store/README.md) · [Execution ownership and safety](docs/ADR-execution-ownership.md) · [Conditional instructions](crates/fovea-scheduler/src/lib.rs) · [Daemon workers](crates/fovead/README.md)
- [Development and verification](AGENTS.md)
