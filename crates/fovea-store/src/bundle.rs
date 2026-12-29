use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::StoreError;
use crate::model::{
    Home, Line, MergeRecord, Message, now_rfc3339, validate_home_id, validate_home_name,
    validate_line_id, validate_line_title, validate_merge_id, validate_merge_summary,
    validate_message_content, validate_message_id, validate_selected_context, validate_timestamp,
    validate_unique_message_ids,
};

/// Marker written to every exported Home bundle.
pub const BUNDLE_FORMAT: &str = "fovea.home.bundle";
/// Bundle schema version written by this build (includes merge records).
pub const BUNDLE_FORMAT_VERSION: u32 = 2;
/// Older bundle schema version still accepted on import (no merge records).
const LEGACY_BUNDLE_FORMAT_VERSION: u32 = 1;
/// Hard size limit for one bundle file (64 MiB) on both export and import.
pub const MAX_BUNDLE_BYTES: u64 = 64 * 1024 * 1024;

const CHECKSUM_ALGORITHM: &str = "sha256";

/// All logical content of one Home, as carried by a version 2 bundle.
///
/// Field order is part of the checksum contract: the SHA-256 digest is taken over the
/// compact JSON serialization of this struct in declaration order. New fields are appended
/// after existing ones so payloads keep a stable prefix.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct BundlePayload {
    pub home: Home,
    pub lines: Vec<Line>,
    pub messages: Vec<Message>,
    pub merges: Vec<MergeRecord>,
}

/// Logical payload of a legacy version 1 bundle (before merge records existed).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BundlePayloadV1 {
    home: Home,
    lines: Vec<Line>,
    messages: Vec<Message>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BundleChecksum {
    algorithm: String,
    digest: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BundleEnvelope<T> {
    format: String,
    format_version: u32,
    exported_at: String,
    checksum: BundleChecksum,
    payload: T,
}

/// Validates the logical content that would enter a Home database.
///
/// Returns a human-readable reason on the first invariant violation.
pub(crate) fn validate_payload(payload: &BundlePayload) -> Result<(), String> {
    validate_home_id(&payload.home.id).map_err(|e| format!("home.id: {e}"))?;
    validate_home_name(&payload.home.name).map_err(|e| format!("home.name: {e}"))?;
    validate_timestamp(&payload.home.created_at).map_err(|e| format!("home.created_at: {e}"))?;

    let mut lines_by_id: HashMap<&str, &Line> = HashMap::new();
    for line in &payload.lines {
        validate_line_id(&line.id).map_err(|e| format!("line.id: {e}"))?;
        if lines_by_id.insert(line.id.as_str(), line).is_some() {
            return Err(format!("duplicate line id: {}", line.id));
        }
        validate_line_title(&line.title).map_err(|e| format!("line {}: {e}", line.id))?;
        validate_timestamp(&line.created_at).map_err(|e| format!("line {}: {e}", line.id))?;
        validate_selected_context(&line.selected_message_ids)
            .map_err(|e| format!("line {} selected context: {e}", line.id))?;
        match &line.parent_line_id {
            Some(parent_id) => {
                validate_line_id(parent_id)
                    .map_err(|e| format!("line {} parent_line_id: {e}", line.id))?;
                if parent_id == &line.id {
                    return Err(format!("line {} cannot be its own parent", line.id));
                }
            }
            None => {
                if !line.selected_message_ids.is_empty() {
                    return Err(format!(
                        "line {} has selected context but no parent line",
                        line.id
                    ));
                }
            }
        }
    }

    let mut message_lines: HashMap<&str, &str> = HashMap::new();
    let mut seqs_by_line: HashMap<&str, Vec<u64>> = HashMap::new();
    for message in &payload.messages {
        validate_message_id(&message.id).map_err(|e| format!("message.id: {e}"))?;
        if message_lines
            .insert(message.id.as_str(), message.line_id.as_str())
            .is_some()
        {
            return Err(format!("duplicate message id: {}", message.id));
        }
        if !lines_by_id.contains_key(message.line_id.as_str()) {
            return Err(format!(
                "message {} references unknown line {}",
                message.id, message.line_id
            ));
        }
        if message.seq == 0 {
            return Err(format!("message {} has seq 0 (must be >= 1)", message.id));
        }
        if message.seq > i64::MAX as u64 {
            return Err(format!(
                "message {} seq {} exceeds the supported range",
                message.id, message.seq
            ));
        }
        validate_message_content(&message.content)
            .map_err(|e| format!("message {}: {e}", message.id))?;
        validate_timestamp(&message.created_at)
            .map_err(|e| format!("message {}: {e}", message.id))?;
        seqs_by_line
            .entry(message.line_id.as_str())
            .or_default()
            .push(message.seq);
    }
    for (line_id, seqs) in &seqs_by_line {
        let mut seen = HashSet::with_capacity(seqs.len());
        for &seq in seqs {
            if !seen.insert(seq) {
                return Err(format!("line {line_id} has duplicate message seq {seq}"));
            }
        }
        // Unique, positive seq values whose count equals the maximum must be exactly 1..=count.
        let max = seqs.iter().copied().max().unwrap_or(0);
        if max != seqs.len() as u64 {
            return Err(format!(
                "line {line_id} message seq values must be consecutive starting at 1"
            ));
        }
    }

    for line in &payload.lines {
        let Some(parent_id) = line.parent_line_id.as_deref() else {
            continue;
        };
        if !lines_by_id.contains_key(parent_id) {
            return Err(format!(
                "line {} references unknown parent line {parent_id}",
                line.id
            ));
        }
        for message_id in &line.selected_message_ids {
            match message_lines.get(message_id.as_str()) {
                Some(&message_line_id) if message_line_id == parent_id => {}
                Some(&message_line_id) => {
                    return Err(format!(
                        "line {} selects message {message_id} from line {message_line_id}, not its parent line {parent_id}",
                        line.id
                    ));
                }
                None => {
                    return Err(format!(
                        "line {} selects unknown message {message_id}",
                        line.id
                    ));
                }
            }
        }
    }
    for line in &payload.lines {
        let mut seen: HashSet<&str> = HashSet::new();
        let mut current = Some(line);
        while let Some(cursor) = current {
            if !seen.insert(cursor.id.as_str()) {
                return Err(format!("line parent cycle involving {}", line.id));
            }
            current = match cursor.parent_line_id.as_deref() {
                Some(parent_id) => lines_by_id.get(parent_id).copied(),
                None => None,
            };
        }
    }

    let mut merge_ids: HashSet<&str> = HashSet::new();
    for merge in &payload.merges {
        validate_merge_id(&merge.id).map_err(|e| format!("merge.id: {e}"))?;
        if !merge_ids.insert(merge.id.as_str()) {
            return Err(format!("duplicate merge id: {}", merge.id));
        }
        validate_line_id(&merge.source_line_id)
            .map_err(|e| format!("merge {} source_line_id: {e}", merge.id))?;
        validate_line_id(&merge.target_line_id)
            .map_err(|e| format!("merge {} target_line_id: {e}", merge.id))?;
        if merge.source_line_id == merge.target_line_id {
            return Err(format!(
                "merge {} must not have the same source and target line",
                merge.id
            ));
        }
        if !lines_by_id.contains_key(merge.source_line_id.as_str()) {
            return Err(format!(
                "merge {} references unknown source line {}",
                merge.id, merge.source_line_id
            ));
        }
        if !lines_by_id.contains_key(merge.target_line_id.as_str()) {
            return Err(format!(
                "merge {} references unknown target line {}",
                merge.id, merge.target_line_id
            ));
        }
        validate_merge_summary(&merge.summary).map_err(|e| format!("merge {}: {e}", merge.id))?;
        validate_timestamp(&merge.created_at).map_err(|e| format!("merge {}: {e}", merge.id))?;
        validate_unique_message_ids("merge message ids", &merge.message_ids)
            .map_err(|e| format!("merge {}: {e}", merge.id))?;
        for message_id in &merge.message_ids {
            match message_lines.get(message_id.as_str()) {
                Some(&message_line_id) if message_line_id == merge.source_line_id.as_str() => {}
                Some(&message_line_id) => {
                    return Err(format!(
                        "merge {} selects message {message_id} from line {message_line_id}, not its source line {}",
                        merge.id, merge.source_line_id
                    ));
                }
                None => {
                    return Err(format!(
                        "merge {} selects unknown message {message_id}",
                        merge.id
                    ));
                }
            }
        }
    }

    Ok(())
}

/// Serializes a validated payload into a self-checking bundle document.
pub(crate) fn encode_bundle(payload: &BundlePayload) -> Result<Vec<u8>, StoreError> {
    let canonical = serde_json::to_vec(payload)
        .map_err(|e| StoreError::InvalidInput(format!("cannot encode bundle payload: {e}")))?;
    let digest = hex_encode(&Sha256::digest(&canonical));
    let envelope = BundleEnvelope {
        format: BUNDLE_FORMAT.to_string(),
        format_version: BUNDLE_FORMAT_VERSION,
        exported_at: now_rfc3339(),
        checksum: BundleChecksum {
            algorithm: CHECKSUM_ALGORITHM.to_string(),
            digest,
        },
        payload: payload.clone(),
    };
    let mut bytes = serde_json::to_vec_pretty(&envelope)
        .map_err(|e| StoreError::InvalidInput(format!("cannot encode bundle: {e}")))?;
    bytes.push(b'\n');
    let actual = bytes.len() as u64;
    if actual > MAX_BUNDLE_BYTES {
        return Err(StoreError::BundleTooLarge {
            actual,
            limit: MAX_BUNDLE_BYTES,
        });
    }
    Ok(bytes)
}

/// Parses and fully validates a bundle. Performs no filesystem access.
pub(crate) fn decode_bundle(bytes: &[u8]) -> Result<BundlePayload, StoreError> {
    let actual = bytes.len() as u64;
    if actual > MAX_BUNDLE_BYTES {
        return Err(StoreError::BundleTooLarge {
            actual,
            limit: MAX_BUNDLE_BYTES,
        });
    }

    let invalid = |reason: String| StoreError::InvalidBundle { reason };
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| invalid(format!("malformed JSON: {e}")))?;
    let Some(object) = value.as_object() else {
        return Err(invalid("bundle root must be a JSON object".to_string()));
    };

    // Probe format and version before enforcing strict envelope fields so that a bundle
    // produced by a newer Fovea reports "incompatible" rather than "malformed".
    match object.get("format").and_then(|v| v.as_str()) {
        Some(format) if format == BUNDLE_FORMAT => {}
        Some(format) => {
            return Err(StoreError::IncompatibleBundle {
                reason: format!(
                    "unsupported bundle format {format:?} (expected {BUNDLE_FORMAT:?})"
                ),
            });
        }
        None => {
            return Err(invalid(
                "missing or non-string \"format\" field".to_string(),
            ));
        }
    }
    let version = match object.get("format_version") {
        Some(value) => value.as_u64().ok_or_else(|| {
            invalid("\"format_version\" must be a non-negative integer".to_string())
        })?,
        None => return Err(invalid("missing \"format_version\" field".to_string())),
    };
    let payload = if version == u64::from(LEGACY_BUNDLE_FORMAT_VERSION) {
        let legacy = verify_envelope::<BundlePayloadV1>(value)?;
        BundlePayload {
            home: legacy.home,
            lines: legacy.lines,
            messages: legacy.messages,
            merges: Vec::new(),
        }
    } else if version == u64::from(BUNDLE_FORMAT_VERSION) {
        verify_envelope::<BundlePayload>(value)?
    } else {
        return Err(StoreError::IncompatibleBundle {
            reason: format!(
                "unsupported bundle format_version {version} (this build supports {LEGACY_BUNDLE_FORMAT_VERSION} and {BUNDLE_FORMAT_VERSION})"
            ),
        });
    };

    validate_payload(&payload).map_err(|reason| invalid(format!("invalid payload: {reason}")))?;
    Ok(payload)
}

/// Deserializes a strict envelope, verifies its checksum over the canonical payload bytes,
/// and returns the payload. `T` determines the checksum contract for its bundle version.
fn verify_envelope<T>(value: serde_json::Value) -> Result<T, StoreError>
where
    T: serde::de::DeserializeOwned + Serialize,
{
    let invalid = |reason: String| StoreError::InvalidBundle { reason };
    let envelope: BundleEnvelope<T> =
        serde_json::from_value(value).map_err(|e| invalid(format!("malformed bundle: {e}")))?;
    validate_timestamp(&envelope.exported_at)
        .map_err(|e| invalid(format!("invalid exported_at: {e}")))?;

    if envelope.checksum.algorithm != CHECKSUM_ALGORITHM {
        return Err(StoreError::IncompatibleBundle {
            reason: format!(
                "unsupported checksum algorithm {:?} (supported: {CHECKSUM_ALGORITHM:?})",
                envelope.checksum.algorithm
            ),
        });
    }
    let expected = hex_decode_32(&envelope.checksum.digest)
        .ok_or_else(|| invalid("checksum digest must be 64 hexadecimal characters".to_string()))?;
    let canonical = serde_json::to_vec(&envelope.payload)
        .map_err(|e| invalid(format!("cannot canonicalize payload: {e}")))?;
    let computed = Sha256::digest(&canonical);
    if computed.as_slice() != expected.as_slice() {
        return Err(invalid(
            "checksum mismatch: bundle content does not match its checksum".to_string(),
        ));
    }
    Ok(envelope.payload)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn hex_decode_32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let raw = text.as_bytes();
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        let high = hex_value(raw[index * 2])?;
        let low = hex_value(raw[index * 2 + 1])?;
        *slot = (high << 4) | low;
    }
    Some(out)
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
