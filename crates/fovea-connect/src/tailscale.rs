use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::marker::PhantomData;

use serde::Deserialize;
use serde::de::{self, Deserializer, MapAccess, Visitor};
use serde_json::Value;

use crate::command::{CommandRunner, CommandSpec, RunMode, failure_message, spawn_failure};
use crate::error::{CliError, write_line};
use crate::{DEFAULT_HTTPS_PORT, FOVEAD_PROXY_URL, FOVEAD_WS_PATH, TAILSCALE_ENV, Tools};

/// JSON object keyed by strings that rejects duplicate keys instead of silently
/// keeping one of the values. Used for every map in Tailscale Serve status.
#[derive(Debug, Clone, PartialEq)]
struct UniqueMap<V>(BTreeMap<String, V>);

impl<V> Default for UniqueMap<V> {
    fn default() -> Self {
        Self(BTreeMap::new())
    }
}

impl<V> UniqueMap<V> {
    fn get(&self, key: &str) -> Option<&V> {
        self.0.get(key)
    }

    fn len(&self) -> usize {
        self.0.len()
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.0.iter().map(|(key, value)| (key.as_str(), value))
    }
}

impl<V> IntoIterator for UniqueMap<V> {
    type Item = (String, V);
    type IntoIter = std::collections::btree_map::IntoIter<String, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for UniqueMap<V> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct UniqueMapVisitor<V>(PhantomData<V>);

        impl<'de, V: Deserialize<'de>> Visitor<'de> for UniqueMapVisitor<V> {
            type Value = UniqueMap<V>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object without duplicate keys")
            }

            fn visit_map<A>(self, mut access: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut map = BTreeMap::new();
                while let Some(key) = access.next_key::<String>()? {
                    if map.contains_key(&key) {
                        return Err(de::Error::custom(format!("duplicate key {key:?}")));
                    }
                    let value = access.next_value::<V>()?;
                    map.insert(key, value);
                }
                Ok(UniqueMap(map))
            }
        }

        deserializer.deserialize_map(UniqueMapVisitor(PhantomData))
    }
}

/// Wraps a derived struct so JSON sequences (which serde structs otherwise
/// accept positionally) are rejected; only a JSON object is valid.
#[derive(Debug)]
struct StrictObject<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for StrictObject<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ObjectVisitor<T>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = StrictObject<T>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                T::deserialize(de::value::MapAccessDeserializer::new(map)).map(StrictObject)
            }
        }

        deserializer.deserialize_map(ObjectVisitor(PhantomData))
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawServeConfig {
    #[serde(rename = "TCP", default)]
    tcp: Option<UniqueMap<RawTcpEntry>>,
    #[serde(rename = "Web", default)]
    web: Option<UniqueMap<StrictObject<RawWebSite>>>,
    #[serde(rename = "AllowFunnel", default)]
    allow_funnel: Option<UniqueMap<bool>>,
    #[serde(rename = "Services", default)]
    services: Option<UniqueMap<Value>>,
    #[serde(rename = "Foreground", default)]
    foreground: Option<UniqueMap<Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWebSite {
    #[serde(rename = "Handlers")]
    handlers: UniqueMap<UniqueMap<Value>>,
}

#[derive(Debug)]
struct RawTcpEntry(UniqueMap<Value>);

impl<'de> Deserialize<'de> for RawTcpEntry {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        UniqueMap::<Value>::deserialize(deserializer).map(Self)
    }
}

#[derive(Debug, Deserialize)]
struct RawTailscaleStatus {
    #[serde(rename = "BackendState", default)]
    backend_state: Option<String>,
    #[serde(rename = "Self", default)]
    own: Option<StrictObject<RawTailscaleSelf>>,
}

#[derive(Debug, Deserialize)]
struct RawTailscaleSelf {
    #[serde(rename = "DNSName", default)]
    dns_name: Option<String>,
}

/// Client WebSocket URL for a Tailscale Serve HTTPS mapping.
pub fn wss_url(host: &str, https_port: u16) -> String {
    if https_port == DEFAULT_HTTPS_PORT {
        format!("wss://{host}{FOVEAD_WS_PATH}")
    } else {
        format!("wss://{host}:{https_port}{FOVEAD_WS_PATH}")
    }
}

fn port_suffix(https_port: u16) -> String {
    if https_port == DEFAULT_HTTPS_PORT {
        String::new()
    } else {
        format!(":{https_port}")
    }
}

fn validate_https_port(https_port: u16) -> Result<(), CliError> {
    if https_port == 0 {
        Err(CliError::usage("HTTPS port must be between 1 and 65535"))
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebHandler {
    pub host: String,
    pub port: u16,
    pub path: String,
    pub proxy: Option<String>,
    fields: UniqueMap<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TcpEntry {
    pub port: u16,
    info: UniqueMap<Value>,
}

impl TcpEntry {
    fn is_plain_https(&self) -> bool {
        self.info.get("HTTPS").and_then(Value::as_bool) == Some(true)
            && self.info.iter().all(|(key, value)| match key {
                "HTTPS" => value.as_bool() == Some(true),
                "HTTP" => matches!(value, Value::Null | Value::Bool(false)),
                "TCPForward" | "TerminateTLS" => {
                    matches!(value, Value::Null) || value.as_str() == Some("")
                }
                "ProxyProtocol" => {
                    matches!(value, Value::Null)
                        || value.as_i64() == Some(0)
                        || value.as_u64() == Some(0)
                }
                _ => false,
            })
    }
}

/// An `AllowFunnel` entry from Tailscale Serve status.
#[derive(Debug, Clone, PartialEq)]
pub struct FunnelEntry {
    pub host: String,
    pub port: u16,
    pub allowed: bool,
}

/// What `tailscale serve status --json` says about this node.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ServeStatus {
    pub web: Vec<WebHandler>,
    pub tcp: Vec<TcpEntry>,
    pub allow_funnel: Vec<FunnelEntry>,
}

/// State of one HTTPS port relative to fovea's expected mapping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortState {
    /// Nothing is mapped on this HTTPS port; enabling is safe.
    Absent,
    /// The port maps exactly `/` to fovea's loopback proxy and nothing else.
    Configured,
    /// Some other mapping (or an unexpected mix) exists; never overwrite it.
    Conflict(Vec<String>),
    /// Funnel is allowed on this port, which would expose the service publicly.
    FunnelExposed(Vec<String>),
}

fn parse_authority(authority: &str) -> Result<(&str, u16), String> {
    let Some((host, port_text)) = authority.rsplit_once(':') else {
        return Err(format!(
            "Tailscale Serve Web key {authority:?} is missing a port"
        ));
    };
    if host.is_empty() {
        return Err(format!(
            "Tailscale Serve Web key {authority:?} is missing a host"
        ));
    }
    let port: u16 = port_text
        .parse()
        .map_err(|_| format!("invalid port in Tailscale Serve Web key {authority:?}"))?;
    if port == 0 {
        return Err(format!(
            "invalid port in Tailscale Serve Web key {authority:?}"
        ));
    }
    Ok((host, port))
}

/// Parse `tailscale serve status --json` with serde_json.
///
/// Duplicate keys, unknown fields, non-empty `Services`/`Foreground` configs
/// and malformed shapes are all errors so callers never mistake an ambiguous or
/// unreadable config for "no mappings".
pub fn parse_serve_status(text: &str) -> Result<ServeStatus, String> {
    let StrictObject(raw): StrictObject<RawServeConfig> =
        serde_json::from_str(text).map_err(|err| {
            if err.is_syntax() || err.is_eof() {
                format!("invalid JSON: {err}")
            } else {
                format!("unsafe or unsupported Serve config: {err}")
            }
        })?;

    if raw
        .services
        .as_ref()
        .is_some_and(|services| !services.is_empty())
    {
        return Err(
            "non-empty `Services` configuration is present; refusing to manage node-level Serve mappings"
                .to_owned(),
        );
    }
    if raw
        .foreground
        .as_ref()
        .is_some_and(|foreground| !foreground.is_empty())
    {
        return Err(
            "non-empty `Foreground` Serve configuration is present; refusing to manage Serve mappings"
                .to_owned(),
        );
    }

    let mut status = ServeStatus::default();
    if let Some(tcp) = raw.tcp {
        for (port_text, entry) in tcp {
            let port: u16 = port_text
                .parse()
                .map_err(|_| format!("invalid TCP port {port_text:?} in Tailscale Serve status"))?;
            if port == 0 {
                return Err(format!(
                    "invalid TCP port {port_text:?} in Tailscale Serve status"
                ));
            }
            status.tcp.push(TcpEntry {
                port,
                info: entry.0,
            });
        }
    }

    if let Some(web) = raw.web {
        for (authority, StrictObject(site)) in web {
            let (host, port) = parse_authority(&authority)?;
            for (path, handler) in site.handlers {
                if !path.starts_with('/') {
                    return Err(format!("unexpected Tailscale Serve handler path {path:?}"));
                }
                let proxy = handler
                    .get("Proxy")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                status.web.push(WebHandler {
                    host: host.to_owned(),
                    port,
                    path,
                    proxy,
                    fields: handler,
                });
            }
        }
    }

    if let Some(funnel) = raw.allow_funnel {
        for (authority, allowed) in funnel {
            let (host, port) = parse_authority(&authority)?;
            status.allow_funnel.push(FunnelEntry {
                host: host.to_owned(),
                port,
                allowed,
            });
        }
    }

    Ok(status)
}

fn is_fovead_proxy(url: &str) -> bool {
    url == FOVEAD_PROXY_URL || url.strip_suffix('/') == Some(FOVEAD_PROXY_URL)
}

fn is_fovead_handler(handler: &WebHandler) -> bool {
    handler.fields.len() == 1
        && handler
            .fields
            .get("Proxy")
            .and_then(Value::as_str)
            .is_some_and(is_fovead_proxy)
}

fn compact_fields(fields: &UniqueMap<Value>) -> String {
    serde_json::to_string(&fields.0).unwrap_or_else(|_| "<unprintable>".to_owned())
}

fn describe_handler(handler: &WebHandler) -> String {
    if handler.fields.len() == 1
        && let Some(proxy) = handler.fields.get("Proxy").and_then(Value::as_str)
    {
        return format!(
            "{}:{} {} -> {proxy}",
            handler.host, handler.port, handler.path
        );
    }
    format!(
        "{}:{} {} -> {}",
        handler.host,
        handler.port,
        handler.path,
        compact_fields(&handler.fields)
    )
}

fn describe_tcp(entry: &TcpEntry) -> String {
    format!("TCP port {} -> {}", entry.port, compact_fields(&entry.info))
}

impl ServeStatus {
    /// Classify `port` conservatively: only an exact fovea root mapping counts
    /// as configured, and anything else present is a conflict.
    pub fn classify(&self, port: u16) -> PortState {
        let funnel_exposed: Vec<String> = self
            .allow_funnel
            .iter()
            .filter(|entry| entry.port == port && entry.allowed)
            .map(|entry| format!("{}:{}", entry.host, entry.port))
            .collect();
        if !funnel_exposed.is_empty() {
            return PortState::FunnelExposed(funnel_exposed);
        }

        let handlers: Vec<&WebHandler> = self.web.iter().filter(|item| item.port == port).collect();
        let tcp: Vec<&TcpEntry> = self.tcp.iter().filter(|item| item.port == port).collect();

        let ours = !handlers.is_empty()
            && handlers
                .iter()
                .all(|handler| handler.path == "/" && is_fovead_handler(handler));
        if ours && tcp.iter().all(|entry| entry.is_plain_https()) {
            return PortState::Configured;
        }
        if handlers.is_empty() && tcp.is_empty() {
            return PortState::Absent;
        }

        let mut descriptions = Vec::new();
        descriptions.extend(handlers.iter().map(|handler| describe_handler(handler)));
        descriptions.extend(
            tcp.iter()
                .filter(|entry| handlers.is_empty() || !entry.is_plain_https())
                .map(|entry| describe_tcp(entry)),
        );
        PortState::Conflict(descriptions)
    }
}

fn validate_dns_host(host: &str) -> Result<(), String> {
    if host.is_empty() || host.len() > 253 {
        return Err(format!("unexpected Tailscale Self.DNSName {host:?}"));
    }
    if host.starts_with('-')
        || host.starts_with('.')
        || host.ends_with('-')
        || host.ends_with('.')
        || host.contains("..")
    {
        return Err(format!("unexpected Tailscale Self.DNSName {host:?}"));
    }
    if !host
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_'))
    {
        return Err(format!("unexpected Tailscale Self.DNSName {host:?}"));
    }
    Ok(())
}

/// Parse the MagicDNS name for this machine from `tailscale status --json`.
pub fn parse_dns_name(status_json: &str) -> Result<String, String> {
    let StrictObject(raw): StrictObject<RawTailscaleStatus> = serde_json::from_str(status_json)
        .map_err(|err| format!("invalid JSON from `tailscale status --json`: {err}"))?;

    if let Some(state) = raw.backend_state.as_deref() {
        match state {
            "Running" => {}
            "Stopped" => {
                return Err(
                    "Tailscale is stopped (BackendState: Stopped); start Tailscale and try again"
                        .to_owned(),
                );
            }
            "NeedsLogin" => {
                return Err(
                    "Tailscale is not logged in (BackendState: NeedsLogin); run `tailscale up` first"
                        .to_owned(),
                );
            }
            other => {
                return Err(format!(
                    "Tailscale backend is not running (BackendState: {other})"
                ));
            }
        }
    }

    let dns_name = raw
        .own
        .and_then(|StrictObject(own)| own.dns_name)
        .ok_or("`tailscale status --json` did not include Self.DNSName; is MagicDNS enabled?")?;
    let host = dns_name.strip_suffix('.').unwrap_or(&dns_name);
    validate_dns_host(host)?;
    Ok(host.to_owned())
}

fn query_serve_status(tools: &Tools, runner: &dyn CommandRunner) -> Result<ServeStatus, CliError> {
    let spec = CommandSpec::new(tools.tailscale.as_str(), ["serve", "status", "--json"]);
    let outcome = runner
        .run(&spec, RunMode::Capture)
        .map_err(|err| spawn_failure("tailscale", &tools.tailscale, TAILSCALE_ENV, &err))?;
    if !outcome.success {
        return Err(CliError::runtime(failure_message(
            "could not read Tailscale Serve status with `tailscale serve status --json`",
            &outcome,
        )));
    }
    parse_serve_status(&outcome.stdout).map_err(|err| {
        CliError::runtime(format!(
            "unexpected `tailscale serve status --json` output: {err}"
        ))
    })
}

fn query_dns_name(tools: &Tools, runner: &dyn CommandRunner) -> Result<String, CliError> {
    let spec = CommandSpec::new(tools.tailscale.as_str(), ["status", "--json"]);
    let outcome = runner
        .run(&spec, RunMode::Capture)
        .map_err(|err| spawn_failure("tailscale", &tools.tailscale, TAILSCALE_ENV, &err))?;
    if !outcome.success {
        return Err(CliError::runtime(failure_message(
            "could not read Tailscale status with `tailscale status --json`",
            &outcome,
        )));
    }
    parse_dns_name(&outcome.stdout).map_err(CliError::runtime)
}

fn conflict_error(https_port: u16, entries: &[String]) -> CliError {
    CliError::runtime(format!(
        "Tailscale Serve already has an existing mapping on HTTPS port {https_port} ({}); refusing to overwrite it. Remove that mapping or choose another --https-port.",
        entries.join("; ")
    ))
}

fn funnel_error(https_port: u16, entries: &[String]) -> CliError {
    CliError::runtime(format!(
        "Tailscale Funnel is enabled on HTTPS port {https_port} ({}); refusing to use or modify this port because Funnel exposes it publicly. Disable Funnel or choose another --https-port.",
        entries.join("; ")
    ))
}

pub(crate) fn run_status(
    tools: &Tools,
    runner: &dyn CommandRunner,
    https_port: u16,
    stdout: &mut dyn Write,
) -> Result<(), CliError> {
    validate_https_port(https_port)?;
    let serve = query_serve_status(tools, runner)?;
    match serve.classify(https_port) {
        PortState::Conflict(entries) => Err(conflict_error(https_port, &entries)),
        PortState::FunnelExposed(entries) => Err(funnel_error(https_port, &entries)),
        PortState::Configured => {
            let host = query_dns_name(tools, runner)?;
            write_line(
                stdout,
                format_args!("Tailscale Serve: configured on HTTPS port {https_port}"),
            )?;
            write_line(
                stdout,
                format_args!(
                    "Mapping: https://{host}{}/ -> {FOVEAD_PROXY_URL}",
                    port_suffix(https_port)
                ),
            )?;
            write_line(
                stdout,
                format_args!("Client URL: {}", wss_url(&host, https_port)),
            )?;
            Ok(())
        }
        PortState::Absent => {
            let host = query_dns_name(tools, runner)?;
            write_line(
                stdout,
                format_args!("Tailscale Serve: not configured on HTTPS port {https_port}"),
            )?;
            write_line(
                stdout,
                format_args!("Client URL after enable: {}", wss_url(&host, https_port)),
            )?;
            let port_flag = if https_port == DEFAULT_HTTPS_PORT {
                String::new()
            } else {
                format!(" --https-port {https_port}")
            };
            write_line(
                stdout,
                format_args!("Enable with: fovea-connect tailscale enable{port_flag}"),
            )?;
            Ok(())
        }
    }
}

pub(crate) fn run_enable(
    tools: &Tools,
    runner: &dyn CommandRunner,
    https_port: u16,
    stdout: &mut dyn Write,
) -> Result<(), CliError> {
    validate_https_port(https_port)?;
    let serve = query_serve_status(tools, runner)?;
    match serve.classify(https_port) {
        PortState::Conflict(entries) => Err(conflict_error(https_port, &entries)),
        PortState::FunnelExposed(entries) => Err(funnel_error(https_port, &entries)),
        PortState::Configured => {
            let host = query_dns_name(tools, runner)?;
            write_line(
                stdout,
                format_args!(
                    "Tailscale Serve is already configured on HTTPS port {https_port}; nothing changed."
                ),
            )?;
            write_line(
                stdout,
                format_args!(
                    "Mapping: https://{host}{}/ -> {FOVEAD_PROXY_URL}",
                    port_suffix(https_port)
                ),
            )?;
            write_line(
                stdout,
                format_args!("Client URL: {}", wss_url(&host, https_port)),
            )?;
            Ok(())
        }
        PortState::Absent => {
            let host = query_dns_name(tools, runner)?;
            let args = vec![
                "serve".to_owned(),
                "--bg".to_owned(),
                "--yes".to_owned(),
                format!("--https={https_port}"),
                FOVEAD_PROXY_URL.to_owned(),
            ];
            let spec = CommandSpec::new(tools.tailscale.as_str(), args);
            let outcome = runner
                .run(&spec, RunMode::Capture)
                .map_err(|err| spawn_failure("tailscale", &tools.tailscale, TAILSCALE_ENV, &err))?;
            if !outcome.success {
                return Err(CliError::runtime(failure_message(
                    "could not enable Tailscale Serve",
                    &outcome,
                )));
            }
            write_line(
                stdout,
                format_args!("Tailscale Serve enabled on HTTPS port {https_port}."),
            )?;
            write_line(
                stdout,
                format_args!(
                    "Mapping: https://{host}{}/ -> {FOVEAD_PROXY_URL}",
                    port_suffix(https_port)
                ),
            )?;
            write_line(
                stdout,
                format_args!("Client URL: {}", wss_url(&host, https_port)),
            )?;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_current_tailscale_serve_status_shape() {
        let status = parse_serve_status(
            r#"{
                "TCP": { "7443": { "HTTPS": true } },
                "Web": {
                    "wolllf.tail07ff9e.ts.net:7443": {
                        "Handlers": {
                            "/": { "Proxy": "http://127.0.0.1:17581" }
                        }
                    }
                }
            }"#,
        )
        .unwrap();
        assert_eq!(status.web.len(), 1);
        assert_eq!(status.web[0].host, "wolllf.tail07ff9e.ts.net");
        assert_eq!(status.web[0].port, 7443);
        assert_eq!(status.web[0].path, "/");
        assert_eq!(
            status.web[0].proxy.as_deref(),
            Some("http://127.0.0.1:17581")
        );
        assert_eq!(status.tcp.len(), 1);
        assert_eq!(status.tcp[0].port, 7443);
        assert_eq!(
            status.classify(7443),
            PortState::Conflict(vec![
                "wolllf.tail07ff9e.ts.net:7443 / -> http://127.0.0.1:17581".to_owned()
            ])
        );
        assert_eq!(status.classify(443), PortState::Absent);
    }

    #[test]
    fn empty_and_missing_sections_mean_absent() {
        assert_eq!(
            parse_serve_status("{}").unwrap().classify(443),
            PortState::Absent
        );
        assert_eq!(
            parse_serve_status(r#"{"TCP": {}, "Web": {}}"#)
                .unwrap()
                .classify(443),
            PortState::Absent
        );
        assert_eq!(
            parse_serve_status(r#"{"TCP": null, "Web": null}"#)
                .unwrap()
                .classify(443),
            PortState::Absent
        );
    }

    #[test]
    fn exact_fovea_root_mapping_is_configured() {
        for proxy in ["http://127.0.0.1:47831", "http://127.0.0.1:47831/"] {
            let text = format!(
                r#"{{
                    "TCP": {{ "443": {{ "HTTPS": true }} }},
                    "Web": {{ "devbox.tailnet.ts.net:443": {{ "Handlers": {{ "/": {{ "Proxy": "{proxy}" }} }} }} }}
                }}"#
            );
            let status = parse_serve_status(&text).unwrap();
            assert_eq!(status.classify(443), PortState::Configured, "{proxy}");
            assert_eq!(status.classify(8443), PortState::Absent);
        }
    }

    #[test]
    fn any_other_mapping_on_the_port_is_a_conflict() {
        let other_target = parse_serve_status(
            r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:17581"}}}}}"#,
        )
        .unwrap();
        assert!(matches!(other_target.classify(443), PortState::Conflict(_)));

        let other_path = parse_serve_status(
            r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/ws":{"Proxy":"http://127.0.0.1:47831"}}}}}"#,
        )
        .unwrap();
        assert!(matches!(other_path.classify(443), PortState::Conflict(_)));

        let ours_plus_other = parse_serve_status(
            r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47831"},"/api":{"Proxy":"http://127.0.0.1:9999"}}}}}"#,
        )
        .unwrap();
        assert!(matches!(
            ours_plus_other.classify(443),
            PortState::Conflict(_)
        ));

        let raw_tcp =
            parse_serve_status(r#"{"TCP":{"443":{"TCPForward":"127.0.0.1:22"}},"Web":{}}"#)
                .unwrap();
        assert!(matches!(raw_tcp.classify(443), PortState::Conflict(_)));

        let orphan_https_tcp =
            parse_serve_status(r#"{"TCP":{"443":{"HTTPS":true}},"Web":{}}"#).unwrap();
        assert!(matches!(
            orphan_https_tcp.classify(443),
            PortState::Conflict(_)
        ));
    }

    #[test]
    fn malformed_status_is_rejected_instead_of_treated_as_empty() {
        for text in [
            "",
            "not json",
            "[]",
            "null",
            r#"{"Web": []}"#,
            r#"{"Web": {"devbox:443": {}}}"#,
            r#"{"Web": {"devbox:443": []}}"#,
            r#"{"Web": {"devbox:443": [{"Handlers": {}}]}}"#,
            r#"{"Web": {"devbox:443": {"Handlers": []}}}"#,
            r#"{"Web": {"devbox": {"Handlers": {}}}}"#,
            r#"{"Web": {"devbox:zero": {"Handlers": {}}}}"#,
            r#"{"Web": {"devbox:443": {"Handlers": {"no-slash": {"Proxy": "http://127.0.0.1:47831"}}}}}"#,
            r#"{"TCP": []}"#,
            r#"{"TCP": {"zero": {"HTTPS": true}}}"#,
            r#"{"TCP": {"443": true}}"#,
            r#"{"TCP": {"443": []}}"#,
            r#"{"AllowFunnel": []}"#,
            r#"{"AllowFunnel": {"devbox:443": "yes"}}"#,
            r#"{"AllowFunnel": {"devbox": true}}"#,
        ] {
            assert!(
                parse_serve_status(text).is_err(),
                "expected error for {text:?}"
            );
        }
    }

    #[test]
    fn duplicate_keys_are_rejected_everywhere_in_serve_status() {
        for text in [
            // Duplicate top-level section.
            r#"{"Web":{},"Web":{}}"#,
            // Duplicate authority in Web.
            r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{}},"devbox.tailnet.ts.net:443":{"Handlers":{}}}}"#,
            // Duplicate handler path.
            r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:17581"},"/":{"Proxy":"http://127.0.0.1:47831"}}}}}"#,
            // Duplicate key inside a handler could disguise the real target.
            r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:17581","Proxy":"http://127.0.0.1:47831"}}}}}"#,
            // Duplicate field inside a Web site object.
            r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{},"Handlers":{}}}}"#,
            // Duplicate TCP port or TCP handler field.
            r#"{"TCP":{"443":{"HTTPS":true},"443":{"TCPForward":"127.0.0.1:22"}}}"#,
            r#"{"TCP":{"443":{"HTTPS":true,"HTTPS":false}}}"#,
            // Duplicate AllowFunnel key.
            r#"{"AllowFunnel":{"devbox.tailnet.ts.net:443":true,"devbox.tailnet.ts.net:443":false}}"#,
        ] {
            let err = parse_serve_status(text).unwrap_err();
            assert!(err.contains("duplicate"), "{text}: {err}");
        }
    }

    #[test]
    fn unknown_or_ambiguous_serve_config_is_rejected_or_a_conflict() {
        for text in [
            r#"{"FutureConfig":{}}"#,
            r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{},"UnknownSiteField":{}}}}"#,
            r#"{"Services":{"svc:db":{"TCP":{"5432":{"HTTPS":true}}}}}"#,
            r#"{"Foreground":{"session":{"TCP":{"443":{"HTTPS":true}}}}}"#,
            r#"{"Foreground":"unexpected"}"#,
        ] {
            assert!(
                parse_serve_status(text).is_err(),
                "expected error for {text:?}"
            );
        }

        // Empty known non-node sections do not imply any mapping.
        let status = parse_serve_status(r#"{"Services":{},"Foreground":{}}"#).unwrap();
        assert_eq!(status.classify(443), PortState::Absent);

        // A handler with extra fields beside our Proxy (known or unknown) is ambiguous:
        // conflict, never configured.
        for fields in [
            r#""Proxy":"http://127.0.0.1:47831","Text":"shadow""#,
            r#""Proxy":"http://127.0.0.1:47831","AcceptAppCaps":["cap"]"#,
            r#""Proxy":"http://127.0.0.1:47831","UnknownHandlerField":true"#,
            r#""Proxy":"http://127.0.0.1:47831","Path":"""#,
        ] {
            let text = format!(
                r#"{{"TCP":{{"443":{{"HTTPS":true}}}},"Web":{{"devbox.tailnet.ts.net:443":{{"Handlers":{{"/":{{{fields}}}}}}}}}}}"#
            );
            let status = parse_serve_status(&text).unwrap();
            assert!(
                matches!(status.classify(443), PortState::Conflict(_)),
                "{fields}"
            );
        }
    }

    #[test]
    fn tcp_handler_must_be_an_exact_https_listener_to_count_as_configured() {
        for extra in [
            r#""HTTP":true"#,
            r#""TCPForward":"127.0.0.1:22""#,
            r#""TerminateTLS":"devbox.tailnet.ts.net""#,
            r#""ProxyProtocol":1"#,
            r#""Unknown":false"#,
        ] {
            let text = format!(
                r#"{{"TCP":{{"443":{{"HTTPS":true,{extra}}}}},"Web":{{"devbox.tailnet.ts.net:443":{{"Handlers":{{"/":{{"Proxy":"http://127.0.0.1:47831"}}}}}}}}}}"#
            );
            let status = parse_serve_status(&text).unwrap();
            assert!(
                matches!(status.classify(443), PortState::Conflict(_)),
                "{extra}"
            );
        }

        let harmless = parse_serve_status(
            r#"{"TCP":{"443":{"HTTPS":true,"HTTP":false,"ProxyProtocol":0}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47831"}}}}}"#,
        )
        .unwrap();
        assert_eq!(harmless.classify(443), PortState::Configured);
    }

    #[test]
    fn funnel_allowed_on_port_is_never_treated_as_safe() {
        let status = parse_serve_status(
            r#"{
                "TCP": {"443": {"HTTPS": true}},
                "Web": {"devbox.tailnet.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:47831"}}}},
                "AllowFunnel": {
                    "devbox.tailnet.ts.net:443": true,
                    "devbox.tailnet.ts.net:8443": false
                }
            }"#,
        )
        .unwrap();
        assert_eq!(
            status.classify(443),
            PortState::FunnelExposed(vec!["devbox.tailnet.ts.net:443".to_owned()])
        );
        assert_eq!(status.classify(8443), PortState::Absent);
        assert_eq!(status.classify(7443), PortState::Absent);
    }

    #[test]
    fn parses_self_dns_name_and_backend_state() {
        assert_eq!(
            parse_dns_name(
                r#"{"BackendState":"Running","Self":{"DNSName":"devbox.tailnet.ts.net."}}"#
            )
            .unwrap(),
            "devbox.tailnet.ts.net"
        );
        assert_eq!(
            parse_dns_name(r#"{"Self":{"DNSName":"devbox.tailnet.ts.net"}}"#).unwrap(),
            "devbox.tailnet.ts.net"
        );
    }

    #[test]
    fn dns_parse_rejects_duplicate_relevant_keys() {
        for text in [
            r#"{"Self":{"DNSName":"a.example."},"Self":{"DNSName":"b.example."}}"#,
            r#"{"Self":{"DNSName":"a.example.","DNSName":"b.example."}}"#,
            r#"{"BackendState":"Running","BackendState":"Stopped","Self":{"DNSName":"a.example."}}"#,
        ] {
            assert!(parse_dns_name(text).is_err(), "expected error for {text}");
        }

        assert_eq!(
            parse_dns_name(
                r#"{"Version":"x","TUN":true,"Self":{"DNSName":"devbox.tailnet.ts.net.","HostName":"devbox"},"Peer":{}}"#
            )
            .unwrap(),
            "devbox.tailnet.ts.net"
        );
    }

    #[test]
    fn dns_parse_reports_stopped_logged_out_and_missing_names() {
        let stopped =
            parse_dns_name(r#"{"BackendState":"Stopped","Self":{"DNSName":""}}"#).unwrap_err();
        assert!(stopped.contains("stopped"), "{stopped}");
        let needs_login = parse_dns_name(r#"{"BackendState":"NeedsLogin"}"#).unwrap_err();
        assert!(needs_login.contains("not logged in"), "{needs_login}");
        let missing = parse_dns_name(r#"{"BackendState":"Running","Self":{}}"#).unwrap_err();
        assert!(missing.contains("Self.DNSName"), "{missing}");
        for bad in [
            r#"{"Self":{"DNSName":"evil.example/path"}}"#,
            r#"{"Self":{"DNSName":"host:443"}}"#,
            r#"{"Self":{"DNSName":"-bad.example"}}"#,
            r#"{"Self":{"DNSName":"a..b"}}"#,
            r#"{"Self":{"DNSName":""}}"#,
            r#"{"Self":{"DNSName":"host name"}}"#,
            r#"{"Self":["evil.example"]}"#,
            r#"[]"#,
            r#""devbox.tailnet.ts.net""#,
        ] {
            assert!(parse_dns_name(bad).is_err(), "expected error for {bad}");
        }
    }

    #[test]
    fn wss_url_includes_non_default_port() {
        assert_eq!(
            wss_url("devbox.tailnet.ts.net", 443),
            "wss://devbox.tailnet.ts.net/ws"
        );
        assert_eq!(
            wss_url("devbox.tailnet.ts.net", 8443),
            "wss://devbox.tailnet.ts.net:8443/ws"
        );
    }
}
