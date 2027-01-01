# Execution ownership and safety boundaries

This ADR records the invariants established after the architecture review of
`6eed658`. It applies to the NSH client, `fovead`, SQLite Home databases and the
scheduler. The review remains useful evidence; current behavior is defined by
code and the tests listed below.

## Workspace identity and deletion

The daemon resolves every workspace target. A conversation's binding carries a
persisted `workspaceGeneration` (Home schema v4), incremented whenever its
project or worktree changes. `ConversationScope` writes compare that generation
inside the immediate SQLite transaction. Ordinary agent/model updates therefore
cannot restore an earlier binding. Rebinding is serialized per Home and
conversation with prompt admission; active runs block rebinding.

Workspace reads with a generation receive `SCOPE_CHANGED` after a move. Writes,
Git mutations and `terminal.start` require a current generation and project.
Draft workspace writes require an explicit project instead of guessing from the
current UI selection. Prompt admission checks the generation under the same
binding guard.

Changing a project or turning isolation off **unbinds** the conversation and
closes its agent sessions. It never removes worktrees or Git branches. A new
isolation request uses a fresh directory and branch when the original name is
occupied, so old work cannot be overwritten. There is no automatic destructive
fallback. Removing old worktrees requires a separate, future explicit operation
that preserves dirty files, untracked files, unmerged commits and live leases.

The client owns separate workspace and terminal runtimes. Their owner generation
invalidates in-flight reads and mutations synchronously before a new request.
File drafts retain their base revision; restoring a draft against a newer disk
revision opens the conflict UI rather than overwriting the file. Dirty editors
block project/isolation/branch switches. Files, index and Git load per visible
pane; filename search loads the paginated index on demand, and content search
requests its results explicitly. The daemon shares a per-canonical-root scan
cache and filesystem change notification, with full-scan fallback where native
notification is unavailable.

## Persistence and recovery

A prompt intent transaction creates the user message and pending Run before any
agent side effect. If admission rejects the prompt, a compensation transaction
removes that intent. Completion atomically writes the assistant message,
terminal Run state and compressed final snapshot, then publishes `done`.
Persistence failure cannot produce a successful completion frame.

Streaming text, tools and plans append `run_chunks` at a bounded cadence;
periodic checkpoints and terminal settlement fold chunks into the readable Run.
Startup folds pending chunks before marking interrupted runs. Home schema v4
migration is transactional and preserves existing scopes and messages; future
schema versions are rejected without modification.

History APIs use item and serialized-byte budgets with cursor pages. Oversized
items return content references and Unicode-safe chunks. The transcript keeps
stable history row computation separate from streaming tail computation.

## Protocol and attention

`apps/fovea/src/protocol.ts` defines client wire types; `contracts/wire.json` is
checked against both TypeScript and Rust definitions. The handshake negotiates
version and capabilities and still accepts an old plain `ready` frame. A slow
subscriber receives structured `SUBSCRIBER_LAGGED`, resumes from its cursor and
does not fail the Run. Expired replay produces `REPLAY_EXPIRED`. Scope changes
produce `SCOPE_CHANGED`; terminal agent failures carry `RUN_FAILED`.

Runs are keyed by Run id, not by the selected conversation. Active runs all
reattach, and cancellation and permission decisions identify their exact Run.
Queued prompts freeze their agent, model, permission, mode, config and workspace
identity; finishing one Run advances its conversation's queue without depending
on which conversation is visible. Drift pauses the queued prompt for explicit
review. Permission items are filtered to the current Home and retain
home/conversation/run/request identity. Capability selections are keyed by
conversation, agent and workspace scope rather than only agent name.

These changes move orchestration out of one object into `runtime/` modules;
`FoveaStore` remains the view-compatible facade. Queued prompts are persisted in
Home schema v5 (`queued_prompts`) and executed by a daemon-owned dispatcher.
Clients enqueue, pause, refreeze and display intent; they never start automatic
follow-ups. A queued prompt continues after client disconnect and is recovered
as paused after a daemon restart to avoid replaying unknown effects. Target
model/permission/workspace drift is rechecked by the daemon under its store
lock before claim.

The desktop starts a persistent local daemon authenticated by an OS-vault
credential (see the local-daemon lifecycle ADR). Its execution and queue
survive window close, explicit application Quit and application crash; a later
application launch reconnects. A deliberate daemon management stop terminates
it; explicit standalone or remote daemons have the same execution ownership.

## Tools, Git and external capability

Workspace commands and PR creation share a bounded process runner: byte budgets
count retained output while draining pipes, deadlines and cancellation stop the
process group, and truncation is explicit. Native Git inspection in the worker
uses that runner instead of an unbounded `Command::output`. Indexing has no
fixed file-count cutoff; an unreadable entry sets `truncated` rather than
silently returning a complete-looking list. Git status/log/branch and history
requests are separate from file reads and index construction.

The daemon owns interactive-program availability. A client can request the
configured profile's interactive CLI, but cannot supply a program path, shell
text or arguments. The host resolves a known ACP adapter to an installed native
CLI and refuses the request otherwise.

The trusted scheduler implements three explicit capabilities: `git.inspect`
(read-only local Git); `command.verify` (operator-configured absolute tool and
bounded arguments run without a shell by the shared process runner); and
`forge.inspect` (fixed read-only GitCafe `pr view` / `check list` or `forgeProvider: github` / an `origin` pointing at GitHub for `gh pr view` / `gh pr checks` queries for PR merge and checks conditions). Each capability follows real observation or
execution, explicit configuration grant, claim, content-addressed versioned
artifact, independent re-observation/re-execution verifier, bounded retry
recovery and Attention projection. A client cannot grant permissions, choose a
Worker executable or submit trusted worker results. Removing a configured
worker grant revokes that capability at startup. Remote mutations, autonomous
PR merges/comments, CI reruns and arbitrary commands are not implemented and
remain denied; configured tools are operator trust, not a sandbox.

## Verification

`crates/fovead/tests/acp.rs` covers dirty/untracked worktree retention, fresh
identity after detach/re-isolate and stale write rejection. `fovead/tests/history.rs`
exercises real daemon pagination against frame limits. `fovea-store/tests/execution.rs`
covers v3 → v4 migration; `run_persistence.rs` covers transactional intents,
completion failures and incremental chunks. `runtime/workspace.test.ts`,
`store.runtime.test.ts`, `runtime/prompt-queue.test.ts`,
`runtime/capabilities.test.ts`, `runtime/runs.test.ts` and row-source tests
cover client ownership. `workspace/exec.rs` and `scan.rs` tests cover process
limits and full indexing. CI separates Rust, headless client/contracts,
real-daemon integration and Windows path/workspace checks.

Tests use fixture transports and local temporary repositories; they do not
claim live provider coverage for every discovered ACP adapter, real CI status,
other operating systems, or the reliability of an unstoppable external process.
