use fovea_store::Store;
use fovead::rpc::call;
use serde_json::{Value, json};

fn rpc(store: &mut Store, method: &str, params: Value) -> anyhow::Result<Value> {
    call(store, method, params)
}

#[test]
fn rpc_exports_and_imports_a_home_bundle_without_restarting() {
    let source = tempfile::tempdir().unwrap();
    let mut store = Store::open(source.path()).unwrap();
    let home = rpc(&mut store, "homes.list", json!({})).unwrap()[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    rpc(
        &mut store,
        "conversations.create",
        json!({"homeId": home, "title": "Backup me"}),
    )
    .unwrap();

    let exported = rpc(&mut store, "homes.export", json!({"homeId": home})).unwrap();
    let path = exported["path"].as_str().unwrap();
    assert!(std::path::Path::new(path).is_file());
    assert_eq!(exported["lines"], 1);

    let target = tempfile::tempdir().unwrap();
    let mut target_store = Store::open(target.path()).unwrap();
    let imported = rpc(&mut target_store, "homes.import", json!({"path": path})).unwrap();
    let homes = rpc(&mut target_store, "homes.list", json!({})).unwrap();
    assert_eq!(homes.as_array().unwrap().len(), 1);
    assert_eq!(imported["home"]["id"], homes[0]["id"]);
    let lines = rpc(
        &mut target_store,
        "conversations.list",
        json!({"homeId": homes[0]["id"]}),
    )
    .unwrap();
    assert!(
        lines
            .as_array()
            .unwrap()
            .iter()
            .any(|line| line["title"] == "Backup me")
    );
}

#[test]
fn rpc_run_diff_snapshots_sync_across_clients() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let home = rpc(&mut store, "homes.list", json!({})).unwrap()[0]["id"].clone();
    rpc(
        &mut store,
        "runDiff.put",
        json!({"runId":"p-1","rev":"abc123","params":{"homeId":home,"conversationId":"c1","agentId":"a1"}}),
    )
    .unwrap();
    let got = rpc(&mut store, "runDiff.get", json!({"runId":"p-1"})).unwrap();
    assert_eq!(got["rev"], "abc123");
    assert_eq!(got["params"]["conversationId"], "c1");
}

#[test]
fn rpc_attention_receipts_deduplicate_and_list_per_home() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let home = rpc(&mut store, "homes.list", json!({})).unwrap()[0]["id"].clone();
    let put = rpc(
        &mut store,
        "attention.receipt.put",
        json!({"homeId":home,"instructionId":"i-1","action":"cancel","version":2}),
    )
    .unwrap();
    assert_eq!(put.as_array().unwrap().len(), 1);
    rpc(
        &mut store,
        "attention.receipt.put",
        json!({"homeId":home,"instructionId":"i-1","action":"cancel","version":2}),
    )
    .unwrap();
    let list = rpc(&mut store, "attention.receipt.list", json!({"homeId":home})).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["action"], "cancel");
}

#[test]
fn rpc_attention_leases_and_deadlines_validate_across_clients() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let home = rpc(&mut store, "homes.list", json!({})).unwrap()[0]["id"].clone();
    rpc(
        &mut store,
        "attention.deadline.put",
        json!({"homeId":home,"instructionId":"i-1","deadlineAt": 123456}),
    )
    .unwrap();
    let deadlines = rpc(
        &mut store,
        "attention.deadline.list",
        json!({"homeId":home}),
    )
    .unwrap();
    assert_eq!(deadlines[0]["deadlineAt"], 123456);
    let lease = rpc(
        &mut store,
        "attention.lease.acquire",
        json!({"homeId":home,"instructionId":"i-1","clientId":"client-a","ttlMs":60000}),
    )
    .unwrap();
    assert_eq!(lease["clientId"], "client-a");
    assert!(
        rpc(
            &mut store,
            "attention.lease.acquire",
            json!({"homeId":home,"instructionId":"i-1","clientId":"client-b","ttlMs":60000})
        )
        .is_err()
    );
    assert!(
        rpc(
            &mut store,
            "attention.lease.release",
            json!({"homeId":home,"instructionId":"i-1","clientId":"client-b"})
        )
        .is_err()
    );
    rpc(
        &mut store,
        "attention.lease.release",
        json!({"homeId":home,"instructionId":"i-1","clientId":"client-a"}),
    )
    .unwrap();
    let leases = rpc(&mut store, "attention.lease.list", json!({"homeId":home})).unwrap();
    assert!(leases.as_array().unwrap().is_empty());
}
