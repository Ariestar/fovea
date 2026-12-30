# fovea-acp

ACP (Agent Client Protocol) stdio client bridge used by `fovead`.

One call to `run` owns **one agent process** and **one ACP session**. Prompts are
serial; each accepted prompt ends with exactly one `Event::Done` or
`Event::Error` while the event channel is open. Structured ACP updates become
typed events, and permission requests can be routed to the caller in the
default safe mode.

The crate is a library only. It defines no CLI, no binary target, and no
`[workspace]`; the root workspace owns membership and integration.

## API

```rust
pub async fn run(
    executable: std::path::PathBuf,
    args: Vec<String>,
    cwd: std::path::PathBuf,
    commands: tokio::sync::mpsc::Receiver<Command>,
    events: tokio::sync::mpsc::Sender<Event>,
) -> anyhow::Result<()>;

pub enum PermissionMode {
    Ask,        // default: forward permission requests, wait for a decision
    FullAccess, // explicitly auto-select allow_once, else allow_always
}

pub struct PlanEntry {
    pub content: String,
    pub priority: String,
    pub status: String,
}

pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

pub enum Command {
    Prompt { id: String, text: String, permission_mode: PermissionMode },
    Cancel { id: String },
    PermissionDecision { request_id: String, option_id: Option<String> },
}

pub enum Event {
    Delta { id: String, text: String },
    Tool {
        id: String,
        call_id: String,
        title: String,
        kind: Option<String>,
        status: Option<String>,
        details: Option<String>,
    },
    Plan { id: String, entries: Vec<PlanEntry> },
    PermissionRequest {
        id: String,
        request_id: String,
        title: String,
        options: Vec<PermissionOption>,
    },
    Done { id: String },
    Error { id: String, message: String },
}
```

`PermissionMode` also exposes `as_str()` (`"ask"` / `"full_access"`) and
`parse(&str)`.

`executable` is launched directly with `std::process::Command` semantics: no
shell, no argument re-parsing. A bare command name is resolved through `PATH`;
relative paths resolve against `fovead`'s current directory, not `cwd`. Pass an
absolute executable path when that distinction matters. `cwd` must be absolute,
exist, and be valid UTF-8 (ACP carries it as a JSON string).

Commands sent before the handshake finishes are queued. A prompt sent while
another prompt is active is rejected immediately with `Error { message: "busy" }`;
the active prompt is unaffected. A `PermissionDecision` with an unknown request
id is ignored; an option id that was not offered in the request is answered as
`cancelled`.

## ACP behavior

The bridge performs:

1. `initialize` with protocol version `1`, no client filesystem or terminal
   capabilities, and client info for `fovea-acp`.
2. `session/load` for a stored session id when the agent advertises
   `agentCapabilities.loadSession`, falling back to `session/new` with the
   requested `cwd` and no MCP servers; the created/loaded session id is reported
   through the optional `SessionNotice` callback.
3. `session/prompt` for each `Command::Prompt`, with a single text content block.
   When the session advertises `configOptions` select entries, the bridge first
   applies requested non-model values (`Command::Prompt.configs`, by config id)
   and a requested `"model"` option through `session/set_config_option`,
   rejecting unoffered ids or values before any prompt is sent; agents without
   a model selector keep their own default. Before each prompt the bridge emits
   `Event::Config` with the advertised model values, current value and the other
   select config options, so clients can replace configured guesses with what
   the agent actually offers; an empty model list explains why a requested
   model was ignored. ACP `modes` on the session response and
   `current_mode_update` notifications are tracked in the same event, and a
   requested `mode` is applied through `session/set_mode` after verifying it is
   advertised.
4. `session/cancel` for `Command::Cancel` and prompt timeouts.
5. Streams `session/update` notifications for the active prompt:
   - `agent_message_chunk` text content becomes `Event::Delta`;
     `agent_thought_chunk` text becomes `Event::Thought` (streamed reasoning,
     rendered collapsed in the client).
   - `tool_call` and `tool_call_update` become `Event::Tool` snapshots. Fields
     missing from an update keep the previous value for that `toolCallId`;
     `title` falls back to the call id. `details` is derived from `rawInput`
     (string or compact JSON), then tool `content` (text blocks, diffs or
     terminal ids), then `rawOutput`, and is capped at 2048 characters with a
     trailing `…` when truncated.
   - `plan` becomes `Event::Plan` with `content`, `priority`, and `status` for
     each entry.
   - Unknown update kinds, updates for another session, non-text chunks, and
     malformed updates are ignored without crashing.

Prompt terminal mapping:

| ACP prompt result | Bridge event |
| --- | --- |
| `end_turn` | `Done` |
| `cancelled` | `Error("cancelled")` |
| `refusal` | `Error("agent refused the prompt")` |
| `max_tokens` | `Error("agent stopped at its token limit")` |
| `max_turn_requests` | `Error("agent stopped at its turn request limit")` |
| unknown / malformed | `Error(...)` |
| JSON-RPC error | `Error("agent error: ...")` |

If `Command::Cancel` names the active prompt, the bridge sends `session/cancel`
and answers every pending permission request for that prompt as `cancelled`.
It reports the terminal result as `Error("cancelled")` even if the agent
finishes normally instead. Cancelling a non-active id, or cancelling twice,
reports `Error("no active prompt with this id")` or does nothing respectively.
`Done` is never emitted for a cancelled prompt.

## Permissions and isolation

ACP `session/request_permission` handling depends on the prompt's
`PermissionMode`:

- **`Ask` (default, safe):** emit `Event::PermissionRequest` with the title and
  offered options, then wait. The agent receives no answer until the caller
  sends `Command::PermissionDecision` with the matching `request_id`.
  `option_id: None` answers with ACP's `{"outcome":"cancelled"}`. `Cancel` and
  prompt timeouts cancel pending permission requests too. While waiting, the
  bridge still processes commands, so `Cancel`, other `PermissionDecision`s,
  and busy-rejection of extra prompts keep working. Ask mode never
  auto-approves.
- **`FullAccess` (explicit):** do not emit `PermissionRequest`; immediately
  select the first `allow_once` option, or the first `allow_always` option if no
  `allow_once` is offered. If neither exists, answer `cancelled`. Other
  permission kinds are never selected automatically.

Permission requests received during setup or with no active prompt, or after
the prompt was cancelled, are answered `cancelled`. Other agent requests (for
example `fs/read_text_file` or terminal methods) receive JSON-RPC
`-32601 Method not found`, matching the capabilities advertised at initialize.

This is a protocol-level policy, **not a sandbox**, and an agent can still act
through its own process. The bridge does not proxy or implement any permission
or filesystem/terminal service.

## Shutdown, exit, and timeouts

Dropping all `Command` senders is a shutdown signal, not a drain. It closes the
command channel; an active prompt is failed with `Error("shutting down")` and
the agent is terminated even if it is mid-turn. Keep a command sender alive
until the prompt's terminal event if the result matters. `run` then:

- reports `Error("shutting down")` for an active prompt (best effort),
- closes the agent's stdin,
- waits up to 2 seconds for a graceful exit,
- kills the process if needed and waits up to 5 more seconds for it to be
  reaped,
- aborts the reader task and returns.

The handshake watches the command channel too: if all senders disappear, setup
is abandoned immediately and the child is reaped, even if commands were buffered
during setup. Commands sent during a setup that succeeds are buffered and
handled once the session is ready.

Dropping the `run` future kills the child via `kill_on_drop`. A child that exits
or closes stdout unexpectedly fails any active prompt with an `Error` and makes
`run` return `Err`. Pending permission requests and tool snapshots are cleared
when a prompt reaches its terminal event.

Timeouts are configured through environment variables read at the start of each
`run`:

| Variable | Default | `0` means |
| --- | --- | --- |
| `FOVEA_ACP_INIT_TIMEOUT_MS` | `30000` | no handshake timeout |
| `FOVEA_ACP_PROMPT_TIMEOUT_MS` | `300000` | no prompt timeout |

Invalid values make `run` return an error. On prompt timeout the bridge sends
`session/cancel`, answers pending permission requests as `cancelled`, emits
`Error("prompt timed out after N ms")`, and allows the next prompt; a late
agent response for the abandoned prompt is ignored. Because the session is free
immediately, a new prompt can race an agent that has not yet processed the
cancellation or stale `session/update` notifications from the previous turn.

## Diagnostics

The bridge writes nothing to stdout and does not log prompt text. The agent's
stderr is connected to `Stdio::null()`, because agent diagnostics are untrusted
and may echo prompt contents. Failures are surfaced through the returned
`anyhow::Error` or `Event::Error` instead.

## Limitations

- **Not a sandbox.** Ask/FullAccess is an ACP client policy. The agent process
  still runs with the same OS user, inherited environment, and filesystem
  access as `fovead`.
- The event channel applies backpressure. The bridge waits to deliver every
  event, so a full, unread event channel stalls command processing, timeouts,
  and shutdown; callers must keep draining events.
- Closing the command channel aborts work instead of draining it. A prompt sent
  just before the last sender is dropped can be cancelled as soon as the close
  is observed.
- No client filesystem, terminal, MCP, or authentication support. Agents that
  require them must fail or degrade on their own.
- `session/load` is supported only when the agent advertises `loadSession`;
  otherwise a fresh session is opened (session history is not replayed).
- Permission previews carry tool kind, bounded details, unified diffs built
  from ACP `diff` content items, and locations; other content block types are
  still flattened or ignored.
- Prompt text and `agent_message_chunk` text content only. Images, audio,
  embedded resources, and thought chunks are ignored. Tool details are a
  bounded summary, not a lossless transcript of diffs or raw payloads.
- One session per `run`; concurrent prompts are rejected rather than queued.
- ACP `session/update` notifications carry no prompt turn id. After a cancel or
  timeout, a late update from the old turn can race a newly started prompt.
- Agent stdout lines are not size-capped. A malicious or broken agent can consume
  memory with an unbounded line.
- Malformed or non-JSON agent stdout lines are ignored; an agent that never
  produces a response hits the handshake or prompt timeout instead.
- The child process is killed, not its whole process tree. Descendants that the
  agent spawns on its own can outlive it.
- On a `run` future drop, the child is killed, but cleanup cannot be awaited.
- Agent stderr is not available to callers; add a capture hook before relying on
  agent diagnostics.

## Tests

Integration tests compile `tests/fixtures/mock_agent.rs` with `rustc` at test
time, so no extra binary target is required. The mock speaks the ACP subset the
bridge uses, records `pid`, `ready`, `exited`, and `prompts.jsonl` markers in a
temp directory, and covers permission, structured-update, and concurrency
scenarios. `fovead`'s `tests/acp.rs` reuses this fixture through the real daemon
and WebSocket wire protocol.

```sh
cargo test -p fovea-acp
```

or, from outside the workspace:

```sh
cargo test --manifest-path crates/fovea-acp/Cargo.toml
```

Covered behavior includes streaming, serialization/busy rejection, cancellation,
Ask-mode permission allow/deny/cancel decisions, FullAccess auto-allow and
`allow_always` fallback, decisions while pending, tool/plan snapshots, bounded
details, unknown updates, stop-reason mapping, unexpected agent exit and
reaping, command-channel EOF shutdown, non-JSON stdout noise, setup failures,
prompt timeout, and handshake timeout.
