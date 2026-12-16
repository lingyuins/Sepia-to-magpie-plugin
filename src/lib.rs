//! Local Gateway — Sepia WASM plugin for connecting a local Magpie node.
//!
//! The plugin owns node metadata in its kv namespace and asks the host to
//! issue/revoke opaque session credentials. Provider hooks only validate the
//! node id supplied as the provider secret and hand the chosen session id back
//! to the host; the host performs all upstream requests and streaming.

#![no_std]
extern crate alloc;

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use sepia_plugin_sdk::host;
use sepia_plugin_sdk::json::Value;

const NODES_KEY: &str = "nodes.v1";
const CONNECT_SUFFIX: &str = "/plugins/local-gateway/connect";
const PROTOCOL: &str = "sepia-session-v1";
const MAX_NAME_CHARS: usize = 80;
const MAX_NODES: usize = 64;

struct Node {
    id: String,
    name: String,
}

#[no_mangle]
pub extern "Rust" fn dispatch(event: &str, payload: &Value, config: &Value) -> Value {
    match event {
        "http.rpc" => rpc(payload, config),
        "provider.models" | "provider.fetch" => provider_session(payload),
        _ => Value::object(),
    }
}

fn error(message: &str) -> Value {
    let mut out = Value::object();
    out.insert("error", Value::str(message));
    out
}

fn finish(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(message) => error(&message),
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn clean_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("name required".into());
    }
    if name.chars().any(char::is_control) {
        return Err("name contains control characters".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err("name is too long".into());
    }
    Ok(name.to_string())
}

fn read_kv(key: &str) -> Result<Option<String>, String> {
    let mut payload = Value::object();
    payload.insert("key", Value::str(key));
    let result = host("kv.get", payload).map_err(|message| format!("kv.get failed: {message}"))?;
    match result.get("value") {
        Some(Value::Str(text)) => Ok(Some(text.clone())),
        Some(Value::Null) | None => Ok(None),
        _ => Err("kv.get returned an invalid value".into()),
    }
}

fn write_kv(key: &str, value: &str) -> Result<(), String> {
    let mut payload = Value::object();
    payload.insert("key", Value::str(key));
    payload.insert("value", Value::str(value));
    host("kv.set", payload)
        .map(|_| ())
        .map_err(|message| format!("kv.set failed: {message}"))
}

fn load_nodes() -> Result<Vec<Node>, String> {
    let Some(text) = read_kv(NODES_KEY)? else {
        return Ok(Vec::new());
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let value = sepia_plugin_sdk::json::parse(text.as_bytes())
        .map_err(|_| "stored node metadata is invalid".to_string())?;
    let items = value
        .as_array()
        .ok_or_else(|| "stored node metadata is invalid".to_string())?;
    let mut nodes = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "stored node metadata is invalid".to_string())?;
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "stored node metadata is invalid".to_string())?;
        if !valid_id(id) || name.trim().is_empty() {
            return Err("stored node metadata is invalid".into());
        }
        nodes.push(Node {
            id: id.to_string(),
            name: name.to_string(),
        });
    }
    Ok(nodes)
}

fn save_nodes(nodes: &[Node]) -> Result<(), String> {
    let mut items = Vec::with_capacity(nodes.len());
    for node in nodes {
        let mut item = Value::object();
        item.insert("id", Value::str(&node.id));
        item.insert("name", Value::str(&node.name));
        items.push(item);
    }
    let bytes = Value::Arr(items).to_bytes();
    let text = String::from_utf8(bytes).map_err(|_| "failed to encode node metadata".to_string())?;
    write_kv(NODES_KEY, &text)
}

fn session_issue(id: &str) -> Result<String, String> {
    let mut payload = Value::object();
    payload.insert("id", Value::str(id));
    let result =
        host("session.issue", payload).map_err(|message| format!("session.issue failed: {message}"))?;
    let token = result
        .get("token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "session.issue returned no token".to_string())?;
    Ok(token.to_string())
}

fn session_revoke(id: &str) -> Result<(), String> {
    let mut payload = Value::object();
    payload.insert("id", Value::str(id));
    host("session.revoke", payload)
        .map(|_| ())
        .map_err(|message| format!("session.revoke failed: {message}"))
}

fn session_list() -> Result<Vec<Value>, String> {
    let result = host("session.list", Value::object())
        .map_err(|message| format!("session.list failed: {message}"))?;
    result
        .get("sessions")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "session.list returned invalid sessions".to_string())
}

fn find_session<'a>(sessions: &'a [Value], id: &str) -> Option<&'a Value> {
    sessions
        .iter()
        .find(|session| session.get("id").and_then(Value::as_str) == Some(id))
}

fn node_view(node: &Node, session: Option<&Value>) -> Value {
    let mut out = Value::object();
    out.insert("id", Value::str(&node.id));
    out.insert("name", Value::str(&node.name));
    match session {
        Some(session) => {
            out.insert("online", Value::Bool(true));
            out.insert(
                "connected_at",
                session.get("connected_at").cloned().unwrap_or(Value::Null),
            );
            out.insert(
                "latency_ms",
                session.get("latency_ms").cloned().unwrap_or(Value::Null),
            );
            out.insert(
                "in_flight",
                session.get("in_flight").cloned().unwrap_or(Value::num(0)),
            );
            out.insert(
                "max_concurrency",
                session
                    .get("max_concurrency")
                    .cloned()
                    .unwrap_or(Value::num(0)),
            );
        }
        None => {
            out.insert("online", Value::Bool(false));
            out.insert("connected_at", Value::Null);
            out.insert("latency_ms", Value::Null);
            out.insert("in_flight", Value::num(0));
            out.insert("max_concurrency", Value::num(0));
        }
    }
    out
}

fn url_prefix(config: &Value) -> String {
    let raw = config.get("url_prefix").and_then(Value::as_str).unwrap_or("");
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '?' | '#'))
    {
        return String::new();
    }
    if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

fn clean_origin(raw: &str) -> String {
    let origin = raw.trim().trim_end_matches('/');
    if origin.is_empty()
        || origin
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '?' | '#'))
    {
        return String::new();
    }
    origin.to_string()
}

fn connection_info(payload: &Value, config: &Value) -> (String, String, String, String) {
    let origin = clean_origin(payload.get("origin").and_then(Value::as_str).unwrap_or(""));
    let prefix = url_prefix(config);
    let path = format!("{prefix}{CONNECT_SUFFIX}");
    let url = if origin.starts_with("https://") {
        format!("wss://{}{}", &origin[8..], path)
    } else if origin.starts_with("http://") {
        format!("ws://{}{}", &origin[7..], path)
    } else if origin.starts_with("wss://") || origin.starts_with("ws://") {
        format!("{origin}{path}")
    } else {
        String::new()
    };
    (origin, prefix, path, url)
}

fn rpc(payload: &Value, config: &Value) -> Value {
    let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
    let body = payload.get("body").cloned().unwrap_or(Value::Null);
    match path {
        "list" => finish(rpc_list(payload, config)),
        "create" => finish(rpc_create(&body)),
        "rename" => finish(rpc_rename(&body)),
        "rotate" => finish(rpc_rotate(&body)),
        "delete" => finish(rpc_delete(&body)),
        _ => error("unknown rpc path"),
    }
}

fn rpc_list(payload: &Value, config: &Value) -> Result<Value, String> {
    let nodes = load_nodes()?;
    let sessions = session_list()?;
    let mut views = Vec::with_capacity(nodes.len());
    for node in &nodes {
        views.push(node_view(node, find_session(&sessions, &node.id)));
    }
    let (origin, prefix, path, url) = connection_info(payload, config);
    let mut out = Value::object();
    out.insert("nodes", Value::Arr(views));
    out.insert("origin", Value::str(&origin));
    out.insert("url_prefix", Value::str(&prefix));
    out.insert("connect_path", Value::str(&path));
    out.insert("connect_url", Value::str(&url));
    out.insert("protocol", Value::str(PROTOCOL));
    Ok(out)
}

fn rpc_create(body: &Value) -> Result<Value, String> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "id required".to_string())?;
    if !valid_id(id) {
        return Err("invalid node id".into());
    }
    let raw_name = body
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "name required".to_string())?;
    let name = clean_name(raw_name)?;
    let mut nodes = load_nodes()?;
    if nodes.iter().any(|node| node.id == id) {
        return Err("node already exists".into());
    }
    if nodes.len() >= MAX_NODES {
        return Err("node limit reached (64)".into());
    }
    let token = session_issue(id)?;
    nodes.push(Node {
        id: id.to_string(),
        name,
    });
    if let Err(message) = save_nodes(&nodes) {
        let _ = session_revoke(id);
        return Err(message);
    }
    let mut out = Value::object();
    out.insert("token", Value::str(&token));
    Ok(out)
}

fn rpc_rename(body: &Value) -> Result<Value, String> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "id required".to_string())?;
    if !valid_id(id) {
        return Err("invalid node id".into());
    }
    let raw_name = body
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "name required".to_string())?;
    let name = clean_name(raw_name)?;
    let mut nodes = load_nodes()?;
    let node = nodes
        .iter_mut()
        .find(|node| node.id == id)
        .ok_or_else(|| "node not found".to_string())?;
    node.name = name.clone();
    save_nodes(&nodes)?;
    let mut out = Value::object();
    out.insert("id", Value::str(id));
    out.insert("name", Value::str(&name));
    Ok(out)
}

fn rpc_rotate(body: &Value) -> Result<Value, String> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "id required".to_string())?;
    if !valid_id(id) {
        return Err("invalid node id".into());
    }
    let nodes = load_nodes()?;
    if !nodes.iter().any(|node| node.id == id) {
        return Err("node not found".into());
    }
    let token = session_issue(id)?;
    let mut out = Value::object();
    out.insert("token", Value::str(&token));
    Ok(out)
}

fn rpc_delete(body: &Value) -> Result<Value, String> {
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "id required".to_string())?;
    if !valid_id(id) {
        return Err("invalid node id".into());
    }
    let mut nodes = load_nodes()?;
    let index = nodes
        .iter()
        .position(|node| node.id == id)
        .ok_or_else(|| "node not found".to_string())?;
    session_revoke(id)?;
    nodes.remove(index);
    save_nodes(&nodes)?;
    let mut out = Value::object();
    out.insert("ok", Value::Bool(true));
    out.insert("id", Value::str(id));
    Ok(out)
}

fn provider_session(payload: &Value) -> Value {
    match provider_session_inner(payload) {
        Ok(id) => {
            let mut out = Value::object();
            out.insert("session", Value::str(&id));
            out
        }
        Err(message) => error(&message),
    }
}

fn provider_session_inner(payload: &Value) -> Result<String, String> {
    let secret = payload.get("secret").and_then(Value::as_str).unwrap_or("");
    if secret.is_empty() {
        return Err("provider secret must be a node id".into());
    }
    if !valid_id(secret) {
        return Err("invalid node id".into());
    }
    let nodes = load_nodes()?;
    if nodes.iter().any(|node| node.id == secret) {
        Ok(secret.to_string())
    } else {
        Err("node not found".into())
    }
}
