//! `fovead`: the local Fovea daemon.
//!
//! Startup lives here; configuration validation is in [`config`], prompt
//! construction in [`prompt`], request handling in [`dispatch`], and
//! background ACP sessions in [`sessions`].

mod config;
mod dispatch;
mod prompt;
mod sessions;
mod target;
mod terminal;
mod workspace;

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, Result, bail};
use config::{Config, seed_agents};
use dispatch::State;
use fovea_store::Store;
use fovead::{
    server::{Incoming, router},
    wire::error,
};
use sessions::Sessions;
use tokio::{net::TcpListener, sync::mpsc};

const USAGE: &str =
    "usage: fovead <config.json> [export <home-id> <file> | import <file>]\n       fovead --local";

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    let local_mode = first.as_deref() == Some(OsStr::new("--local"));
    let config: Config = if local_mode {
        Config::local()?
    } else {
        let path = first.as_ref().context(USAGE)?;
        serde_json::from_slice(&fs::read(path)?)?
    };
    config.validate_data_dir()?;
    fs::create_dir_all(&config.data_dir)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(config.data_dir.join("fovead.lock"))?;
    lock.try_lock()
        .context("data directory is already in use")?;
    if !local_mode && let Some(command) = args.next() {
        run_command(&config, command, args)?;
        return Ok(());
    }
    config.validate_token()?;
    let mut store = Store::open(&config.data_dir)?;
    config.validate_agents(&store)?;
    seed_agents(&mut store, &config.agents)?;
    let scheduler = fovea_scheduler::Scheduler::open(config.data_dir.join("scheduler.db"))?;
    let db = Arc::new(Mutex::new(State { store, scheduler }));
    let sessions = Sessions::with_session_sink({
        let db = db.clone();
        Arc::new(move |scope, session_id| {
            let state = db.lock().unwrap_or_else(PoisonError::into_inner);
            let cwd = scope.cwd.to_string_lossy();
            if let Err(error) = state.store.save_agent_session(
                &scope.home,
                &scope.conversation,
                &scope.agent,
                &cwd,
                &session_id,
            ) {
                eprintln!("Failed to persist ACP session: {error:#}");
            }
        })
    });
    let terminals = terminal::Terminals::default();
    let listener =
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, config.port.unwrap_or(47831))).await?;
    let address = listener.local_addr()?;
    let (tx, mut rx) = mpsc::channel::<Incoming>(128);
    let app = router(config.token.clone(), tx);
    eprintln!("Fovea listening on ws://{address}/ws");
    if local_mode {
        // App-owned daemon handshake: stdout is a private pipe consumed by the
        // desktop app; the token is never written to disk or logs.
        println!(
            "{}",
            serde_json::json!({
                "type": "local",
                "url": format!("ws://{address}/ws"),
                "token": config.token,
            })
        );
        let _ = std::io::stdout().flush();
    }
    let work = async {
        while let Some(Incoming { request, reply }) = rx.recv().await {
            // A slow or wedged session must not block unrelated requests (for
            // example Cancel or a second conversation's prompt).
            let (db, sessions, terminals) = (db.clone(), sessions.clone(), terminals.clone());
            tokio::spawn(async move {
                let id = request.id().to_owned();
                if let Err(e) =
                    dispatch::dispatch(&db, &sessions, &terminals, request, &reply).await
                {
                    eprintln!("Request failed: {e:#}");
                    dispatch::deliver(&reply, error(&id, &e.to_string()));
                }
            });
        }
        Ok(())
    };
    tokio::select! { result=axum::serve(listener,app).into_future()=>Ok(result?), result=work=>result }
}

/// Offline `export` / `import` subcommands, run against the same data lock.
fn run_command(
    config: &Config,
    command: OsString,
    mut args: impl ExactSizeIterator<Item = OsString>,
) -> Result<()> {
    match command.to_str() {
        Some("import") if args.len() == 1 => {
            let file = args.next().context("missing import file")?;
            let summary = Store::import_home(&config.data_dir, file)?;
            println!("Imported {}", summary.home.id);
        }
        Some("export") if args.len() == 2 => {
            let store = Store::open(&config.data_dir)?;
            let home = args
                .next()
                .context("missing Home ID")?
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid Home ID"))?;
            let file = args.next().context("missing export file")?;
            store.export_home(&home, file)?;
            println!("Exported {home}");
        }
        _ => bail!(USAGE),
    }
    Ok(())
}
