mod common;

use chrono::{Duration, SecondsFormat, Utc};
use common::TempDir;
use fovea_store::{Store, StoreError};

fn utc_after(seconds: i64) -> String {
    (Utc::now() + Duration::seconds(seconds)).to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[test]
fn horizon_round_trips_validates_and_persists() {
    let tmp = TempDir::new("horizon");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    assert!(store.get_horizon(&home.id).unwrap().is_none());

    let return_at = utc_after(1_800);
    let horizon = store
        .set_horizon(&home.id, &return_at, Some(180), Some("  先看发布清单  "))
        .unwrap();
    assert_eq!(horizon.workspace_id, home.id);
    assert_eq!(horizon.return_at, return_at);
    assert_eq!(horizon.reserve_seconds, 180);
    assert_eq!(horizon.intent.as_deref(), Some("先看发布清单"));
    assert_eq!(store.get_horizon(&home.id).unwrap(), Some(horizon.clone()));
    drop(store);

    let store = Store::open(&data).unwrap();
    assert_eq!(store.get_horizon(&home.id).unwrap(), Some(horizon.clone()));

    let edited = store
        .set_horizon(&home.id, &return_at, Some(180), Some("review"))
        .unwrap();
    assert_eq!(edited.created_at, horizon.created_at);
    let far = store
        .set_horizon(&home.id, &utc_after(3_600), None, None)
        .unwrap();
    assert_eq!(far.reserve_seconds, 180);
    assert_eq!(far.intent, None);
    let short = store
        .set_horizon(&home.id, &utc_after(90), None, Some(""))
        .unwrap();
    assert!((8..=10).contains(&short.reserve_seconds));
    assert_eq!(short.intent, None);

    assert!(
        matches!(
            store.set_horizon(&home.id, "not-a-timestamp", Some(10), None),
            Err(StoreError::InvalidInput(_))
        ),
        "invalid timestamps must be rejected"
    );
    assert!(
        matches!(
            store.set_horizon(&home.id, &utc_after(100), Some(86_401), None),
            Err(StoreError::InvalidInput(_))
        ),
        "reserve seconds must be bounded"
    );
    let too_long = "x".repeat(501);
    assert!(
        matches!(
            store.set_horizon(&home.id, &utc_after(100), Some(10), Some(&too_long)),
            Err(StoreError::InvalidInput(_))
        ),
        "long intents must be rejected"
    );

    assert!(store.clear_horizon(&home.id).unwrap());
    assert!(store.get_horizon(&home.id).unwrap().is_none());
    assert!(!store.clear_horizon(&home.id).unwrap());
}

#[test]
fn v9_homes_gain_horizon_storage_and_bundles_round_trip_it() {
    let tmp = TempDir::new("horizon-migration");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    store.create_line(&home.id, "Horizon").unwrap();
    let db = store.home_dir(&home.id).unwrap().join("home.db");
    drop(store);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "DROP TABLE attention_horizon;
             PRAGMA user_version = 9;",
        )
        .unwrap();
    }
    let store = Store::open(&data).unwrap();
    assert!(store.get_horizon(&home.id).unwrap().is_none());
    let return_at = utc_after(1_800);
    let horizon = store
        .set_horizon(&home.id, &return_at, Some(120), Some("check tests"))
        .unwrap();

    let bundle_path = tmp.join("home.fovea.json");
    store.export_home(&home.id, &bundle_path).unwrap();
    drop(store);

    let target = TempDir::new("horizon-import");
    Store::import_home(target.path(), &bundle_path).unwrap();
    let restored = Store::open(target.path()).unwrap();
    assert_eq!(restored.default_home().unwrap().id, home.id);
    assert_eq!(restored.get_horizon(&home.id).unwrap(), Some(horizon));
}

#[test]
fn returning_before_the_first_worker_tick_preserves_the_wrap_gate() {
    let tmp = TempDir::new("wake-before-tick");
    let store = Store::open(tmp.path()).unwrap();
    let home = store.default_home().unwrap().id;
    let line = store.create_line(&home, "wake").unwrap();
    for id in ["waiting", "active", "paused"] {
        let request = serde_json::from_value(serde_json::json!({
            "id": id, "workspaceId": home, "conversationId": line.id, "agentId": "a", "text": "later"
        })).unwrap();
        store.enqueue_queued_prompt(&home, &request).unwrap();
    }
    store.claim_queued_prompt(&home, "active").unwrap();
    store
        .pause_queued_prompt(&home, "paused", "target-changed:model")
        .unwrap();
    store
        .set_horizon(&home, &utc_after(60), Some(120), None)
        .unwrap();
    assert!(store.clear_horizon(&home).unwrap());
    let row = |id| store.queued_prompt(&home, id).unwrap().unwrap();
    assert_eq!(row("waiting").reason.as_deref(), Some("horizon-wrap"));
    assert_eq!(row("active").status, "running");
    assert_eq!(
        row("paused").reason.as_deref(),
        Some("target-changed:model")
    );
}
