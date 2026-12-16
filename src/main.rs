//! composer-relay: a Composer sign-in adapter for sites that refuse a browser on a server
//! (Cloudflare Turnstile, Akamai). The person signs in from their own browser, where the
//! site already trusts them; the Composer sign-in extension reads what the plugin's `signin:`
//! names and hands it to the page this adapter serves, which Composer shows behind its admin
//! sign-in. Composer then reads the values here and stores them encrypted.
//!
//! Listens on `COMPOSER_RELAY_ADDR` (default 127.0.0.1:8791), localhost only. Protocol: see
//! Composer's `docs/adapters.md`.

use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[cfg(test)]
mod tests;

/// How long a person has to sign in.
const SESSION_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_SESSIONS: usize = 20;
/// A captured value larger than this is refused (cookies of a busy site stay well below).
const MAX_VALUE: usize = 16 * 1024;
const PAGE: &str = include_str!("page.html");

#[derive(Clone, PartialEq, Debug)]
enum Phase {
    Waiting,
    Done,
}

struct Session {
    plugin: String,
    start: String,
    /// Secret name -> rule, as the extension receives it.
    capture: Map<String, Value>,
    created: Instant,
    phase: Phase,
    secrets: BTreeMap<String, String>,
}

type Sessions = Arc<Mutex<HashMap<String, Session>>>;

fn router(sessions: Sessions) -> Router {
    Router::new()
        .route("/sessions", post(start))
        .route("/sessions/{id}", get(status).delete(end))
        .route("/view/{id}/", get(view))
        .route("/view/{id}/submit", post(submit))
        .with_state(sessions)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).init();
    let addr = std::env::var("COMPOSER_RELAY_ADDR").unwrap_or_else(|_| "127.0.0.1:8791".into());
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("composer-relay listening on {addr}");
    axum::serve(listener, router(Sessions::default())).await
}

fn fail(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": message.into()}))).into_response()
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).expect("/dev/urandom");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Forgets sessions past their time; a finished one stays until Composer has read it.
fn sweep(all: &mut HashMap<String, Session>) {
    all.retain(|_, s| s.created.elapsed() < SESSION_TTL);
}

#[derive(Deserialize)]
struct Start {
    plugin: String,
    settings: Value,
}

/// `start`, and `capture`: name -> exactly one of
/// `{ cookies: <url> }`, `{ header: <name>, host: <host>, strip?: <prefix> }`,
/// `{ meta: <name> }` (a `<meta name=…>` of the site's page) or `{ user_agent: true }`.
fn settings(v: &Value) -> Result<(String, Map<String, Value>), String> {
    let o = v.as_object().ok_or("signin settings must be an object")?;
    if let Some(k) = o.keys().find(|k| *k != "start" && *k != "capture") {
        return Err(format!("signin: {k} is not a setting of this adapter (start, capture)"));
    }
    let start = o.get("start").and_then(Value::as_str).ok_or("signin: start (the login page URL) is missing")?;
    if !(start.starts_with("https://") || start.starts_with("http://")) {
        return Err("signin: start must be an http(s) URL".into());
    }
    let capture = o.get("capture").and_then(Value::as_object).ok_or("signin: capture is missing")?;
    if capture.is_empty() {
        return Err("signin: capture names nothing to capture".into());
    }
    for (name, rule) in capture {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') {
            return Err(format!("capture: {name:?} must be an upper-case secret name"));
        }
        let r = rule.as_object().ok_or_else(|| format!("capture {name}: a rule is an object"))?;
        let keys: Vec<&str> = r.keys().map(String::as_str).collect();
        let text = |k: &str| r.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
        let ok = match keys.as_slice() {
            ["cookies"] => text("cookies"),
            ["meta"] => text("meta"),
            ["user_agent"] => r["user_agent"] == true,
            _ if r.contains_key("header") => {
                text("header")
                    && text("host")
                    && keys.iter().all(|k| ["header", "host", "strip"].contains(k))
                    && r.get("strip").is_none_or(Value::is_string)
            }
            _ => false,
        };
        if !ok {
            return Err(format!(
                "capture {name}: use one of {{cookies: url}}, {{header, host, strip?}}, {{meta: name}}, {{user_agent: true}}"
            ));
        }
    }
    Ok((start.to_string(), capture.clone()))
}

async fn start(State(sessions): State<Sessions>, Json(req): Json<Start>) -> Response {
    let (start, capture) = match settings(&req.settings) {
        Ok(s) => s,
        Err(e) => return fail(StatusCode::BAD_REQUEST, format!("{}: {e}", req.plugin)),
    };
    let mut all = sessions.lock().expect("sessions lock");
    sweep(&mut all);
    if all.len() >= MAX_SESSIONS {
        return fail(StatusCode::TOO_MANY_REQUESTS, "too many sign-ins at once; finish one first");
    }
    let id = random_id();
    let session = Session {
        plugin: req.plugin,
        start,
        capture,
        created: Instant::now(),
        phase: Phase::Waiting,
        secrets: BTreeMap::new(),
    };
    all.insert(id.clone(), session);
    Json(json!({"id": id})).into_response()
}

async fn status(State(sessions): State<Sessions>, Path(id): Path<String>) -> Response {
    let mut all = sessions.lock().expect("sessions lock");
    sweep(&mut all);
    match all.get(&id) {
        Some(s) if s.phase == Phase::Done => Json(json!({"state": "done", "secrets": s.secrets, "error": null})),
        Some(_) => Json(json!({"state": "waiting", "error": null})),
        None => return fail(StatusCode::NOT_FOUND, "no such sign-in"),
    }
    .into_response()
}

async fn end(State(sessions): State<Sessions>, Path(id): Path<String>) -> StatusCode {
    sessions.lock().expect("sessions lock").remove(&id);
    StatusCode::NO_CONTENT
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The page a person opens from Composer's admin page. The extension finds it by its
/// `composer-signin` marker and talks to it with window messages.
async fn view(State(sessions): State<Sessions>, Path(id): Path<String>) -> Response {
    let mut all = sessions.lock().expect("sessions lock");
    sweep(&mut all);
    let Some(s) = all.get(&id).filter(|s| s.phase == Phase::Waiting) else {
        return Html("<!doctype html><title>Sign-in over</title><p>This sign-in is over. Close this tab and go back to the admin page.").into_response();
    };
    let request = json!({"id": id, "plugin": s.plugin, "start": s.start, "capture": s.capture});
    // Inside <script type="application/json">: only `</` could end it early.
    let request = request.to_string().replace("</", "<\\/");
    let page = PAGE
        .replace("{{PLUGIN}}", &escape(&s.plugin))
        .replace("{{START}}", &escape(&s.start))
        .replace("{{REQUEST}}", &request);
    ([(header::CACHE_CONTROL, "no-store")], Html(page)).into_response()
}

#[derive(Deserialize)]
struct Submit {
    secrets: BTreeMap<String, String>,
}

/// The values the extension read. Every captured name, nothing else; a header's `strip`
/// prefix is removed here.
async fn submit(State(sessions): State<Sessions>, Path(id): Path<String>, Json(req): Json<Submit>) -> Response {
    let mut all = sessions.lock().expect("sessions lock");
    sweep(&mut all);
    let Some(s) = all.get_mut(&id).filter(|s| s.phase == Phase::Waiting) else {
        return fail(StatusCode::NOT_FOUND, "this sign-in is over");
    };
    let wanted: Vec<&String> = s.capture.keys().collect();
    let given: Vec<&String> = req.secrets.keys().collect();
    if wanted != given {
        return fail(StatusCode::BAD_REQUEST, format!("expected exactly {wanted:?}"));
    }
    let mut secrets = BTreeMap::new();
    for (name, value) in req.secrets {
        let value = match s.capture[&name].get("strip").and_then(Value::as_str) {
            Some(prefix) => value.strip_prefix(prefix).unwrap_or(&value).to_string(),
            None => value,
        };
        if value.trim().is_empty() || value.len() > MAX_VALUE {
            return fail(StatusCode::BAD_REQUEST, format!("{name} is empty or too large"));
        }
        secrets.insert(name, value);
    }
    tracing::info!("sign-in for {}: captured {}", s.plugin, secrets.keys().cloned().collect::<Vec<_>>().join(", "));
    s.secrets = secrets;
    s.phase = Phase::Done;
    StatusCode::NO_CONTENT.into_response()
}
