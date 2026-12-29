mod sessions;

use std::{collections::BTreeMap, fs, path::PathBuf, sync::Arc};

use anyhow::{Context, Result, bail, ensure};
use fovea_store::{MessageRole, Store};
use fovead::{
    rpc,
    server::{Incoming, router},
    wire::{Request, error},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sessions::{Agent, Sessions};
use tokio::{net::TcpListener, sync::mpsc, task::spawn_blocking};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Profile {
    name: String,
    home_id: String,
    executable: PathBuf,
    #[serde(default)]
    args: Vec<String>,
    cwd: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    data_dir: PathBuf,
    port: Option<u16>,
    token: String,
    #[serde(default)]
    agents: BTreeMap<String, Profile>,
}

struct State {
    store: Store,
    scheduler: fovea_scheduler::Scheduler,
}
type Db = Arc<std::sync::Mutex<State>>;
async fn database<T: Send + 'static>(
    db: &Db,
    operation: impl FnOnce(&mut State) -> Result<T> + Send + 'static,
) -> Result<T> {
    let db = db.clone();
    spawn_blocking(move || {
        let mut store = db.lock().expect("store lock poisoned");
        operation(&mut store)
    })
    .await?
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let path = args
        .next()
        .context("usage: fovead <config.json> [export <home-id> <file> | import <file>]")?;
    let config: Config = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(config.data_dir.is_absolute(), "dataDir must be absolute");
    fs::create_dir_all(&config.data_dir)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(config.data_dir.join("fovead.lock"))?;
    lock.try_lock()
        .context("data directory is already in use")?;
    if let Some(command) = args.next() {
        match command.to_str() {
            Some("import") if args.len() == 1 => {
                let summary = Store::import_home(&config.data_dir, args.next().unwrap())?;
                println!("Imported {}", summary.home.id);
            }
            Some("export") if args.len() == 2 => {
                let store = Store::open(&config.data_dir)?;
                let home = args
                    .next()
                    .unwrap()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("invalid Home ID"))?;
                store.export_home(&home, args.next().unwrap())?;
                println!("Exported {home}");
            }
            _ => bail!("usage: fovead <config.json> [export <home-id> <file> | import <file>]"),
        }
        return Ok(());
    }
    ensure!(
        (32..=256).contains(&config.token.len())
            && config.token.bytes().all(|b| b.is_ascii_graphic()),
        "use a random token of 32–256 printable ASCII characters"
    );
    let store = Store::open(&config.data_dir)?;
    for profile in config.agents.values() {
        store.get_home(&profile.home_id)?;
        ensure!(
            profile.cwd.is_absolute() && profile.cwd.is_dir(),
            "invalid agent cwd"
        );
        ensure!(
            profile.executable.is_absolute() && profile.executable.is_file(),
            "invalid agent executable"
        );
    }
    let scheduler = fovea_scheduler::Scheduler::open(config.data_dir.join("scheduler.db"))?;
    let db = Arc::new(std::sync::Mutex::new(State { store, scheduler }));
    let sessions = Sessions::default();
    let listener =
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, config.port.unwrap_or(47831))).await?;
    let address = listener.local_addr()?;
    let (tx, mut rx) = mpsc::channel::<Incoming>(128);
    let app = router(config.token, tx);
    eprintln!("Fovea listening on ws://{address}/ws");
    let work = async {
        while let Some(Incoming { request, reply }) = rx.recv().await {
            let id = request.id().to_owned();
            if let Err(e) = dispatch(&db, &sessions, &config.agents, request, &reply).await {
                eprintln!("Request failed: {e:#}");
                let _ = reply.try_send(error(&id, &e.to_string()));
            }
        }
        Ok(())
    };
    tokio::select! { result=axum::serve(listener,app).into_future()=>Ok(result?), result=work=>result }
}

async fn dispatch(
    db: &Db,
    sessions: &Sessions,
    agents: &BTreeMap<String, Profile>,
    request: Request,
    reply: &mpsc::Sender<Value>,
) -> Result<()> {
    match request {
        Request::Rpc { id, method, params } => {
            let value = if method == "agents.list" {
                Value::Array(
                    agents
                        .iter()
                        .filter(|(_, p)| params.get("homeId").is_none_or(|h| h == &p.home_id))
                        .map(|(id, p)| json!({"id":id,"name":p.name,"homeId":p.home_id}))
                        .collect(),
                )
            } else {
                database(db, move |state| {
                    // Worker result, condition and approval methods are never client RPCs.
                    if matches!(
                        method.as_str(),
                        "instructions.create"
                            | "instructions.update"
                            | "instructions.get"
                            | "instructions.list"
                            | "instructions.cancel"
                            | "attention.list"
                    ) {
                        let mut params = params;
                        let home = params
                            .as_object_mut()
                            .and_then(|p| p.remove("homeId"))
                            .context("missing homeId")?;
                        let home = home.as_str().context("invalid homeId")?;
                        state.store.get_home(home)?;
                        return state.scheduler.rpc(home, &method, params);
                    }
                    rpc::call(&mut state.store, &method, params)
                })
                .await?
            };
            reply.try_send(json!({"type":"result","id":id,"value":value}))?;
        }
        Request::Cancel { id } => sessions.cancel(&id).await?,
        Request::Resume { id, after } => {
            let mut events = sessions.resume(&id, after).await?;
            let reply = reply.clone();
            tokio::spawn(async move {
                while let Some(event) = events.recv().await {
                    if reply.send(event).await.is_err() {
                        break;
                    }
                }
            });
        }
        Request::Prompt {
            id,
            home_id,
            conversation_id,
            agent_id,
            text,
        } => {
            ensure!(!text.trim().is_empty(), "empty prompt");
            let profile = agents
                .get(&agent_id)
                .filter(|p| p.home_id == home_id)
                .context("agent not configured for this Home")?;
            let agent = Agent {
                executable: profile.executable.clone(),
                args: profile.args.clone(),
                cwd: profile.cwd.clone(),
            };
            let (h, c, t) = (home_id.clone(), conversation_id.clone(), text.clone());
            database(db, move |s| {
                s.store.add_message(&h, &c, MessageRole::User, &t)?;
                Ok(())
            })
            .await?;
            let mut events = sessions
                .prompt(
                    home_id.clone(),
                    conversation_id.clone(),
                    agent_id,
                    agent,
                    id.clone(),
                    text,
                )
                .await?;
            let (db, reply, sessions) = (db.clone(), reply.clone(), sessions.clone());
            tokio::spawn(async move {
                let mut output = String::new();
                let mut seq = 0;
                let mut forwarding = true;
                loop {
                    let Some(event) = events.recv().await else {
                        // A bounded subscription can close under load. Never persist a partial reply as complete.
                        match sessions.resume(&id, seq).await {
                            Ok(next) => {
                                events = next;
                                continue;
                            }
                            Err(e) => {
                                eprintln!("Failed to recover response: {e:#}");
                                if forwarding {
                                    let _ =
                                        reply.send(error(&id, "response stream interrupted")).await;
                                }
                                return;
                            }
                        }
                    };
                    seq = event["seq"]
                        .as_u64()
                        .expect("session events have sequence numbers");
                    let terminal = matches!(event["type"].as_str(), Some("done" | "error"));
                    match event["type"].as_str() {
                        Some("delta") => {
                            if let Some(chunk) = event["text"].as_str() {
                                output.push_str(chunk)
                            }
                        }
                        Some("done") if !output.is_empty() => {
                            let text = std::mem::take(&mut output);
                            let (h, c) = (home_id.clone(), conversation_id.clone());
                            if let Err(e) = database(&db, move |s| {
                                s.store.add_message(&h, &c, MessageRole::Assistant, &text)?;
                                Ok(())
                            })
                            .await
                            {
                                eprintln!("Failed to persist assistant reply: {e:#}");
                                let _ = reply.try_send(error(&id, "failed to persist response"));
                                return;
                            }
                        }
                        _ => {}
                    }
                    if forwarding {
                        match reply.try_send(event) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Closed(_)) => forwarding = false,
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                forwarding = false;
                                let (tx, run) = (reply.clone(), id.clone());
                                tokio::spawn(async move {
                                    let _ = tx
                                        .send(error(
                                            &run,
                                            "subscriber fell behind; resume from last sequence",
                                        ))
                                        .await;
                                });
                            }
                        }
                    }
                    if terminal {
                        return;
                    }
                }
            });
        }
    }
    Ok(())
}
