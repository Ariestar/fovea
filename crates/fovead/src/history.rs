//! Pagination and chunking helpers shared by the history RPCs.
//!
//! `messages.list` and `runs.list` return an opaque cursor page:
//!
//! ```text
//! { "items": [...], "before": "v1:42" | null, "hasMore": true | false }
//! ```
//!
//! The cursor counts items from the oldest end of the conversation history.
//! Because history is append-only (messages and runs are never deleted and
//! forked context is fixed at fork time), an offset remains stable while
//! newer items are appended. Pages are always fetched newest-last so clients
//! prepend older pages above the messages they already show.
//!
//! One response is bounded both by an item count limit and by a serialized
//! byte budget. A single item that would not fit inline is replaced by a
//! small `contentRef` entry and fetched in bounded chunks through
//! `messages.content` / `runs.content`.

use anyhow::{Result, bail};
use serde_json::Value;

/// Default number of items returned by one history page.
pub const DEFAULT_PAGE_LIMIT: usize = 50;
/// Hard upper bound accepted from clients for `limit`.
pub const MAX_PAGE_LIMIT: usize = 100;
/// Serialized budget for the `items` of one page. This leaves ample room under
/// fovead's 1 MiB WebSocket frame limit for the envelope and request id.
pub const PAGE_ITEM_BUDGET_BYTES: usize = 512 * 1024;
/// A single item larger than this is replaced by a content reference.
pub const MAX_INLINE_ITEM_BYTES: usize = 256 * 1024;
/// Default and maximum number of characters returned by a content chunk.
pub const CONTENT_CHUNK_CHARS: usize = 32 * 1024;
pub const MAX_CONTENT_CHUNK_CHARS: usize = 64 * 1024;

const CURSOR_PREFIX: &str = "v1:";

/// Decoded pagination parameters shared by message and run history calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageRequest {
    /// Exclusive end offset of the requested window; `None` means the newest page.
    pub before: Option<usize>,
    pub limit: usize,
}

/// Decoded chunk parameters shared by `messages.content` and `runs.content`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContentRequest {
    pub offset: usize,
    pub limit: usize,
}

/// One chunk of a long string with character-based offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    pub text: String,
    pub offset: usize,
    pub next_offset: Option<usize>,
    pub total_chars: usize,
}

fn usize_from_json(value: &Value, key: &str) -> Result<usize> {
    let number = value
        .as_u64()
        .ok_or_else(|| anyhow::anyhow!("{key} must be a non-negative integer"))?;
    usize::try_from(number).map_err(|_| anyhow::anyhow!("{key} is too large"))
}

/// Parses `{ before?, limit? }` from one history RPC params object.
pub fn page_request(params: &Value) -> Result<PageRequest> {
    let limit = match params.get("limit") {
        None | Some(Value::Null) => DEFAULT_PAGE_LIMIT,
        Some(value) => {
            let parsed = usize_from_json(value, "limit")?;
            if parsed == 0 {
                bail!("limit must be a positive integer");
            }
            parsed.min(MAX_PAGE_LIMIT)
        }
    };
    let before = match params.get("before") {
        None | Some(Value::Null) => None,
        Some(Value::String(cursor)) => {
            if cursor.trim().is_empty() {
                bail!("before must be a cursor string or null");
            }
            Some(decode_cursor(cursor)?)
        }
        Some(_) => bail!("before must be a cursor string or null"),
    };
    Ok(PageRequest { before, limit })
}

/// Parses `{ offset?, limit? }` from one content chunk RPC params object.
pub fn content_request(params: &Value) -> Result<ContentRequest> {
    let offset = match params.get("offset") {
        None | Some(Value::Null) => 0,
        Some(value) => usize_from_json(value, "offset")?,
    };
    let limit = match params.get("limit") {
        None | Some(Value::Null) => CONTENT_CHUNK_CHARS,
        Some(value) => {
            let parsed = usize_from_json(value, "limit")?;
            if parsed == 0 {
                bail!("limit must be a positive integer");
            }
            parsed.min(MAX_CONTENT_CHUNK_CHARS)
        }
    };
    Ok(ContentRequest { offset, limit })
}

/// Encodes an item offset as the opaque cursor returned to clients.
pub fn encode_cursor(offset: usize) -> String {
    format!("{CURSOR_PREFIX}{offset}")
}

/// Decodes a cursor previously produced by [`encode_cursor`].
pub fn decode_cursor(cursor: &str) -> Result<usize> {
    let raw = cursor
        .strip_prefix(CURSOR_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("invalid history cursor"))?;
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        bail!("invalid history cursor");
    }
    raw.parse::<usize>()
        .map_err(|_| anyhow::anyhow!("invalid history cursor"))
}

/// Serialized JSON size in bytes.
pub fn json_bytes(value: &Value) -> Result<usize> {
    Ok(serde_json::to_vec(value)?.len())
}

/// Serialized JSON size in Unicode scalar values.
pub fn json_chars(value: &Value) -> Result<usize> {
    Ok(serde_json::to_string(value)?.chars().count())
}

/// Slices `content` by character offset and character limit, returning the
/// next offset only when more characters remain.
pub fn chunk_text(content: &str, offset: usize, limit: usize) -> TextChunk {
    let total_chars = content.chars().count();
    if offset >= total_chars {
        return TextChunk {
            text: String::new(),
            offset,
            next_offset: None,
            total_chars,
        };
    }
    let text: String = content.chars().skip(offset).take(limit).collect();
    let next = offset + text.chars().count();
    TextChunk {
        text,
        offset,
        next_offset: (next < total_chars).then_some(next),
        total_chars,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn page_request_defaults_clamps_and_decodes_cursors() {
        assert_eq!(
            page_request(&json!({})).unwrap(),
            PageRequest {
                before: None,
                limit: DEFAULT_PAGE_LIMIT
            }
        );
        assert_eq!(
            page_request(&json!({"limit": 4})).unwrap(),
            PageRequest {
                before: None,
                limit: 4
            }
        );
        assert_eq!(
            page_request(&json!({"limit": 1000})).unwrap().limit,
            MAX_PAGE_LIMIT
        );
        let cursor = encode_cursor(12);
        assert_eq!(
            page_request(&json!({"before": cursor})).unwrap().before,
            Some(12)
        );
        assert!(page_request(&json!({"limit": 0})).is_err());
        assert!(page_request(&json!({"limit": "3"})).is_err());
        assert!(page_request(&json!({"before": "nope"})).is_err());
        assert!(page_request(&json!({"before": "12"})).is_err());
        assert!(page_request(&json!({"before": 3})).is_err());
    }

    #[test]
    fn content_request_bounds_offset_and_limit() {
        assert_eq!(
            content_request(&json!({})).unwrap(),
            ContentRequest {
                offset: 0,
                limit: CONTENT_CHUNK_CHARS
            }
        );
        assert_eq!(
            content_request(&json!({"offset": 5, "limit": 3})).unwrap(),
            ContentRequest {
                offset: 5,
                limit: 3
            }
        );
        assert_eq!(
            content_request(&json!({"limit": u64::MAX})).unwrap().limit,
            MAX_CONTENT_CHUNK_CHARS
        );
        assert!(content_request(&json!({"offset": -1})).is_err());
        assert!(content_request(&json!({"limit": 0})).is_err());
    }

    #[test]
    fn chunk_text_stays_on_character_boundaries() {
        let content = "甲乙丙丁戊";
        let first = chunk_text(content, 0, 2);
        assert_eq!(first.text, "甲乙");
        assert_eq!(first.next_offset, Some(2));
        assert_eq!(first.total_chars, 5);
        let second = chunk_text(content, 2, 2);
        assert_eq!(second.text, "丙丁");
        assert_eq!(second.next_offset, Some(4));
        let last = chunk_text(content, 4, 2);
        assert_eq!(last.text, "戊");
        assert_eq!(last.next_offset, None);
        let past = chunk_text(content, 9, 2);
        assert_eq!(past.text, "");
        assert_eq!(past.next_offset, None);
    }
}
