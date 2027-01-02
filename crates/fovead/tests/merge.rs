use fovea_store::Store;
use fovead::rpc::call;
use serde_json::{Value, json};

fn rpc(store: &mut Store, method: &str, params: Value) -> anyhow::Result<Value> {
    call(store, method, params)
}

#[test]
fn rpc_merge_records_and_lists_merges_with_camel_case_wire_fields() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let home = rpc(&mut store, "session.workspace", json!({})).unwrap()["id"].clone();

    let source = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": home, "title": "子分支"}),
    )
    .unwrap();
    let target = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": home, "title": "父分支"}),
    )
    .unwrap();
    let unrelated = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": home, "title": "无关线"}),
    )
    .unwrap();

    let add = |store: &mut Store, conversation_id: &Value, text: &str| {
        rpc(
            store,
            "messages.add",
            json!({
                "workspaceId": home,
                "conversationId": conversation_id,
                "text": text,
            }),
        )
        .unwrap()
    };
    let m1 = add(&mut store, &source["id"], "子分支结论一");
    let m2 = add(&mut store, &source["id"], "子分支结论二");
    let t1 = add(&mut store, &target["id"], "目标线原有消息");

    let response = rpc(
        &mut store,
        "conversations.merge",
        json!({
            "workspaceId": home,
            "sourceId": source["id"],
            "targetId": target["id"],
            "summary": "采纳子分支的两条结论",
            "messageIds": [m2["id"], m1["id"]],
        }),
    )
    .unwrap();
    assert_eq!(
        response.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["merge"]
    );
    let merge = &response["merge"];
    let mut keys: Vec<&str> = merge
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        vec![
            "createdAt",
            "id",
            "messageIds",
            "sourceId",
            "summary",
            "targetId"
        ]
    );
    let merge_id = merge["id"].as_str().unwrap();
    assert!(merge_id.starts_with("merge_"));
    assert_eq!(merge["sourceId"], source["id"]);
    assert_eq!(merge["targetId"], target["id"]);
    assert_eq!(merge["summary"], "采纳子分支的两条结论");
    assert_eq!(merge["messageIds"], json!([m2["id"], m1["id"]]));
    assert!(merge["createdAt"].as_str().unwrap().ends_with('Z'));

    // messageIds is optional and defaults to an empty array.
    let second = rpc(
        &mut store,
        "conversations.merge",
        json!({
            "workspaceId": home,
            "sourceId": source["id"],
            "targetId": target["id"],
            "summary": "只记摘要",
        }),
    )
    .unwrap();
    let second_merge = &second["merge"];
    assert_ne!(second_merge["id"], merge["id"]);
    assert_eq!(second_merge["messageIds"], json!([]));
    assert_eq!(second_merge["summary"], "只记摘要");

    // Listing returns creation order and filters by source or target participation.
    let listed = rpc(
        &mut store,
        "conversations.merges",
        json!({"workspaceId": home}),
    )
    .unwrap();
    assert_eq!(
        listed.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["merges"]
    );
    assert_eq!(
        listed["merges"],
        json!([response["merge"], second["merge"]])
    );
    for participant in [&source["id"], &target["id"]] {
        let filtered = rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": home, "conversationId": participant}),
        )
        .unwrap();
        assert_eq!(
            filtered["merges"],
            json!([response["merge"], second["merge"]])
        );
    }
    let unrelated_list = rpc(
        &mut store,
        "conversations.merges",
        json!({"workspaceId": home, "conversationId": unrelated["id"]}),
    )
    .unwrap();
    assert_eq!(unrelated_list, json!({"merges": []}));
    let null_filter = rpc(
        &mut store,
        "conversations.merges",
        json!({"workspaceId": home, "conversationId": null}),
    )
    .unwrap();
    assert_eq!(null_filter, listed);

    // Merging never rewrites or deletes existing messages.
    let source_messages = rpc(
        &mut store,
        "messages.list",
        json!({"workspaceId": home, "conversationId": source["id"]}),
    )
    .unwrap();
    assert_eq!(source_messages["items"], json!([m1, m2]));
    let target_messages = rpc(
        &mut store,
        "messages.list",
        json!({"workspaceId": home, "conversationId": target["id"]}),
    )
    .unwrap();
    assert_eq!(target_messages["items"], json!([t1]));
}

#[test]
fn rpc_merge_validates_inputs_and_isolates_homes() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let home = rpc(&mut store, "session.workspace", json!({})).unwrap()["id"].clone();
    let other_home = json!({"id":store.create_home("Other").unwrap().id});

    let source = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": home, "title": "Source"}),
    )
    .unwrap();
    let target = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": home, "title": "Target"}),
    )
    .unwrap();
    let sm = rpc(
        &mut store,
        "messages.add",
        json!({"workspaceId": home, "conversationId": source["id"], "text": "source msg"}),
    )
    .unwrap();
    let tm = rpc(
        &mut store,
        "messages.add",
        json!({"workspaceId": home, "conversationId": target["id"], "text": "target msg"}),
    )
    .unwrap();

    let other_line = rpc(
        &mut store,
        "conversations.create",
        json!({"workspaceId": other_home["id"], "title": "Other line"}),
    )
    .unwrap();

    let valid = json!({
        "workspaceId": home,
        "sourceId": source["id"],
        "targetId": target["id"],
        "summary": "ok",
        "messageIds": [sm["id"]],
    });

    // Missing or malformed wire fields.
    for (key, params) in [
        (
            "workspaceId",
            json!({"sourceId": source["id"], "targetId": target["id"], "summary": "ok"}),
        ),
        (
            "sourceId",
            json!({"workspaceId": home, "targetId": target["id"], "summary": "ok"}),
        ),
        (
            "targetId",
            json!({"workspaceId": home, "sourceId": source["id"], "summary": "ok"}),
        ),
        (
            "summary",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"]}),
        ),
        (
            "blank summary",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": "  \n "}),
        ),
        (
            "non-string summary",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": 7}),
        ),
        (
            "overlong summary",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": "x".repeat(2001)}),
        ),
        (
            "missing home",
            json!({"workspaceId": "home_missing", "sourceId": source["id"], "targetId": target["id"], "summary": "ok"}),
        ),
        (
            "self merge",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": source["id"], "summary": "ok"}),
        ),
        (
            "missing source line",
            json!({"workspaceId": home, "sourceId": "line_00000000-0000-4000-8000-000000000000", "targetId": target["id"], "summary": "ok"}),
        ),
        (
            "missing target line",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": "line_00000000-0000-4000-8000-000000000000", "summary": "ok"}),
        ),
        (
            "messageIds wrong type",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": "ok", "messageIds": "nope"}),
        ),
        (
            "duplicate messageIds",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": "ok", "messageIds": [sm["id"], sm["id"]]}),
        ),
        (
            "message from target",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": target["id"], "summary": "ok", "messageIds": [tm["id"]]}),
        ),
        (
            "source line from other home",
            json!({"workspaceId": home, "sourceId": other_line["id"], "targetId": target["id"], "summary": "ok"}),
        ),
        (
            "target line from other home",
            json!({"workspaceId": home, "sourceId": source["id"], "targetId": other_line["id"], "summary": "ok"}),
        ),
        (
            "cross-home merge",
            json!({"workspaceId": other_home["id"], "sourceId": other_line["id"], "targetId": source["id"], "summary": "ok"}),
        ),
    ] {
        let error = rpc(&mut store, "conversations.merge", params)
            .expect_err(&format!("expected failure for {key}"));
        let _ = error;
    }

    // Failed calls wrote nothing in either Home.
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": home})
        )
        .unwrap(),
        json!({"merges": []})
    );
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": other_home["id"]})
        )
        .unwrap(),
        json!({"merges": []})
    );

    // A valid merge is only visible in its own Home.
    let created = rpc(&mut store, "conversations.merge", valid).unwrap();
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": home})
        )
        .unwrap(),
        json!({"merges": [created["merge"]]})
    );
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": home, "conversationId": other_line["id"]})
        )
        .unwrap(),
        json!({"merges": []})
    );
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": other_home["id"]})
        )
        .unwrap(),
        json!({"merges": []})
    );
    assert_eq!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": other_home["id"], "conversationId": source["id"]})
        )
        .unwrap(),
        json!({"merges": []})
    );
    assert!(
        rpc(
            &mut store,
            "conversations.merges",
            json!({"workspaceId": home, "conversationId": ""})
        )
        .is_err()
    );
    // No delete or rewrite methods were added.
    assert!(
        rpc(
            &mut store,
            "conversations.deleteMerge",
            json!({"workspaceId": home})
        )
        .is_err()
    );
    assert!(
        rpc(
            &mut store,
            "conversations.unmerge",
            json!({"workspaceId": home})
        )
        .is_err()
    );
}
