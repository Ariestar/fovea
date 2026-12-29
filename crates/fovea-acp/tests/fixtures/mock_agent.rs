//! Standalone mock ACP agent for `fovea-acp` integration tests.
//!
//! The test support module compiles this file directly with `rustc`; it must
//! therefore stay dependency-free. The first argument selects a scenario, the
//! second is a scratch directory used for `pid`, `ready`, and `exited` markers.
//!
//! Scenarios: `graceful`, `basic`, `cancel`, `permission`, `permission_cancel`,
//! `permission_always`, `events`, `events_big`, `fs_request`, `refusal`,
//! `max_tokens`, `exit`, `long`, `slow_init`, `noise`, `wrong_protocol`,
//! `session_new_error`.
//!
//! Every `session/prompt` line is also appended verbatim to `prompts.jsonl` in
//! the scratch directory so tests can inspect exactly what the agent received.

use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process;
use std::thread;
use std::time::Duration;

const SESSION_ID: &str = "mock-session";

fn main() {
    let mut args = env::args().skip(1);
    let scenario = args.next().unwrap_or_else(|| "graceful".to_owned());
    let dir = PathBuf::from(args.next().unwrap_or_else(|| ".".to_owned()));
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(dir.join("pid"), process::id().to_string());

    if scenario == "slow_init" {
        thread::sleep(Duration::from_secs(30));
    }
    if scenario == "noise" {
        send_raw("this is not json");
    }

    let stdin = io::stdin();
    let mut prompt_id: Option<u64> = None;
    let mut pending_permission: Option<u64> = None;
    let mut pending_client_request: Option<u64> = None;
    let mut cancelled_before = false;
    let mut prompt_count = 0usize;

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }

        if line.contains("\"method\":\"initialize\"") {
            if let Some(id) = find_id(&line) {
                if scenario == "wrong_protocol" {
                    respond(id, "{\"protocolVersion\":2,\"agentCapabilities\":{}}");
                } else if scenario == "resume" {
                    respond(
                        id,
                        "{\"protocolVersion\":1,\"agentCapabilities\":{\"loadSession\":true}}",
                    );
                } else {
                    respond(id, "{\"protocolVersion\":1,\"agentCapabilities\":{}}");
                }
            }
            continue;
        }

        if line.contains("\"method\":\"session/load\"") {
            if let Some(id) = find_id(&line) {
                let _ = fs::write(dir.join("loaded"), &line);
                respond(id, "{\"sessionId\":\"mock-session\"}");
                let _ = fs::write(dir.join("ready"), "ready");
            }
            continue;
        }

        if line.contains("\"method\":\"session/new\"") {
            if let Some(id) = find_id(&line) {
                if scenario == "session_new_error" {
                    respond_error(id, -32000, "authentication required");
                } else {
                    respond(id, "{\"sessionId\":\"mock-session\"}");
                    let _ = fs::write(dir.join("ready"), "ready");
                }
            }
            continue;
        }

        if line.contains("\"method\":\"session/prompt\"") {
            let Some(id) = find_id(&line) else {
                continue;
            };
            let _ = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("prompts.jsonl"))
                .and_then(|mut file| writeln!(file, "{line}"));
            prompt_id = Some(id);
            prompt_count += 1;
            match scenario.as_str() {
                "exit" => process::exit(7),
                "long" => {
                    if prompt_count > 1 {
                        chunk("chunk-2");
                        finish_prompt(id, "end_turn");
                        prompt_id = None;
                    }
                    // The first prompt is held open until cancelled or EOF.
                }
                "basic" | "resume" => {
                    chunk("chunk-1");
                    chunk("chunk-2");
                    finish_prompt(id, "end_turn");
                    prompt_id = None;
                }
                "cancel" => {
                    if cancelled_before {
                        chunk("chunk-2");
                        finish_prompt(id, "end_turn");
                        prompt_id = None;
                    } else {
                        chunk("chunk-1");
                    }
                }
                "permission" => {
                    pending_permission = Some(900);
                    send_permission_request(900, true);
                }
                "permission_cancel" => {
                    pending_permission = Some(900);
                    send_permission_request(900, false);
                }
                "permission_always" => {
                    pending_permission = Some(900);
                    send_permission_request_always(900);
                }
                "events" => {
                    send_tool_call(
                        "call-1",
                        "Run command",
                        "execute",
                        "pending",
                        "{\"command\":\"echo hi\"}",
                    );
                    send_tool_update("call-1", "completed", "hi");
                    send_plan(
                        "[{\"content\":\"Inspect repo\",\"priority\":\"high\",\"status\":\"completed\"},\
                         {\"content\":\"Edit file\",\"priority\":\"medium\",\"status\":\"in_progress\"}]",
                    );
                    send_unknown_update();
                    chunk("finished");
                    finish_prompt(id, "end_turn");
                    prompt_id = None;
                }
                "events_big" => {
                    let huge = "x".repeat(10_000);
                    let raw_input = format!("{{\"payload\":\"{huge}\"}}");
                    send_tool_call(
                        "call-big",
                        "Huge output",
                        "execute",
                        "pending",
                        &raw_input,
                    );
                    chunk("finished");
                    finish_prompt(id, "end_turn");
                    prompt_id = None;
                }
                "fs_request" => {
                    pending_client_request = Some(901);
                    send_client_request(901);
                }
                "refusal" => {
                    chunk("chunk-1");
                    finish_prompt(id, "refusal");
                    prompt_id = None;
                }
                "max_tokens" => {
                    chunk("chunk-1");
                    finish_prompt(id, "max_tokens");
                    prompt_id = None;
                }
                "noise" | "graceful" | "slow_init" | "wrong_protocol" | "session_new_error" => {
                    chunk("chunk-1");
                    finish_prompt(id, "end_turn");
                    prompt_id = None;
                }
                _ => {
                    finish_prompt(id, "end_turn");
                    prompt_id = None;
                }
            }
            continue;
        }

        if line.contains("\"method\":\"session/cancel\"") {
            if let Some(id) = prompt_id.take() {
                finish_prompt(id, "cancelled");
                cancelled_before = true;
            }
            // A cancelled prompt no longer waits for permission; any later
            // response to the old permission request is ignored.
            pending_permission = None;
            continue;
        }

        if let Some(permission_id) = pending_permission {
            if find_id(&line) == Some(permission_id) {
                let denied = line.contains("\"optionId\":\"reject\"")
                    || line.contains("\"outcome\":\"cancelled\"");
                if denied {
                    chunk("permission:denied");
                } else if line.contains("\"optionId\":\"allow-always\"") {
                    chunk("permission:allowed:allow-always");
                } else {
                    chunk("permission:allowed");
                }
                if let Some(id) = prompt_id.take() {
                    finish_prompt(id, "end_turn");
                }
                pending_permission = None;
            }
            continue;
        }

        if let Some(request_id) = pending_client_request {
            if find_id(&line) == Some(request_id) {
                chunk(if line.contains("\"error\"") {
                    "fs:unsupported"
                } else {
                    "fs:supported"
                });
                if let Some(id) = prompt_id.take() {
                    finish_prompt(id, "end_turn");
                }
                pending_client_request = None;
            }
            continue;
        }
    }

    let _ = fs::write(dir.join("exited"), "eof");
}

fn send_raw(line: &str) {
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{line}");
    let _ = stdout.flush();
}

fn respond(id: u64, result: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{result}}}"
    ));
}

fn respond_error(id: u64, code: i64, message: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":{code},\"message\":\"{message}\"}}}}"
    ));
}

fn finish_prompt(id: u64, stop_reason: &str) {
    respond(id, &format!("{{\"stopReason\":\"{stop_reason}\"}}"));
}

fn chunk(text: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"{text}\"}}}}}}}}"
    ));
}

fn send_permission_request(id: u64, include_reject: bool) {
    let options = if include_reject {
        "{\"optionId\":\"allow\",\"name\":\"Allow\",\"kind\":\"allow_once\"},\
         {\"optionId\":\"reject\",\"name\":\"Reject\",\"kind\":\"reject_once\"}"
    } else {
        "{\"optionId\":\"allow\",\"name\":\"Allow\",\"kind\":\"allow_once\"}"
    };
    let tool_call = r#"{"toolCallId":"call-1","title":"Write a file","kind":"edit","status":"pending","rawInput":{"path":"src/lib.rs"},"content":[{"type":"diff","path":"src/lib.rs","oldText":"let x = 1;\n","newText":"let x = 2;\n"}],"locations":[{"path":"src/lib.rs","line":12}]}"#;
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"session/request_permission\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"toolCall\":{tool_call},\"options\":[{options}]}}}}"
    ));
}

fn send_permission_request_always(id: u64) {
    let options = "{\"optionId\":\"allow-always\",\"name\":\"Always allow\",\"kind\":\"allow_always\"},\
         {\"optionId\":\"reject\",\"name\":\"Reject\",\"kind\":\"reject_once\"}";
    send_permission_request_options(id, options);
}

fn send_permission_request_options(id: u64, options: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"session/request_permission\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"toolCall\":{{\"toolCallId\":\"call-1\",\"title\":\"Write a file\",\"kind\":\"edit\",\"status\":\"pending\"}},\"options\":[{options}]}}}}"
    ));
}

fn send_tool_call(id: &str, title: &str, kind: &str, status: &str, raw_input: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"update\":{{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"{id}\",\"title\":\"{title}\",\"kind\":\"{kind}\",\"status\":\"{status}\",\"rawInput\":{raw_input}}}}}}}"
    ));
}

fn send_tool_update(id: &str, status: &str, text: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"{id}\",\"status\":\"{status}\",\"content\":[{{\"type\":\"content\",\"content\":{{\"type\":\"text\",\"text\":\"{text}\"}}}}]}}}}}}"
    ));
}

fn send_plan(entries: &str) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"update\":{{\"sessionUpdate\":\"plan\",\"entries\":{entries}}}}}}}"
    ));
}

fn send_unknown_update() {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"update\":{{\"sessionUpdate\":\"future_update\",\"payload\":123}}}}}}"
    ));
}

fn send_client_request(id: u64) {
    send_raw(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"fs/read_text_file\",\"params\":{{\"sessionId\":\"{SESSION_ID}\",\"path\":\"example.txt\"}}}}"
    ));
}

fn find_id(line: &str) -> Option<u64> {
    let mut rest = line;
    loop {
        let index = rest.find("\"id\":")?;
        let after = &rest[index + "\"id\":".len()..];
        let digits: String = after
            .trim_start()
            .chars()
            .take_while(|character| character.is_ascii_digit())
            .collect();
        if !digits.is_empty() {
            return digits.parse().ok();
        }
        rest = after;
    }
}
