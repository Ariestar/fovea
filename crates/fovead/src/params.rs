//! Shared RPC parameter validation helpers.

use anyhow::{Context, Result, bail};
use serde_json::Value;

pub fn required_string<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .with_context(|| format!("missing {key}"))
}

pub fn optional_string(params: &Value, key: &str) -> Result<Option<String>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => bail!("{key} must be a string or null"),
    }
}

pub fn reject_unknown(params: &Value, allowed: &[&str]) -> Result<()> {
    let object = params.as_object().context("params must be an object")?;
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            bail!("unknown field: {key}");
        }
    }
    Ok(())
}
