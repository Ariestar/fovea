//! `fovead`: the local Fovea daemon.
//!
//! Startup lives here; configuration validation is in [`config`], prompt
//! construction in [`prompt`], request handling in [`dispatch`], and
//! background ACP sessions in [`sessions`].

mod agent_integrations;
mod automation;
mod config;
mod credentials;
mod dispatch;
mod forge;
mod git;
mod opencode;
mod prompt;
mod queued_prompts;
mod sessions;
mod target;
mod terminal;
mod worker;
mod workspace;

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, Result, bail};
use config::{Config, seed_agents};
use dispatch::{Db, State};
use fovea_store::Store;
use fovead::{
    server::{Incoming, router},
    wire::{error, error_codes, error_with_code},
};
use queued_prompts::QueuedPrompts;
use sessions::Sessions;
use tokio::{net::TcpListener, sync::mpsc};

const USAGE: &str = "usage: fovead <config.json> [export <home-id> <file> | import <file>]\n       fovead --local\n       fovead --revoke-local-credential";

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    if first.as_deref() == Some(OsStr::new("--revoke-local-credential")) {
        if args.next().is_some() {
            bail!(USAGE);
        }
        credentials::revoke()?;
        println!(
            "Revoked the stored local daemon credential. Stop any running local daemon before the next start."
        );
        return Ok(());
    }
    let local_mode = first.as_deref() == Some(OsStr::new("--local"));
    let persistent = local_mode && args.next().as_deref() == Some(OsStr::new("--persistent"));
    let config: Config = if persistent {
        match args.next() {
            Some(data_dir) => Config::persistent_local_at(std::path::PathBuf::from(data_dir))?,
            None => Config::persistent_local()?,
        }
    } else if local_mode {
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
    let acquired = lock.try_lock();
    if acquired.is_err() {
        if persistent {
            config.validate_token()?;
            print_persistent_handshake(&config).await?;
            return Ok(());
        }
        return Err(acquired.unwrap_err()).context("data directory is already in use");
    }
    if !local_mode && let Some(command) = args.next() {
        run_command(&config, command, args)?;
        return Ok(());
    }
    config.validate_token()?;
    let mut store = Store::open(&config.data_dir)?;
    config.validate_agents(&store)?;
    seed_agents(&mut store, &config.agents)?;
    config.validate_workers(&store)?;
    let mut scheduler = fovea_scheduler::Scheduler::open(config.data_dir.join("scheduler.db"))?;
    let workspace_id = store.default_home()?.id;
    scheduler.consolidate_homes(&workspace_id)?;
    fovead::rpc::consolidate_attention_metadata(store.data_root(), &workspace_id)?;
    config.apply_grants(&mut scheduler)?;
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
    spawn_workers(&config, &db);
    QueuedPrompts::new(db.clone(), sessions.clone(), terminals.clone()).spawn();
    let (tx, mut rx) = mpsc::channel::<Incoming>(128);
    let app = router(config.token.clone(), tx);
    eprintln!("Fovea listening on ws://{address}/ws");
    if local_mode {
        // App-owned daemon handshake: stdout is a private pipe consumed by the
        // desktop app; the token is never written to disk or logs.
        print_local_handshake(address, &config.token, config.persistent, true);
    }
    let work = async {
        while let Some(Incoming { request, reply }) = rx.recv().await {
            // A slow or wedged session must not block unrelated requests (for
            // example Cancel or a second conversation's prompt).
            let (db, sessions, terminals) = (db.clone(), sessions.clone(), terminals.clone());
            tokio::spawn(async move {
                let id = request.id().to_owned();
                if let Err(e) = dispatch::dispatch(
                    &db,
                    &sessions,
                    &terminals,
                    request,
                    &reply,
                    dispatch::Origin::Client,
                )
                .await
                {
                    eprintln!("Request failed: {e:#}");
                    let message = e.to_string();
                    let frame = if e.is::<dispatch::ScopeChanged>() {
                        error_with_code(&id, error_codes::SCOPE_CHANGED, &message)
                    } else if e.is::<sessions::ReplayExpired>() {
                        error_with_code(&id, error_codes::REPLAY_EXPIRED, &message)
                    } else {
                        error(&id, &message)
                    };
                    dispatch::deliver(&reply, frame);
                }
            });
        }
        Ok(())
    };
    tokio::select! { result=axum::serve(listener,app).into_future()=>Ok(result?), result=work=>result }
}

fn print_local_handshake(
    address: std::net::SocketAddr,
    token: &str,
    persistent: bool,
    serve: bool,
) {
    println!(
        "{}",
        serde_json::json!({
            "type": "local",
            "url": format!("ws://{address}/ws"),
            "token": token,
            "persistent": persistent,
            "serve": serve,
        })
    );
    let _ = std::io::stdout().flush();
}

/// Second launch path for a persistent local daemon: use the same OS-vault
/// credential and emit it only over the app's private stdout pipe.
async fn print_persistent_handshake(config: &Config) -> Result<()> {
    let port = config.port.unwrap_or(47831);
    let address = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        if tokio::net::TcpStream::connect(address).await.is_ok() {
            print_local_handshake(address, &config.token, true, false);
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            bail!("persistent local daemon is starting but its loopback endpoint is unavailable");
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

/// Locks the shared daemon state for one short scheduler phase. Worker Git
/// subprocesses run between these phases without holding the lock.
struct DbGateway(Db);

impl worker::SchedulerGateway for DbGateway {
    fn with_scheduler<T>(
        &mut self,
        action: impl FnOnce(&mut fovea_scheduler::Scheduler) -> Result<T>,
    ) -> Result<T> {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        action(&mut state.scheduler)
    }
}

fn spawn_workers(config: &Config, db: &Db) {
    for (name, profile) in &config.workers {
        let worker = worker::Worker::new(profile, config.data_dir.clone());
        let db = db.clone();
        let name = name.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(worker.poll_interval());
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let worker = worker.clone();
                let db = db.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let mut gateway = DbGateway(db);
                    worker.run_once(&mut gateway)
                })
                .await;
                match outcome {
                    Ok(Ok(report)) => {
                        if let Some(processed) = report.processed {
                            eprintln!(
                                "Worker '{name}' processed {} ({:?})",
                                processed.instruction_id, processed.outcome
                            );
                        }
                    }
                    Ok(Err(error)) => eprintln!("Worker '{name}' cycle failed: {error:#}"),
                    Err(error) => eprintln!("Worker '{name}' task failed: {error}"),
                }
            }
        });
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    fn git(root: &Path, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn configured_worker_loop_completes_an_authorized_instruction() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "worker loop\n").unwrap();
        git(&repo, &["add", "README.md"]);
        git(
            &repo,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "initial",
            ],
        );

        let store = Store::open(&data).unwrap();
        let home = store.default_home().unwrap();
        let mut config: Config = serde_json::from_value(serde_json::json!({
            "dataDir": data.clone(),
            "token": "a".repeat(64),
            "workers": {
                "repo-inspector": {
                    "workspaceId": home.id.clone(),
                    "repository": repo,
                    "capability": "git.inspect",
                    "pollIntervalMs": 10
                }
            }
        }))
        .unwrap();
        config
            .grants
            .insert(home.id.clone(), vec!["git.inspect".into()]);
        config.validate_workers(&store).unwrap();
        let mut scheduler = fovea_scheduler::Scheduler::open(data.join("scheduler.db")).unwrap();
        config.apply_grants(&mut scheduler).unwrap();
        let created = scheduler
            .rpc(
                &home.id,
                "instructions.create",
                serde_json::json!({
                    "title": "Inspect local repository",
                    "requiredCapability": "git.inspect",
                    "acceptanceCriteria": [
                        { "id": "head", "description": "head matches" },
                        { "id": "branch", "description": "branch matches" },
                        { "id": "conditions", "description": "conditions match" },
                        { "id": "digest", "description": "digest matches" }
                    ]
                }),
            )
            .unwrap();
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        let db = Arc::new(Mutex::new(State { store, scheduler }));
        spawn_workers(&config, &db);

        let mut status = String::new();
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let value = db
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .scheduler
                .rpc(
                    &home.id,
                    "instructions.get",
                    serde_json::json!({ "instructionId": id }),
                )
                .unwrap();
            status = value["instruction"]["status"].as_str().unwrap().to_string();
            if status == "completed" {
                break;
            }
        }
        assert_eq!(status, "completed");
    }
}
