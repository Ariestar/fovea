# fovea-connect

`fovea-connect` is the long-lived connection manager for reaching an **existing**
`fovead` from another device. It does not deploy anything, start a tunnel server,
proxy traffic itself, or handle `fovead`'s application-level token.

`fovead` is expected to listen on `127.0.0.1:47831` and serve WebSocket at `/ws`.

## Usage

```text
fovea-connect ssh <destination> [--local-port <port>]
fovea-connect ssh-check <destination>
fovea-connect tailscale status [--https-port <port>]
fovea-connect tailscale enable [--https-port <port>]
fovea-connect help [command]
fovea-connect --version
```

### SSH local forward

```sh
fovea-connect ssh alice@devbox
# Forwarding 127.0.0.1:47831 -> 127.0.0.1:47831 over SSH to alice@devbox.
# Client URL: ws://127.0.0.1:47831/ws

fovea-connect ssh alice@devbox --local-port 47832
# Client URL: ws://127.0.0.1:47832/ws
```

Runs the system `ssh` in the foreground with:

```text
ssh -N -T -o ExitOnForwardFailure=yes \
    -L 127.0.0.1:<local-port>:127.0.0.1:47831 -- <destination>
```

The local listener is loopback-only. The client talks to `ws://127.0.0.1:<port>/ws`
and still authenticates with `fovead`'s own token. Press Ctrl+C to stop.

### SSH endpoint check

```sh
fovea-connect ssh-check alice@devbox
```

Non-interactively authenticates over SSH and asks the remote `sshd` to open a
TCP channel to `127.0.0.1:47831` (`ssh -W`), then closes it. This verifies SSH
access and that the existing remote `fovead` port accepts connections without
sending a remote shell command or starting anything.

### Tailscale Serve

```sh
fovea-connect tailscale status
fovea-connect tailscale enable
fovea-connect tailscale enable --https-port 8443
```

- `status` is read-only. It reports whether the chosen HTTPS port already maps
  `/` to `http://127.0.0.1:47831` and prints the client URL
  `wss://<machine>.<tailnet>.ts.net/ws` (with `:<port>` when not 443).
- `enable` first reads `tailscale serve status --json`. Only when the chosen port
  has **no** mapping at all does it run:

  ```text
  tailscale serve --bg --yes --https=<port> http://127.0.0.1:47831
  ```

  Any existing mapping on that port is reported and left untouched. If the exact
  fovea mapping is already present it prints the URL without changing anything.
  Mappings on other ports are not touched. Tailscale Serve is tailnet-only;
  Funnel is never used. If `AllowFunnel` enables public exposure on the chosen
  port, both `status` and `enable` refuse to use that port.

## Safety properties

- **Argv only:** `ssh` and `tailscale` are spawned directly with argument arrays;
  no shell is involved.
- **No option injection:** SSH destinations are restricted to `[user@]host` with
  a narrow ASCII set and must not start with `-` (including the host part after
  `@`). A `--` separator also precedes every destination in generated argv.
- **Host key verification respected:** no generated command sets
  `StrictHostKeyChecking`, `UserKnownHostsFile`, or any other host key option.
  SSH config and `known_hosts` stay authoritative. `ssh` runs interactively so
  first-time host-key confirmation and passphrases/2FA still work; `ssh-check`
  uses `BatchMode=yes` so unknown keys or missing credentials fail clearly.
- **Loopback only:** SSH forwards bind `127.0.0.1:<local-port>`. Tailscale Serve
  exposes only to the tailnet on the chosen HTTPS port, never publicly (no
  Funnel), and never overwrites an existing Serve mapping.
- **No deployment or token handling:** nothing is installed on the remote host,
  no proxy server or custom tunnel protocol exists, and tokens never pass
  through `fovea-connect`.
- **Conservative status parsing:** `tailscale serve status --json` is parsed
  with `serde_json` into strict typed structures. Duplicate keys, unknown fields,
  malformed shapes and non-empty `Services`/`Foreground` configs are errors,
  never treated as "empty". A handler counts as ours only when it is exactly
  `"/" -> {"Proxy": "http://127.0.0.1:47831"}` with no extra fields, and a TCP
  listener counts only as a plain `{"HTTPS": true}` entry.

## Environment

- `FOVEA_CONNECT_SSH` — executable used instead of `ssh`. Treated as a single
  executable path (not split and not run through a shell).
- `FOVEA_CONNECT_TAILSCALE` — executable used instead of `tailscale`.

## Exit codes

- `0` success
- `1` runtime failure (command failed, mapping conflict, malformed status, ...)
- `2` usage error (bad arguments, rejected destination, invalid port)

## Tests

```sh
cargo test -p fovea-connect
```

Unit tests cover destination validation, command planning, JSON/status parsing
and CLI argument parsing. `tests/flows.rs` drives the CLI with a fake
`CommandRunner`, asserting exact argv and error behavior for SSH, `ssh-check`,
and Tailscale Serve status/enable flows without invoking real tools or touching
network configuration. `tests/cli.rs` checks the compiled binary's help, usage
errors, and missing-executable diagnostics.
