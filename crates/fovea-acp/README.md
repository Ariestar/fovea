# fovea-acp

ACP (Agent Client Protocol) stdio client bridge used by `fovead`.

One call to `run` owns **one agent process** and **one ACP session**. Prompts are
serial, streamed text chunks are translated to `Event::Delta`, and each prompt
ends with exactly one `Event::Done` or `Event::Error` while the event channel is
open.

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

pub enum Command {
    Prompt { id: String, text: String },
    Cancel { id: String },
}

pub enum Event {
    Delta { id: String, text: String },
    Done { id: String },
    Error { id: String, message: String },
}
```

`executable` is launched directly with `std::process::Command` semantics: no
shell, no argument re-parsing. A bare command name is resolved through `PATH`;
relative paths resolve against `fovead`'s current directory, not `cwd`. Pass an
absolute executable path when that distinction matters. `cwd` must be absolute,
exist, and be valid UTF-8 (ACP carries it as a JSON string).

Commands sent before the handshake finishes are queued. A prompt sent while
another prompt is active is rejected immediately with `Error { message: "busy" }`;
the active prompt is unaffected.

## ACP behavior

The bridge performs:

1. `initialize` with protocol version `1`, no client filesystem or terminal
   capabilities, and client info for `fovea-acp`.
2. `session/new` with the requested `cwd` and no MCP servers.
3. `session/prompt` for each `Command::Prompt`, with a single text content block.
4. `session/cancel` for `Command::Cancel` (and for prompt timeouts).
5. Streams `session/update` notifications whose update is `agent_message_chunk`
   with text content.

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
and reports the terminal result as `Error("cancelled")` even if the agent
finishes normally instead. Cancelling a non-active id, or cancelling twice,
reports `Error("no active prompt with this id")` or does nothing respectively.
`Done` is never emitted for a cancelled prompt.

Agent `session/request_permission` requests are answered with the first
`reject_once` option, otherwise the first `reject_always` option, otherwise
`{"outcome":"cancelled"}`. They are never auto-approved. Other agent requests
(for example `fs/read_text_file` or terminal methods) receive JSON-RPC
`-32601 Method not found`, matching the capabilities advertised at initialize.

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
`run` return `Err`.

Timeouts are configured through environment variables read at the start of each
`run`:

| Variable | Default | `0` means |
| --- | --- | --- |
| `FOVEA_ACP_INIT_TIMEOUT_MS` | `30000` | no handshake timeout |
| `FOVEA_ACP_PROMPT_TIMEOUT_MS` | `300000` | no prompt timeout |

Invalid values make `run` return an error. On prompt timeout the bridge sends
`session/cancel`, emits `Error("prompt timed out after N ms")`, and allows the
next prompt; a late agent response for the abandoned prompt is ignored. Because
the session is free immediately, a new prompt can race an agent that has not yet
processed the cancellation.

## Diagnostics

The bridge writes nothing to stdout and does not log prompt text. The agent's
stderr is connected to `Stdio::null()`, because agent diagnostics are untrusted
and may echo prompt contents. Failures are surfaced through the returned
`anyhow::Error` or `Event::Error` instead.

## Limitations

- **Not a sandbox.** Permission denial is an ACP client policy. The agent process
  still runs with the same OS user, inherited environment, and filesystem access
  as `fovead`. Do not describe this bridge as isolation.
- The event channel applies backpressure. The bridge waits to deliver every
  event, so a full, unread event channel stalls command processing, timeouts,
  and shutdown; callers must keep draining events.
- Closing the command channel aborts work instead of draining it. A prompt sent
  just before the last sender is dropped can be cancelled as soon as the close
  is observed.
- No client filesystem, terminal, MCP, authentication, or session-load support.
  Agents that require them must fail or degrade on their own.
- Text prompts and text `agent_message_chunk` content only. Images, audio,
  embedded resources, thoughts, tool-call updates, plans, and available-command
  updates are ignored.
- One session per `run`; concurrent prompts are rejected rather than queued.
- Agent stdout lines are not size-capped. A malicious or broken agent can consume
  memory with an unbounded line.
- Malformed or non-JSON agent stdout lines are ignored; an agent that never
  produces a response hits the handshake or prompt timeout instead.
- The child process is killed, not its whole process tree. Descendants that the
  agent spawns on its own can outlive it.
- On a `run` future drop, the child is killed, but cleanup cannot be awaited.
- Agent stderr is not available to callers; add a capture hook before relying on
  agent diagnostics.
- Permission requests are handled internally. There is currently no public
  permission event/reply pair; that would be an API extension.

## Tests

Integration tests compile `tests/fixtures/mock_agent.rs` with `rustc` at test
time, so no extra binary target is required. The mock speaks the ACP subset the
bridge uses and records `pid`, `ready`, and `exited` markers in a temp directory.

```sh
cargo test -p fovea-acp
```

or, from outside the workspace:

```sh
cargo test --manifest-path crates/fovea-acp/Cargo.toml
```

Covered behavior includes streaming, serialization/busy rejection, cancellation,
permission denial (with and without a reject option), unsupported client
methods, stop-reason mapping, unexpected agent exit and reaping, command-channel
EOF shutdown, non-JSON stdout noise, setup failures, prompt timeout, and
handshake timeout.
