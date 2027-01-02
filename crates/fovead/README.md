# fovead

The local Fovea daemon. Startup lives in `src/main.rs`, configuration
validation in `src/config.rs`, request dispatch in `src/dispatch.rs`, and the
bounded conditional-instruction worker in `src/worker.rs`.

## Configuration

`fovead` reads a JSON config (all fields reject unknown keys):

```json
{
  "dataDir": "/absolute/path/.fovea",
  "port": 47831,
  "token": "<32-256 printable ASCII characters>",
  "agents": {},
  "workers": {
    "repo-inspector": {
      "workspaceId": "home_1",
      "repository": "/absolute/path/to/local/git/repo",
      "capability": "git.inspect",
      "pollIntervalMs": 500
    }
  },
  "grants": {
    "home_1": ["git.inspect"]
  }
}
```

- `dataDir` must be absolute.
- `agents` seeds ACP agent profiles once on first start (see the root README).
- `workers` defines bounded background workers: `git.inspect` (read-only local
  Git), `command.verify` (explicit trusted verification executable and bounded
  arguments configured only by the operator), or `forge.inspect` (read-only
  GitCafe or GitHub PR/check observation using `forgeRepository: "owner/name"`; optional `forgeProvider: "gitcafe" | "github"`; when omitted, detects GitHub from the `origin` remote and otherwise uses GitCafe, matching workspace PR status).
  `repository` must be an existing absolute directory. `command.verify` requires
  an absolute existing `program`, accepts at most 64 args / 4096 arg bytes, and
  `timeoutMs` in 1000–300000. `forge.inspect` accepts only
  `forgeRepository` and optional `forgeProvider`. `pollIntervalMs`, when set, must be between 10 and 60000.
  Only one worker per `(workspaceId, capability)` is allowed.
- `grants` is the explicit capability authorization for a workspace. Only
  capabilities implemented by a built-in bounded tool are accepted, duplicates
  are rejected, and each entry is installed once at startup through
  `Scheduler::grant_permission` (the trusted host API). There is no RPC method
  to grant a capability.

### Instruction contract for `git.inspect`

A client creates an instruction through the ordinary `instructions.create` RPC:

```json
{
  "title": "Inspect local branch state",
  "requiredCapability": "git.inspect",
  "maxAttempts": 2,
  "dependencies": [
    { "kind": "condition", "key": "git:branch:feature" },
    { "kind": "condition", "key": "git:commit:0123456789abcdef" }
  ],
  "acceptanceCriteria": [
    { "id": "head", "description": "HEAD matches the inspected commit" },
    { "id": "branch", "description": "checked-out branch matches" },
    { "id": "conditions", "description": "Git conditions are still satisfied" },
    { "id": "digest", "description": "stored artifact matches its digest" }
  ]
}
```

The worker only claims instructions whose `requiredCapability` equals its
configured capability. Instructions without that capability are never claimed,
and an instruction whose capability is not in `grants` stays in
`needsHuman` (`permissionRequired`).

Supported condition keys (other keys are left untouched; malformed keys are
ignored):

- `git:branch:<branch>` — satisfied when `refs/heads/<branch>` exists locally,
  failed with a detail message otherwise.
- `git:commit:<hex>` — satisfied when `<hex>^{commit}` resolves locally, failed
  otherwise. `<hex>` is 4–64 ASCII hex characters.

The worker reports observations with `instructions.resolveCondition`, so
condition failures surface in `attention.list` as `needsHuman` /
`dependencyFailed` and recover when the repository changes.

### Pipeline

Each cycle:

1. Observe real local Git conditions referenced by active instructions and
   report only changed observations.
2. Claim one `ready` instruction that requires the worker's capability.
3. Execute the fixed read-only inspection tool: `git rev-parse` /
   `git symbolic-ref` against the configured repository, producing a
   deterministic JSON report (`schemaVersion`, `head`, `branch`, `conditions`).
4. Store the report content-addressed at
   `<dataDir>/worker-artifacts/sha256/<sha256hex>.json` and report an immutable
   artifact version `git-inspect-<instructionId>` (retries append versions).
5. Independently verify the artifact: re-read stored content, recompute its
   SHA-256, re-observe `HEAD`, the current branch, and every Git condition
   dependency, then record the verdict with `Scheduler::record_acceptance`
   (`verifiedBy = "fovead-git-verifier"`). Unknown criteria and non-Git
   conditions fail closed (`passed: false`).
6. Complete the instruction only through `instructions.complete`, which the
   scheduler re-checks against dependencies, capability, and the latest
   accepted artifact version. Any failure after a claim is recorded with
   `instructions.failAttempt`; retry budget and restart recovery
   (`Scheduler::open` marks interrupted attempts) stay scheduler-owned.

Attention is derived live from scheduler facts; the worker keeps no second task
store. Completed/failed work appears in `attention.list.settled`, and missing
permissions or failed conditions appear in `attention.list.needsHuman`.

## Security boundaries

- **Explicit bounded execution**: no client instruction field supplies a
  command, executable, argument, path, or script. `git.inspect` runs only fixed
  local Git builtins. `command.verify` executes only the absolute program and
  bounded argv explicitly configured by the daemon operator, without a shell,
  under the shared byte/timeout process runner. It is a trusted operator tool,
  not an arbitrary client command or a sandbox. `forge.inspect` runs only the
  installed `cafe` CLI in read-only `pr view` / `check list` mode with fixed
  formatting flags; it never merges, edits, comments, reruns CI, or dispatches
  workflows. Git runs with `GIT_TERMINAL_PROMPT=0`,
  `GIT_OPTIONAL_LOCKS=0`, and `GIT_NO_REPLACE_OBJECTS=1`. No network or Git
  write operation is performed.
- **No implicit authorization**: the worker never calls
  `grant_permission`; only the explicit `grants` config entries are applied at
  startup. Unauthorized instructions remain in `needsHuman`.
- **No fabricated acceptance**: acceptance records are only created by the
  trusted in-process API from independent re-observation of persisted content
  and repository facts. Executor reports are not trusted; unknown criteria fail
  closed. The client RPC surface still whitelists only
  `instructions.create/update/get/list/cancel` and `attention.list` — claim,
  artifact reporting, failure, condition resolution, completion, grants, and
  acceptance are not client RPCs.
- **Bounded inputs**: branch names in condition keys are restricted to safe
  ASCII ref components (no leading `-`, no `..`, no `.lock`, etc.); commit
  queries are hex only; content references are validated to stay inside
  `<dataDir>/worker-artifacts/sha256/` with a 64-hex filename.

## Tests

```sh
cargo test -p fovea-scheduler -p fovead
```

Worker unit tests use temporary local Git repositories and configured local
commands (no remotes) and cover explicit grants, real condition observation,
versioned artifacts, independent verification failure (forged reports,
tampered content, unknown criteria), bounded command verification, retries,
restart recovery, and attention flow. GitCafe PR/check parsers have fixture
tests; live forge observation requires an authenticated operator-installed
`cafe` CLI and was not exercised against a remote during development.

Condition keys for forge workers are `forge:pr:<number>:merged` and
`forge:checks:<number>`. Command verification accepts criteria `exitCode`,
`output`, `conditions`, and `digest`; forge accepts `pr`, `checks`,
`conditions`, and `digest`. Missing, pending, failed, or unrecognized remote
states fail closed and surface through Attention.

### Single-workspace protocol

Protocol v2 pairs this daemon with a v2 client. `session.workspace` returns a single `{id}`; scoped calls use `workspaceId`. Backups use `backup.export` and `backup.import`. There is no create/switch-workspace RPC. Legacy persisted identifiers and SQLite columns remain stable for existing data. The store merges the catalog sources in one transaction and records each source so catalog publication can be retried. Scheduler migration is a separate transaction; grants from other workspaces are not inherited. Review paused imported prompts before resuming them.

A new unbound conversation runs in a dedicated scratch directory. A real repository is selected explicitly. Read-only references require approval mode; path checks apply to mediated tool requests, not arbitrary subprocess writes. `runDiff.get` reads only the immutable tracked-file patch captured at settlement. Patches are local evidence, not included in offline bundles, and may include other concurrent edits to that checkout.
