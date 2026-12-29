//! `fovead`: the local Fovea daemon.
//!
//! Startup lives here; configuration validation is in [`config`], prompt
//! construction in [`prompt`], request handling in [`dispatch`], and
//! background ACP sessions in [`sessions`].

mod config;
mod dispatch;
mod prompt;
mod sessions;
mod terminal;
mod workspace;

use std::ffi::OsString;
use std::fs;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail};
use config::Config;
use dispatch::State;
use fovea_store::Store;
use fovead::{
    server::{Incoming, router},
    wire::error,
};
use sessions::Sessions;
use tokio::{net::TcpListener, sync::mpsc};

const USAGE: &str = "usage: fovead <config.json> [export <home-id> <file> | import <file>]";

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let path = args.next().context(USAGE)?;
    let config: Config = serde_json::from_slice(&fs::read(path)?)?;
    config.validate_data_dir()?;
    fs::create_dir_all(&config.data_dir)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(config.data_dir.join("fovead.lock"))?;
    lock.try_lock()
        .context("data directory is already in use")?;
    if let Some(command) = args.next() {
        run_command(&config, command, args)?;
        return Ok(());
    }
    config.validate_token()?;
    let store = Store::open(&config.data_dir)?;
    config.validate_agents(&store)?;
    let scheduler = fovea_scheduler::Scheduler::open(config.data_dir.join("scheduler.db"))?;
    let db = Arc::new(Mutex::new(State { store, scheduler }));
    let sessions = Sessions::default();
    let terminals = terminal::Terminals::default();
    let agents = Arc::new(config.agents);
    let listener =
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, config.port.unwrap_or(47831))).await?;
    let address = listener.local_addr()?;
    let (tx, mut rx) = mpsc::channel::<Incoming>(128);
    let app = router(config.token, tx);
    eprintln!("Fovea listening on ws://{address}/ws");
    let work = async {
        while let Some(Incoming { request, reply }) = rx.recv().await {
            // A slow or wedged session must not block unrelated requests (for
            // example Cancel or a second conversation's prompt).
            let (db, sessions, terminals, agents) = (
                db.clone(),
                sessions.clone(),
                terminals.clone(),
                agents.clone(),
            );
            tokio::spawn(async move {
                let id = request.id().to_owned();
                if let Err(e) =
                    dispatch::dispatch(&db, &sessions, &terminals, agents.as_ref(), request, &reply)
                        .await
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
