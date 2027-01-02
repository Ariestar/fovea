use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use fovea_scheduler::{AcceptanceReport, CriterionResult, Scheduler};
use serde_json::{Value, json};

static DB_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDb {
    path: PathBuf,
}

impl TempDb {
    fn new(label: &str) -> Self {
        let n = DB_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "fovea-scheduler-test-{}-{}-{label}.db",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_file(&path);
        Self { path }
    }

    fn open(&self) -> Scheduler {
        Scheduler::open(&self.path).expect("open scheduler")
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut p = self.path.clone().into_os_string();
            p.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(p));
        }
    }
}

fn ok(s: &mut Scheduler, home: &str, method: &str, params: Value) -> Value {
    s.rpc(home, method, params)
        .unwrap_or_else(|e| panic!("{method} failed: {e:#}"))
}

fn err(s: &mut Scheduler, home: &str, method: &str, params: Value) -> String {
    match s.rpc(home, method, params) {
        Ok(v) => panic!("{method} unexpectedly succeeded: {v}"),
        Err(e) => format!("{e:#}"),
    }
}

fn create_basic(s: &mut Scheduler, home: &str, title: &str) -> String {
    let v = ok(
        s,
        home,
        "instructions.create",
        json!({
            "title": title,
            "acceptanceCriteria": [{"id": "ok", "description": "result is acceptable"}]
        }),
    );
    v["instruction"]["id"].as_str().unwrap().to_string()
}

fn accept_single(
    s: &mut Scheduler,
    home: &str,
    id: &str,
    artifact_id: &str,
    version: i64,
    digest: &str,
) -> Value {
    let record = s
        .record_acceptance(
            home,
            AcceptanceReport {
                instruction_id: id.to_string(),
                artifact_id: artifact_id.to_string(),
                version,
                digest: digest.to_string(),
                criteria: vec![CriterionResult {
                    criterion_id: "ok".into(),
                    passed: true,
                }],
                evidence: json!({"checked": true}),
                verified_by: "test-verifier".into(),
            },
        )
        .expect("record acceptance");
    serde_json::to_value(record).unwrap()
}

fn run_to_completion(
    s: &mut Scheduler,
    home: &str,
    title: &str,
    artifact_id: &str,
    digest: &str,
) -> String {
    let id = create_basic(s, home, title);
    let claim = ok(s, home, "instructions.claim", json!({"instructionId": id}));
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        s,
        home,
        "instructions.reportArtifact",
        json!({
            "instructionId": id,
            "attemptToken": token,
            "artifactId": artifact_id,
            "digest": digest
        }),
    );
    accept_single(s, home, &id, artifact_id, 1, digest);
    let done = ok(
        s,
        home,
        "instructions.complete",
        json!({"instructionId": id, "attemptToken": token}),
    );
    assert_eq!(done["instruction"]["status"], "completed");
    id
}

#[test]
fn persists_conditions_and_instructions_across_restart() {
    let db = TempDb::new("persist");
    let id = {
        let mut s = db.open();
        let created = ok(
            &mut s,
            "h1",
            "instructions.create",
            json!({
                "title": "Wait for PR then update doc",
                "dependencies": [{"kind": "condition", "key": "pr-42"}],
                "dataRefs": [{"artifactId": "summary", "version": 2}],
                "acceptanceCriteria": [{"id": "build", "description": "build passes"}]
            }),
        );
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        assert_eq!(id, "instr-1");
        assert_eq!(created["instruction"]["status"], "waitingMachine");
        assert_eq!(created["instruction"]["waitingOn"], "machine");
        assert_eq!(created["instruction"]["reason"], "conditionsPending");
        assert_eq!(created["instruction"]["attempts"], 0);
        assert_eq!(
            created["instruction"]["dependencyStates"][0]["status"],
            "pending"
        );

        let reported = ok(
            &mut s,
            "h1",
            "instructions.resolveCondition",
            json!({"key": "pr-42", "outcome": "failed", "detail": "PR closed without merge"}),
        );
        assert_eq!(reported["condition"]["state"], "failed");
        assert_eq!(reported["condition"]["detail"], "PR closed without merge");
        id
    };

    {
        let mut s = db.open();
        let v = ok(
            &mut s,
            "h1",
            "instructions.get",
            json!({"instructionId": id}),
        );
        let inst = &v["instruction"];
        assert_eq!(inst["status"], "needsHuman");
        assert_eq!(inst["waitingOn"], "human");
        assert_eq!(inst["reason"], "dependencyFailed");
        let detail = inst["detail"].as_str().unwrap();
        assert!(detail.contains("condition 'pr-42' failed"));
        assert!(detail.contains("PR closed without merge"));
        assert_eq!(
            inst["dependencies"],
            json!([{"kind": "condition", "key": "pr-42"}])
        );
        assert_eq!(
            inst["dataRefs"],
            json!([{"artifactId": "summary", "version": 2}])
        );

        // Re-reporting a condition overwrites the previous observation.
        ok(
            &mut s,
            "h1",
            "instructions.resolveCondition",
            json!({"key": "pr-42", "outcome": "satisfied"}),
        );
        let v = ok(
            &mut s,
            "h1",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["status"], "ready");
        assert_eq!(v["instruction"]["waitingOn"], "machine");
        assert_eq!(v["instruction"]["reason"], Value::Null);
    }

    {
        let mut s = db.open();
        let v = ok(
            &mut s,
            "h1",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["status"], "ready");
        assert_eq!(
            v["instruction"]["dependencyStates"][0]["status"],
            "satisfied"
        );
    }
}

#[test]
fn dependencies_gate_readiness_while_data_refs_resolve_at_claim() {
    let db = TempDb::new("data-refs");
    let mut s = db.open();

    let downstream = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Update docs from summary",
            "dependencies": [{"kind": "condition", "key": "inputs-ready"}],
            "dataRefs": [{"artifactId": "summary", "version": 1}],
            "acceptanceCriteria": [{"id": "ok", "description": "accepted"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "inputs-ready", "outcome": "satisfied"}),
    );
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": downstream}),
    );
    // The data reference does not gate readiness: the dependency is satisfied.
    assert_eq!(v["instruction"]["status"], "ready");
    assert_eq!(v["instruction"]["attempts"], 0);

    // Claiming resolves the reference and fails cleanly while the artifact is absent.
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": downstream}),
    );
    assert!(message.contains("data reference 'summary' version 1 not found"));
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": downstream}),
    );
    assert_eq!(v["instruction"]["status"], "ready");
    assert_eq!(v["instruction"]["attempts"], 0);

    // Upstream produces two immutable versions of the summary artifact.
    let upstream = create_basic(&mut s, "h", "Summarize PR");
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": upstream}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let v1 = ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": upstream,
            "attemptToken": token,
            "artifactId": "summary",
            "digest": "sha:v1",
            "contentRef": "s3://summary/v1"
        }),
    );
    assert_eq!(v1["artifact"]["version"], 1);
    assert_eq!(v1["artifact"]["contentRef"], "s3://summary/v1");
    let v2 = ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": upstream,
            "attemptToken": token,
            "artifactId": "summary",
            "digest": "sha:v2"
        }),
    );
    assert_eq!(v2["artifact"]["version"], 2);
    assert_eq!(v2["instruction"]["outputArtifact"]["version"], 2);
    // A single instruction owns a single output artifact id.
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": upstream,
            "attemptToken": token,
            "artifactId": "other",
            "digest": "sha:x"
        }),
    );
    assert!(message.contains("already outputs artifact 'summary'"));
    accept_single(&mut s, "h", &upstream, "summary", 2, "sha:v2");
    ok(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": upstream, "attemptToken": token}),
    );

    // Pinned data reference resolves to the requested older version, not latest.
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": downstream}),
    );
    assert_eq!(claim["instruction"]["status"], "running");
    assert_eq!(
        claim["attempt"]["resolvedDataRefs"],
        json!([{"artifactId": "summary", "version": 1, "digest": "sha:v1"}])
    );
    // The instruction's dataRefs metadata is unchanged by resolution.
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": downstream}),
    );
    assert_eq!(
        v["instruction"]["dataRefs"],
        json!([{"artifactId": "summary", "version": 1}])
    );

    // An unpinned reference resolves to the latest version at claim time.
    let latest_consumer = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Use latest summary",
            "dependencies": [{"kind": "condition", "key": "inputs-ready"}],
            "dataRefs": [{"artifactId": "summary"}],
            "acceptanceCriteria": [{"id": "ok", "description": "accepted"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": latest_consumer}),
    );
    assert_eq!(
        claim["attempt"]["resolvedDataRefs"],
        json!([{"artifactId": "summary", "version": 2, "digest": "sha:v2"}])
    );
}

#[test]
fn acceptance_is_bound_to_artifact_version_and_rpc_cannot_forge_it() {
    let db = TempDb::new("acceptance");
    let id;
    let token;
    {
        let mut s = db.open();

        // Ordinary RPC cannot smuggle protected fields on create.
        for forged in [
            json!({
                "title": "forged", "status": "completed",
                "acceptanceCriteria": [{"id": "a", "description": "a"}]
            }),
            json!({
                "title": "forged", "accepted": true,
                "acceptanceCriteria": [{"id": "a", "description": "a"}]
            }),
            json!({
                "title": "forged", "granted": true,
                "acceptanceCriteria": [{"id": "a", "description": "a"}]
            }),
            json!({
                "title": "forged", "authorized": true,
                "acceptanceCriteria": [{"id": "a", "description": "a"}]
            }),
        ] {
            let message = err(&mut s, "h", "instructions.create", forged);
            assert!(message.contains("invalid params"), "{message}");
        }
        let list = ok(&mut s, "h", "instructions.list", json!({}));
        assert_eq!(list["instructions"], json!([]));

        let created = ok(
            &mut s,
            "h",
            "instructions.create",
            json!({
                "title": "Produce report",
                "maxAttempts": 2,
                "acceptanceCriteria": [
                    {"id": "build", "description": "build passes"},
                    {"id": "links", "description": "links resolve"}
                ]
            }),
        );
        id = created["instruction"]["id"].as_str().unwrap().to_string();
        assert_eq!(id, "instr-1");

        // Trusted APIs are not reachable over RPC.
        for method in [
            "instructions.recordAcceptance",
            "instructions.grantPermission",
            "acceptance.record",
            "recordAcceptance",
        ] {
            let message = err(&mut s, "h", method, json!({}));
            assert!(message.contains("unknown method"), "{message}");
        }

        let claim = ok(
            &mut s,
            "h",
            "instructions.claim",
            json!({"instructionId": id}),
        );
        token = claim["attempt"]["token"].as_str().unwrap().to_string();
        assert_eq!(claim["instruction"]["status"], "running");

        // No artifact yet, no acceptance.
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert!(message.contains("no output artifact has been reported"));

        let reported = ok(
            &mut s,
            "h",
            "instructions.reportArtifact",
            json!({
                "instructionId": id,
                "attemptToken": token,
                "artifactId": "report",
                "digest": "sha:v1",
                "contentRef": "file://report-v1.md"
            }),
        );
        assert_eq!(reported["artifact"]["version"], 1);
        assert_eq!(reported["instruction"]["acceptanceState"], "none");

        // Reporting artifacts cannot carry acceptance verdicts.
        let forged = err(
            &mut s,
            "h",
            "instructions.reportArtifact",
            json!({
                "instructionId": id,
                "attemptToken": token,
                "artifactId": "report",
                "digest": "sha:v1",
                "accepted": true
            }),
        );
        assert!(forged.contains("invalid params"), "{forged}");

        // Completing without acceptance is rejected and does not change state.
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert!(message.contains("acceptance missing"), "{message}");
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["status"], "running");
        assert_eq!(v["instruction"]["acceptanceState"], "none");

        // Complete rejects client-supplied acceptance fields.
        let forged = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({
                "instructionId": id,
                "attemptToken": token,
                "accepted": true,
                "evidence": {"ok": true}
            }),
        );
        assert!(forged.contains("invalid params"), "{forged}");

        // Trusted acceptance must match the stored digest and known criteria.
        let wrong_digest = s
            .record_acceptance(
                "h",
                AcceptanceReport {
                    instruction_id: id.clone(),
                    artifact_id: "report".into(),
                    version: 1,
                    digest: "sha:wrong".into(),
                    criteria: vec![
                        CriterionResult {
                            criterion_id: "build".into(),
                            passed: true,
                        },
                        CriterionResult {
                            criterion_id: "links".into(),
                            passed: true,
                        },
                    ],
                    evidence: json!({}),
                    verified_by: "test-verifier".into(),
                },
            )
            .unwrap_err();
        assert!(
            format!("{wrong_digest:#}").contains("digest mismatch"),
            "{wrong_digest:#}"
        );
        let unknown_criterion = s
            .record_acceptance(
                "h",
                AcceptanceReport {
                    instruction_id: id.clone(),
                    artifact_id: "report".into(),
                    version: 1,
                    digest: "sha:v1".into(),
                    criteria: vec![CriterionResult {
                        criterion_id: "bogus".into(),
                        passed: true,
                    }],
                    evidence: json!({}),
                    verified_by: "test-verifier".into(),
                },
            )
            .unwrap_err();
        assert!(
            format!("{unknown_criterion:#}").contains("unknown acceptance criterion"),
            "{unknown_criterion:#}"
        );

        // Partial criterion coverage counts as a failed acceptance.
        let partial = s
            .record_acceptance(
                "h",
                AcceptanceReport {
                    instruction_id: id.clone(),
                    artifact_id: "report".into(),
                    version: 1,
                    digest: "sha:v1".into(),
                    criteria: vec![CriterionResult {
                        criterion_id: "build".into(),
                        passed: true,
                    }],
                    evidence: json!({"build": "green"}),
                    verified_by: "test-verifier".into(),
                },
            )
            .expect("record partial acceptance");
        assert!(!partial.passed);
        assert_eq!(
            serde_json::to_value(&partial).unwrap()["results"],
            json!([
                {"criterionId": "build", "passed": true},
                {"criterionId": "links", "passed": false}
            ])
        );
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["acceptanceState"], "failed");
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert!(message.contains("acceptance failed"), "{message}");

        // A full pass binds to v1.
        let passed = s
            .record_acceptance(
                "h",
                AcceptanceReport {
                    instruction_id: id.clone(),
                    artifact_id: "report".into(),
                    version: 1,
                    digest: "sha:v1".into(),
                    criteria: vec![
                        CriterionResult {
                            criterion_id: "build".into(),
                            passed: true,
                        },
                        CriterionResult {
                            criterion_id: "links".into(),
                            passed: true,
                        },
                    ],
                    evidence: json!({"build": 12, "links": "all 200"}),
                    verified_by: "test-verifier".into(),
                },
            )
            .expect("record passing acceptance");
        assert!(passed.passed);
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["acceptanceState"], "passed");

        // A newer artifact version makes the v1 acceptance stale.
        let reported = ok(
            &mut s,
            "h",
            "instructions.reportArtifact",
            json!({
                "instructionId": id,
                "attemptToken": token,
                "artifactId": "report",
                "digest": "sha:v2"
            }),
        );
        assert_eq!(reported["artifact"]["version"], 2);
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["acceptanceState"], "stale");
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert!(message.contains("acceptance is stale"), "{message}");
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        assert_eq!(v["instruction"]["status"], "running");
        assert_eq!(v["instruction"]["completedAt"], Value::Null);

        // Accepting v2 allows completion.
        s.record_acceptance(
            "h",
            AcceptanceReport {
                instruction_id: id.clone(),
                artifact_id: "report".into(),
                version: 2,
                digest: "sha:v2".into(),
                criteria: vec![
                    CriterionResult {
                        criterion_id: "build".into(),
                        passed: true,
                    },
                    CriterionResult {
                        criterion_id: "links".into(),
                        passed: true,
                    },
                ],
                evidence: json!({"v": 2}),
                verified_by: "test-verifier".into(),
            },
        )
        .expect("accept v2");
        let done = ok(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert_eq!(done["instruction"]["status"], "completed");
        assert_eq!(done["instruction"]["waitingOn"], Value::Null);
        assert_eq!(done["instruction"]["acceptanceState"], "passed");
        assert_eq!(done["instruction"]["outputArtifact"]["version"], 2);
        assert_eq!(done["instruction"]["outputArtifact"]["digest"], "sha:v2");
        assert!(done["instruction"]["completedAt"].is_i64());
        assert_eq!(done["instruction"]["availableActions"], json!([]));

        // Completed instructions cannot be completed again or cancelled.
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": token}),
        );
        assert!(message.contains("completed"), "{message}");
        let message = err(
            &mut s,
            "h",
            "instructions.cancel",
            json!({"instructionId": id}),
        );
        assert!(message.contains("completed"), "{message}");
    }

    // Acceptance evidence and completion survive a restart.
    let mut s = db.open();
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["status"], "completed");
    assert_eq!(v["instruction"]["latestAcceptance"]["version"], 2);
    assert_eq!(v["instruction"]["latestAcceptance"]["digest"], "sha:v2");
    assert_eq!(
        v["instruction"]["latestAcceptance"]["verifiedBy"],
        "test-verifier"
    );
    assert_eq!(
        v["instruction"]["latestAcceptance"]["evidence"],
        json!({"v": 2})
    );
    assert_eq!(v["instruction"]["latestAcceptance"]["passed"], true);
}

#[test]
fn missing_permission_waits_for_human_and_blocks_execution() {
    let db = TempDb::new("permission");
    let mut s = db.open();

    // A client cannot grant while creating.
    let forged = err(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Publish release",
            "requiredCapability": "publish",
            "granted": true,
            "acceptanceCriteria": [{"id": "ok", "description": "checks pass"}]
        }),
    );
    assert!(forged.contains("invalid params"), "{forged}");

    let created = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Publish release",
            "requiredCapability": "publish",
            "acceptanceCriteria": [{"id": "ok", "description": "checks pass"}]
        }),
    );
    let id = created["instruction"]["id"].as_str().unwrap().to_string();
    let inst = &created["instruction"];
    assert_eq!(inst["status"], "needsHuman");
    assert_eq!(inst["waitingOn"], "human");
    assert_eq!(inst["reason"], "permissionRequired");
    assert_eq!(inst["neededCapability"], "publish");
    assert_eq!(inst["requiredCapability"], "publish");
    assert!(
        inst["detail"]
            .as_str()
            .unwrap()
            .contains("capability 'publish' has not been granted")
    );
    assert_eq!(inst["availableActions"], json!(["update", "cancel"]));

    let attention = ok(&mut s, "h", "attention.list", json!({}));
    assert_eq!(attention["counts"]["needsHuman"], 1);
    assert_eq!(attention["counts"]["machine"], 0);
    assert_eq!(attention["needsHuman"][0]["id"], id.as_str());
    assert_eq!(attention["needsHuman"][0]["neededCapability"], "publish");

    // No claim without a grant, and no attempt is consumed.
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": id}),
    );
    assert!(message.contains("requires capability 'publish'"));
    assert!(message.contains("not been granted"));
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["attempts"], 0);
    assert_eq!(v["instruction"]["status"], "needsHuman");

    // Granting is host-only.
    let message = err(
        &mut s,
        "h",
        "instructions.grantPermission",
        json!({"capability": "publish"}),
    );
    assert!(message.contains("unknown method"), "{message}");

    s.grant_permission("h", "publish").unwrap();
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["status"], "ready");
    assert_eq!(v["instruction"]["neededCapability"], Value::Null);

    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": id}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    assert_eq!(claim["instruction"]["status"], "running");
    ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": id,
            "attemptToken": token,
            "artifactId": "release",
            "digest": "sha:rel"
        }),
    );
    accept_single(&mut s, "h", &id, "release", 1, "sha:rel");

    // Revoking the capability before completion blocks completion even though
    // tests/acceptance passed ("passing tests does not grant publish permission").
    assert!(s.revoke_permission("h", "publish").unwrap());
    assert!(!s.revoke_permission("h", "publish").unwrap());
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": id, "attemptToken": token}),
    );
    assert!(
        message.contains("capability 'publish' has not been granted"),
        "{message}"
    );
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["status"], "running");
    assert_eq!(v["instruction"]["completedAt"], Value::Null);

    // Re-granting lets the still-running attempt complete.
    s.grant_permission("h", "publish").unwrap();
    let done = ok(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": id, "attemptToken": token}),
    );
    assert_eq!(done["instruction"]["status"], "completed");
    assert!(s.revoke_permission("h", "publish").unwrap());
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["status"], "completed");

    // Grants are scoped per home: granting here does not authorize another home.
    s.grant_permission("h", "publish").unwrap();
    let other_home = ok(
        &mut s,
        "h2",
        "instructions.create",
        json!({
            "title": "Other home publish",
            "requiredCapability": "publish",
            "acceptanceCriteria": [{"id": "ok", "description": "checks pass"}]
        }),
    );
    assert_eq!(other_home["instruction"]["status"], "needsHuman");
    assert_eq!(other_home["instruction"]["reason"], "permissionRequired");
}

#[test]
fn retries_are_bounded_by_max_attempts() {
    let db = TempDb::new("retries");
    let mut s = db.open();

    let message = err(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "No retries allowed by zero budget",
            "maxAttempts": 0,
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    assert!(message.contains("maxAttempts must be >= 1"), "{message}");

    let created = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Flaky work",
            "maxAttempts": 3,
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    let id = created["instruction"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["instruction"]["maxAttempts"], 3);
    assert_eq!(created["instruction"]["attemptsRemaining"], 3);

    for attempt in 1..=3_i64 {
        let claim = ok(
            &mut s,
            "h",
            "instructions.claim",
            json!({"instructionId": id}),
        );
        assert_eq!(claim["attempt"]["attemptNo"], attempt);
        assert_eq!(claim["instruction"]["attempts"], attempt);
        assert_eq!(claim["instruction"]["status"], "running");
        let token = claim["attempt"]["token"].as_str().unwrap().to_string();
        let failed = ok(
            &mut s,
            "h",
            "instructions.failAttempt",
            json!({
                "instructionId": id,
                "attemptToken": token,
                "error": format!("boom {attempt}")
            }),
        );
        let inst = &failed["instruction"];
        assert_eq!(inst["attempts"], attempt);
        assert_eq!(inst["lastError"], format!("boom {attempt}"));
        if attempt < 3 {
            assert_eq!(inst["status"], "ready");
            assert_eq!(inst["waitingOn"], "machine");
            assert_eq!(inst["reason"], "retryPending");
            assert_eq!(inst["detail"], format!("boom {attempt}"));
            assert_eq!(inst["attemptsRemaining"], 3 - attempt);
        } else {
            assert_eq!(inst["status"], "failed");
            assert_eq!(inst["waitingOn"], Value::Null);
            assert_eq!(inst["reason"], "retryExhausted");
            assert_eq!(inst["detail"], "boom 3");
            assert_eq!(inst["attemptsRemaining"], 0);
            assert_eq!(inst["lastError"], "boom 3");
            assert_eq!(inst["availableActions"], json!([]));
        }
    }

    // Exhausted budget is terminal; no fourth attempt.
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": id}),
    );
    assert!(message.contains("failed"), "{message}");
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["attempts"], 3);

    // A downstream instruction on a failed upstream needs a human.
    let downstream = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Depends on failed work",
            "dependencies": [{"kind": "instruction", "instructionId": id}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    assert_eq!(downstream["instruction"]["status"], "needsHuman");
    assert_eq!(downstream["instruction"]["reason"], "dependencyFailed");
    assert!(
        downstream["instruction"]["detail"]
            .as_str()
            .unwrap()
            .contains("failed: boom 3")
    );

    // Default budget is a single attempt.
    let single = create_basic(&mut s, "h", "One shot");
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": single}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let failed = ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": single, "attemptToken": token, "error": "nope"}),
    );
    assert_eq!(failed["instruction"]["status"], "failed");
    assert_eq!(failed["instruction"]["reason"], "retryExhausted");
    assert_eq!(failed["instruction"]["maxAttempts"], 1);
}

#[test]
fn cancel_is_terminal_and_fails_downstream_dependencies() {
    let db = TempDb::new("cancel");
    let mut s = db.open();

    let upstream = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Wait for a late signal",
            "dependencies": [{"kind": "condition", "key": "late"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let downstream = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Consume upstream",
            "dependencies": [{"kind": "instruction", "instructionId": upstream}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": downstream}),
    );
    assert_eq!(v["instruction"]["status"], "waitingMachine");
    assert_eq!(
        v["instruction"]["dependencyStates"][0],
        json!({
            "kind": "instruction",
            "instructionId": upstream,
            "status": "pending",
            "detail": null
        })
    );

    let cancelled = ok(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": upstream, "reason": "no longer needed"}),
    );
    let inst = &cancelled["instruction"];
    assert_eq!(inst["status"], "cancelled");
    assert_eq!(inst["waitingOn"], Value::Null);
    assert_eq!(inst["reason"], "cancelled");
    assert_eq!(inst["detail"], "no longer needed");
    assert!(inst["cancelledAt"].is_i64());
    assert_eq!(inst["availableActions"], json!([]));

    // Cancellation is idempotent.
    let again = ok(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": upstream}),
    );
    assert_eq!(again["instruction"]["status"], "cancelled");
    assert_eq!(again["instruction"]["cancelledAt"], inst["cancelledAt"]);

    // Downstream explains why it needs a human, rather than pretending completion.
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": downstream}),
    );
    assert_eq!(v["instruction"]["status"], "needsHuman");
    assert_eq!(v["instruction"]["waitingOn"], "human");
    assert_eq!(v["instruction"]["reason"], "dependencyFailed");
    let detail = v["instruction"]["detail"].as_str().unwrap();
    assert!(detail.contains("was cancelled"), "{detail}");
    assert!(detail.contains("no longer needed"), "{detail}");

    // Cancelling a running attempt invalidates its token for every follow-up.
    let running = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Cancel while running",
            "maxAttempts": 3,
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": running}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let cancelled = ok(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": running}),
    );
    assert_eq!(cancelled["instruction"]["status"], "cancelled");
    assert_eq!(cancelled["instruction"]["detail"], Value::Null);
    assert_eq!(cancelled["instruction"]["attempts"], 1);
    for (method, params) in [
        (
            "instructions.reportArtifact",
            json!({
                "instructionId": running, "attemptToken": token,
                "artifactId": "late", "digest": "sha:x"
            }),
        ),
        (
            "instructions.failAttempt",
            json!({"instructionId": running, "attemptToken": token, "error": "late"}),
        ),
        (
            "instructions.complete",
            json!({"instructionId": running, "attemptToken": token}),
        ),
    ] {
        let message = err(&mut s, "h", method, params);
        assert!(message.contains("cancelled"), "{method}: {message}");
    }
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": running}),
    );
    assert!(message.contains("cancelled"), "{message}");

    // A completed upstream instruction satisfies instruction dependencies.
    let completed = run_to_completion(&mut s, "h", "Produce artifact", "doc", "sha:doc");
    let consumer = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Use completed upstream",
            "dependencies": [{"kind": "instruction", "instructionId": completed}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    assert_eq!(consumer["instruction"]["status"], "ready");
    assert_eq!(
        consumer["instruction"]["dependencyStates"][0]["status"],
        "satisfied"
    );

    // Cancelling a failed instruction is rejected; failed is already terminal.
    let doomed = create_basic(&mut s, "h", "Doomed");
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": doomed}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": doomed, "attemptToken": token, "error": "x"}),
    );
    let message = err(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": doomed}),
    );
    assert!(message.contains("failed"), "{message}");
}

#[test]
fn attention_groups_human_machine_and_settled_and_derives_live() {
    let db = TempDb::new("attention");
    let mut s = db.open();

    let waiting = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Waiting on machine",
            "dependencies": [{"kind": "condition", "key": "slow"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let perm = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Needs permission",
            "requiredCapability": "publish",
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "dead", "outcome": "failed", "detail": "closed unmerged"}),
    );
    let failed_dep = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Blocked by closed PR",
            "dependencies": [{"kind": "condition", "key": "dead"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let running = create_basic(&mut s, "h", "Running now");
    ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": running}),
    );
    let ready = create_basic(&mut s, "h", "Ready to run");
    let completed = run_to_completion(&mut s, "h", "Done work", "done", "sha:done");
    let failed = create_basic(&mut s, "h", "Failed work");
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": failed}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": failed, "attemptToken": token, "error": "boom"}),
    );
    let cancelled = create_basic(&mut s, "h", "Cancelled work");
    ok(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": cancelled}),
    );

    let att = ok(&mut s, "h", "attention.list", json!(null));
    assert_eq!(att["workspaceId"], "h");
    assert_eq!(
        att["counts"],
        json!({"needsHuman": 2, "machine": 3, "settled": 3})
    );

    let human = att["needsHuman"].as_array().unwrap();
    assert_eq!(human.len(), 2);
    // Dependency failures outrank permission requests.
    assert_eq!(human[0]["id"], failed_dep.as_str());
    assert_eq!(human[0]["reason"], "dependencyFailed");
    assert!(
        human[0]["detail"]
            .as_str()
            .unwrap()
            .contains("closed unmerged")
    );
    assert_eq!(human[1]["id"], perm.as_str());
    assert_eq!(human[1]["reason"], "permissionRequired");
    assert_eq!(human[1]["neededCapability"], "publish");
    assert_eq!(human[1]["waitingOn"], "human");
    for item in human {
        assert_eq!(item["availableActions"], json!(["update", "cancel"]));
    }

    let machine = att["machine"].as_array().unwrap();
    assert_eq!(machine.len(), 3);
    let mut machine_ids: Vec<&str> = machine
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    machine_ids.sort_unstable();
    let mut expected_machine = vec![waiting.as_str(), running.as_str(), ready.as_str()];
    expected_machine.sort_unstable();
    assert_eq!(machine_ids, expected_machine);
    for item in machine {
        assert_eq!(item["waitingOn"], "machine");
        let status = item["status"].as_str().unwrap();
        assert!(
            matches!(status, "waitingMachine" | "ready" | "running"),
            "{status}"
        );
        assert!(!item["availableActions"].as_array().unwrap().is_empty());
    }

    let settled = att["settled"].as_array().unwrap();
    assert_eq!(settled.len(), 3);
    let mut settled_ids: Vec<&str> = settled
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    settled_ids.sort_unstable();
    let mut expected_settled = vec![completed.as_str(), failed.as_str(), cancelled.as_str()];
    expected_settled.sort_unstable();
    assert_eq!(settled_ids, expected_settled);
    for item in settled {
        assert_eq!(item["waitingOn"], Value::Null);
        let status = item["status"].as_str().unwrap();
        assert!(
            matches!(status, "completed" | "failed" | "cancelled"),
            "{status}"
        );
        assert_eq!(item["availableActions"], json!([]));
    }
    // No instruction appears in more than one section.
    let mut all_ids: Vec<&str> = human
        .iter()
        .chain(machine.iter())
        .chain(settled.iter())
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    let total = all_ids.len();
    all_ids.sort_unstable();
    all_ids.dedup();
    assert_eq!(all_ids.len(), total);

    // Attention is derived live: fixing the failed condition moves the item.
    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "dead", "outcome": "satisfied"}),
    );
    let att = ok(&mut s, "h", "attention.list", json!({}));
    assert_eq!(
        att["counts"],
        json!({"needsHuman": 1, "machine": 4, "settled": 3})
    );
    assert_eq!(att["needsHuman"][0]["id"], perm.as_str());
    assert!(
        att["machine"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| { item["id"] == failed_dep.as_str() && item["status"] == "ready" })
    );

    // Another home sees nothing from this home.
    let other = ok(&mut s, "other-home", "attention.list", json!({}));
    assert_eq!(
        other["counts"],
        json!({"needsHuman": 0, "machine": 0, "settled": 0})
    );
}

#[test]
fn update_validates_graph_and_invalidates_prior_acceptance() {
    let db = TempDb::new("update");
    let mut s = db.open();

    let a = create_basic(&mut s, "h", "A");
    let b = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "B depends on A",
            "dependencies": [{"kind": "instruction", "instructionId": a}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": b, "dependencies": [{"kind": "instruction", "instructionId": b}]}),
    );
    assert!(message.contains("cannot depend on itself"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": a, "dependencies": [{"kind": "instruction", "instructionId": b}]}),
    );
    assert!(message.contains("dependency cycle"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": a, "dependencies": [{"kind": "instruction", "instructionId": "instr-999"}]}),
    );
    assert!(message.contains("not found"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": a}),
    );
    assert!(message.contains("at least one field"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Missing upstream",
            "dependencies": [{"kind": "instruction", "instructionId": "instr-999"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    assert!(message.contains("not found"), "{message}");

    // description / requiredCapability can be cleared with null; deps can change.
    let editable = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Editable",
            "description": "initial description",
            "requiredCapability": "publish",
            "dependencies": [{"kind": "condition", "key": "never"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": editable}),
    );
    assert_eq!(v["instruction"]["status"], "waitingMachine");
    let updated = ok(
        &mut s,
        "h",
        "instructions.update",
        json!({
            "instructionId": editable,
            "description": null,
            "requiredCapability": null,
            "dependencies": []
        }),
    );
    let inst = &updated["instruction"];
    assert_eq!(inst["description"], Value::Null);
    assert_eq!(inst["requiredCapability"], Value::Null);
    assert_eq!(inst["status"], "ready");
    assert_eq!(inst["specVersion"], 2);

    // Editing an instruction invalidates an earlier passing acceptance.
    let accepted = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Accepted then edited",
            "maxAttempts": 3,
            "acceptanceCriteria": [{"id": "build", "description": "build passes"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": accepted}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": accepted, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:doc"
        }),
    );
    s.record_acceptance(
        "h",
        AcceptanceReport {
            instruction_id: accepted.clone(),
            artifact_id: "doc".into(),
            version: 1,
            digest: "sha:doc".into(),
            criteria: vec![CriterionResult {
                criterion_id: "build".into(),
                passed: true,
            }],
            evidence: json!({"build": "green"}),
            verified_by: "ci".into(),
        },
    )
    .unwrap();
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": accepted}),
    );
    assert_eq!(v["instruction"]["acceptanceState"], "passed");

    // Updates are rejected while an attempt is running.
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": accepted, "title": "cannot edit while running"}),
    );
    assert!(message.contains("attempt 1 is running"), "{message}");

    // End the attempt with a retry available, then edit the acceptance spec.
    ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": accepted, "attemptToken": token, "error": "transient"}),
    );
    let updated = ok(
        &mut s,
        "h",
        "instructions.update",
        json!({
            "instructionId": accepted,
            "acceptanceCriteria": [
                {"id": "build", "description": "build passes"},
                {"id": "links", "description": "links resolve"}
            ]
        }),
    );
    assert_eq!(updated["instruction"]["specVersion"], 2);
    assert_eq!(updated["instruction"]["acceptanceState"], "stale");

    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": accepted}),
    );
    assert_eq!(claim["attempt"]["attemptNo"], 2);
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": accepted, "attemptToken": token}),
    );
    assert!(message.contains("acceptance is stale"), "{message}");

    // New spec needs verdicts for both criteria.
    let partial = s
        .record_acceptance(
            "h",
            AcceptanceReport {
                instruction_id: accepted.clone(),
                artifact_id: "doc".into(),
                version: 1,
                digest: "sha:doc".into(),
                criteria: vec![CriterionResult {
                    criterion_id: "build".into(),
                    passed: true,
                }],
                evidence: json!({}),
                verified_by: "ci".into(),
            },
        )
        .unwrap();
    assert!(!partial.passed);
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": accepted, "attemptToken": token}),
    );
    assert!(message.contains("acceptance failed"), "{message}");
    s.record_acceptance(
        "h",
        AcceptanceReport {
            instruction_id: accepted.clone(),
            artifact_id: "doc".into(),
            version: 1,
            digest: "sha:doc".into(),
            criteria: vec![
                CriterionResult {
                    criterion_id: "build".into(),
                    passed: true,
                },
                CriterionResult {
                    criterion_id: "links".into(),
                    passed: true,
                },
            ],
            evidence: json!({}),
            verified_by: "ci".into(),
        },
    )
    .unwrap();
    let done = ok(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": accepted, "attemptToken": token}),
    );
    assert_eq!(done["instruction"]["status"], "completed");

    // maxAttempts cannot be lowered to or below attempts already consumed.
    let retrying = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Retry budget edit",
            "maxAttempts": 3,
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": retrying}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": retrying, "attemptToken": token, "error": "once"}),
    );
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": retrying, "maxAttempts": 1}),
    );
    assert!(
        message.contains("must be greater than attempts"),
        "{message}"
    );
    let updated = ok(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": retrying, "maxAttempts": 2}),
    );
    assert_eq!(updated["instruction"]["maxAttempts"], 2);
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": retrying}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let failed = ok(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": retrying, "attemptToken": token, "error": "twice"}),
    );
    assert_eq!(failed["instruction"]["status"], "failed");

    // Terminal instructions cannot be edited.
    let message = err(
        &mut s,
        "h",
        "instructions.update",
        json!({"instructionId": retrying, "title": "too late"}),
    );
    assert!(message.contains("failed"), "{message}");
}

#[test]
fn restart_recovery_interrupts_running_attempts_without_faking_completion() {
    let db = TempDb::new("recovery");
    let id;
    let first_token;
    {
        let mut s = db.open();
        let created = ok(
            &mut s,
            "h",
            "instructions.create",
            json!({
                "title": "Crash prone work",
                "maxAttempts": 2,
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
            }),
        );
        id = created["instruction"]["id"].as_str().unwrap().to_string();
        let claim = ok(
            &mut s,
            "h",
            "instructions.claim",
            json!({"instructionId": id}),
        );
        first_token = claim["attempt"]["token"].as_str().unwrap().to_string();
        ok(
            &mut s,
            "h",
            "instructions.reportArtifact",
            json!({
                "instructionId": id, "attemptToken": first_token,
                "artifactId": "draft", "digest": "sha:draft",
                "contentRef": "file://draft.md"
            }),
        );
        // Drop the scheduler while the attempt is still running.
    }
    {
        let mut s = db.open();
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        let inst = &v["instruction"];
        assert_eq!(inst["status"], "ready");
        assert_eq!(inst["waitingOn"], "machine");
        assert_eq!(inst["reason"], "retryPending");
        assert_eq!(inst["attempts"], 1);
        assert_eq!(inst["attemptsRemaining"], 1);
        assert_eq!(inst["completedAt"], Value::Null);
        assert_eq!(inst["acceptanceState"], "none");
        assert!(
            inst["detail"]
                .as_str()
                .unwrap()
                .contains("interrupted by scheduler restart")
        );
        assert!(
            inst["lastError"]
                .as_str()
                .unwrap()
                .contains("interrupted by scheduler restart")
        );
        // The interrupted token cannot complete or fail after restart.
        let message = err(
            &mut s,
            "h",
            "instructions.complete",
            json!({"instructionId": id, "attemptToken": first_token}),
        );
        assert!(
            message.contains("no running attempt matches token"),
            "{message}"
        );
        let message = err(
            &mut s,
            "h",
            "instructions.failAttempt",
            json!({"instructionId": id, "attemptToken": first_token, "error": "late"}),
        );
        assert!(
            message.contains("no running attempt matches token"),
            "{message}"
        );

        // Retry consumes the second (final) attempt, then crash again.
        let claim = ok(
            &mut s,
            "h",
            "instructions.claim",
            json!({"instructionId": id}),
        );
        assert_eq!(claim["attempt"]["attemptNo"], 2);
    }
    {
        let mut s = db.open();
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": id}),
        );
        let inst = &v["instruction"];
        assert_eq!(inst["status"], "failed");
        assert_eq!(inst["reason"], "retryExhausted");
        assert_eq!(inst["attempts"], 2);
        assert_eq!(inst["attemptsRemaining"], 0);
        assert_eq!(inst["completedAt"], Value::Null);
        assert!(
            inst["detail"]
                .as_str()
                .unwrap()
                .contains("interrupted by scheduler restart")
        );
        let message = err(
            &mut s,
            "h",
            "instructions.claim",
            json!({"instructionId": id}),
        );
        assert!(message.contains("failed"), "{message}");
    }

    // Completed, cancelled, permissions, conditions and acceptances also persist.
    let done;
    let cancelled;
    {
        let mut s = db.open();
        done = run_to_completion(&mut s, "h", "Survives restart", "final", "sha:final");
        cancelled = create_basic(&mut s, "h", "Cancelled before restart");
        ok(
            &mut s,
            "h",
            "instructions.cancel",
            json!({"instructionId": cancelled, "reason": "obsolete"}),
        );
        s.grant_permission("h", "publish").unwrap();
        ok(
            &mut s,
            "h",
            "instructions.resolveCondition",
            json!({"key": "persisted", "outcome": "satisfied"}),
        );
    }
    {
        let mut s = db.open();
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": done}),
        );
        assert_eq!(v["instruction"]["status"], "completed");
        assert_eq!(v["instruction"]["acceptanceState"], "passed");
        assert_eq!(
            v["instruction"]["latestAcceptance"]["verifiedBy"],
            "test-verifier"
        );
        let v = ok(
            &mut s,
            "h",
            "instructions.get",
            json!({"instructionId": cancelled}),
        );
        assert_eq!(v["instruction"]["status"], "cancelled");
        assert_eq!(v["instruction"]["detail"], "obsolete");
        let created = ok(
            &mut s,
            "h",
            "instructions.create",
            json!({
                "title": "Needs persisted permission and condition",
                "requiredCapability": "publish",
                "dependencies": [{"kind": "condition", "key": "persisted"}],
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
            }),
        );
        assert_eq!(created["instruction"]["status"], "ready");
    }
}

#[test]
fn homes_are_isolated_across_all_state() {
    let db = TempDb::new("homes");
    let mut s = db.open();

    let a = ok(
        &mut s,
        "home-a",
        "instructions.create",
        json!({
            "title": "Home A work",
            "requiredCapability": "deploy",
            "dependencies": [{"kind": "condition", "key": "shared"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(a, "instr-1");

    // Cross-home reads and lists do not see home A.
    let message = err(
        &mut s,
        "home-b",
        "instructions.get",
        json!({"instructionId": a}),
    );
    assert!(message.contains("not found"), "{message}");
    let listed = ok(&mut s, "home-b", "instructions.list", json!({}));
    assert_eq!(listed["instructions"], json!([]));

    let b = create_basic(&mut s, "home-b", "Home B work");
    assert_ne!(a, b);
    assert_eq!(b, "instr-2");

    // Conditions are per home: satisfying "shared" in B does not wake A.
    ok(
        &mut s,
        "home-b",
        "instructions.resolveCondition",
        json!({"key": "shared", "outcome": "satisfied"}),
    );
    let v = ok(
        &mut s,
        "home-a",
        "instructions.get",
        json!({"instructionId": a}),
    );
    assert_eq!(v["instruction"]["status"], "waitingMachine");
    ok(
        &mut s,
        "home-a",
        "instructions.resolveCondition",
        json!({"key": "shared", "outcome": "satisfied"}),
    );
    let v = ok(
        &mut s,
        "home-a",
        "instructions.get",
        json!({"instructionId": a}),
    );
    assert_eq!(v["instruction"]["status"], "needsHuman");
    assert_eq!(v["instruction"]["reason"], "permissionRequired");

    // Permission grants are per home.
    s.grant_permission("home-b", "deploy").unwrap();
    let v = ok(
        &mut s,
        "home-a",
        "instructions.get",
        json!({"instructionId": a}),
    );
    assert_eq!(v["instruction"]["status"], "needsHuman");
    s.grant_permission("home-a", "deploy").unwrap();
    let v = ok(
        &mut s,
        "home-a",
        "instructions.get",
        json!({"instructionId": a}),
    );
    assert_eq!(v["instruction"]["status"], "ready");

    // Artifacts with the same id/version but different content coexist per home.
    let prod_a = create_basic(&mut s, "home-a", "Produce A doc");
    let claim = ok(
        &mut s,
        "home-a",
        "instructions.claim",
        json!({"instructionId": prod_a}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "home-a",
        "instructions.reportArtifact",
        json!({
            "instructionId": prod_a, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:a"
        }),
    );
    let prod_b = create_basic(&mut s, "home-b", "Produce B doc");
    let claim = ok(
        &mut s,
        "home-b",
        "instructions.claim",
        json!({"instructionId": prod_b}),
    );
    let token_b = claim["attempt"]["token"].as_str().unwrap().to_string();
    let reported_b = ok(
        &mut s,
        "home-b",
        "instructions.reportArtifact",
        json!({
            "instructionId": prod_b, "attemptToken": token_b,
            "artifactId": "doc", "digest": "sha:b"
        }),
    );
    assert_eq!(reported_b["artifact"]["digest"], "sha:b");

    // Acceptance is home-scoped: home B cannot accept home A's instruction.
    let wrong_home = s
        .record_acceptance(
            "home-b",
            AcceptanceReport {
                instruction_id: prod_a.clone(),
                artifact_id: "doc".into(),
                version: 1,
                digest: "sha:a".into(),
                criteria: vec![CriterionResult {
                    criterion_id: "ok".into(),
                    passed: true,
                }],
                evidence: json!({}),
                verified_by: "verifier".into(),
            },
        )
        .unwrap_err();
    assert!(
        format!("{wrong_home:#}").contains("not found"),
        "{wrong_home:#}"
    );

    // Data references resolve against the caller's home only.
    let consumer_a = ok(
        &mut s,
        "home-a",
        "instructions.create",
        json!({
            "title": "Consume doc",
            "dataRefs": [{"artifactId": "doc", "version": 1}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "home-a",
        "instructions.claim",
        json!({"instructionId": consumer_a}),
    );
    assert_eq!(
        claim["attempt"]["resolvedDataRefs"],
        json!([{"artifactId": "doc", "version": 1, "digest": "sha:a"}])
    );
    let consumer_b = ok(
        &mut s,
        "home-b",
        "instructions.create",
        json!({
            "title": "Consume doc",
            "dataRefs": [{"artifactId": "doc"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let claim = ok(
        &mut s,
        "home-b",
        "instructions.claim",
        json!({"instructionId": consumer_b}),
    );
    assert_eq!(
        claim["attempt"]["resolvedDataRefs"],
        json!([{"artifactId": "doc", "version": 1, "digest": "sha:b"}])
    );

    // Attention never mixes homes.
    let att_a = ok(&mut s, "home-a", "attention.list", json!({}));
    let att_b = ok(&mut s, "home-b", "attention.list", json!({}));
    let ids_a: Vec<&str> = att_a["machine"]
        .as_array()
        .unwrap()
        .iter()
        .chain(att_a["needsHuman"].as_array().unwrap())
        .chain(att_a["settled"].as_array().unwrap())
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert!(ids_a.contains(&a.as_str()));
    assert!(!ids_a.contains(&b.as_str()));
    let ids_b: Vec<&str> = att_b["machine"]
        .as_array()
        .unwrap()
        .iter()
        .chain(att_b["needsHuman"].as_array().unwrap())
        .chain(att_b["settled"].as_array().unwrap())
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert!(ids_b.contains(&b.as_str()));
    assert!(!ids_b.contains(&a.as_str()));
}

#[test]
fn rpc_validates_methods_params_and_artifact_invariants() {
    let db = TempDb::new("validation");
    let mut s = db.open();

    let message = s.rpc("", "instructions.list", json!({})).unwrap_err();
    assert!(format!("{message:#}").contains("workspaceId must not be empty"));
    let message = s.rpc("   ", "attention.list", json!({})).unwrap_err();
    assert!(format!("{message:#}").contains("workspaceId must not be empty"));

    for method in [
        "",
        "instructions.nope",
        "attention.nope",
        "instructions.grantPermission",
        "instructions.recordAcceptance",
        "permissions.grant",
        "grantPermission",
    ] {
        let message = err(&mut s, "h", method, json!({}));
        assert!(message.contains("unknown method"), "{method}: {message}");
    }

    let message = err(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Self dependency",
            "dependencies": [{"kind": "instruction", "instructionId": "instr-1"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    assert!(message.contains("cannot depend on itself"), "{message}");

    let message = err(
        &mut s,
        "h",
        "instructions.create",
        json!({"title": "Missing criteria"}),
    );
    assert!(message.contains("invalid params"), "{message}");
    let message = err(&mut s, "h", "instructions.create", json!([1, 2, 3]));
    assert!(message.contains("invalid params"), "{message}");
    for (params, expected) in [
        (
            json!({"title": "   ", "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "title must not be empty",
        ),
        (
            json!({"title": "x", "acceptanceCriteria": []}),
            "at least one criterion",
        ),
        (
            json!({"title": "x", "acceptanceCriteria": [
                {"id": "ok", "description": "a"}, {"id": "ok", "description": "b"}
            ]}),
            "duplicate acceptance criterion",
        ),
        (
            json!({"title": "x", "maxAttempts": 0,
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "maxAttempts must be >= 1",
        ),
        (
            json!({"title": "x", "dataRefs": [{"artifactId": "a", "version": 0}],
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "must be >= 1",
        ),
        (
            json!({"title": "x", "dataRefs": [{"artifactId": "a"}, {"artifactId": "a"}],
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "duplicate data reference",
        ),
        (
            json!({"title": "x", "dependencies": [{"kind": "condition", "key": ""}],
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "must not be empty",
        ),
        (
            json!({"title": "x", "dependencies": [
                {"kind": "condition", "key": "k"}, {"kind": "condition", "key": "k"}
            ], "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "duplicate dependency",
        ),
        (
            json!({"title": "x", "dependencies": [{"kind": "instruction", "instructionId": "instr-404"}],
                "acceptanceCriteria": [{"id": "ok", "description": "ok"}]}),
            "not found",
        ),
    ] {
        let message = err(&mut s, "h", "instructions.create", params);
        assert!(
            message.contains(expected),
            "expected '{expected}', got: {message}"
        );
    }

    let message = err(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "k", "outcome": "maybe"}),
    );
    assert!(message.contains("invalid params"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "", "outcome": "satisfied"}),
    );
    assert!(message.contains("must not be empty"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": "instr-404"}),
    );
    assert!(message.contains("not found"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": "instr-404"}),
    );
    assert!(message.contains("not found"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.cancel",
        json!({"instructionId": "instr-404"}),
    );
    assert!(message.contains("not found"), "{message}");

    let waiting = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Waiting",
            "dependencies": [{"kind": "condition", "key": "gate"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let message = err(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": waiting}),
    );
    assert!(message.contains("waiting on dependencies"), "{message}");

    let listed = ok(
        &mut s,
        "h",
        "instructions.list",
        json!({"status": "waitingMachine"}),
    );
    assert_eq!(listed["instructions"].as_array().unwrap().len(), 1);
    let listed = ok(&mut s, "h", "instructions.list", json!({"status": "ready"}));
    assert_eq!(listed["instructions"], json!([]));
    let message = err(&mut s, "h", "instructions.list", json!({"status": "bogus"}));
    assert!(message.contains("invalid params"), "{message}");
    let message = err(&mut s, "h", "instructions.list", json!({"limit": 0}));
    assert!(message.contains("limit must be >= 1"), "{message}");
    let message = err(&mut s, "h", "attention.list", json!({"extra": true}));
    assert!(message.contains("invalid params"), "{message}");

    // Artifact reporting invariants.
    let worker = create_basic(&mut s, "h", "Worker");
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": worker}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": "wrong",
            "artifactId": "doc", "digest": "sha:1"
        }),
    );
    assert!(
        message.contains("no running attempt matches token"),
        "{message}"
    );
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": " "
        }),
    );
    assert!(message.contains("digest must not be empty"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:1", "version": 0
        }),
    );
    assert!(message.contains("version must be >= 1"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:1", "version": 3
        }),
    );
    assert!(message.contains("not the next version"), "{message}");
    let first = ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:1", "version": 1
        }),
    );
    assert_eq!(first["artifact"]["version"], 1);
    // Same version + same digest + same instruction is idempotent.
    let replay = ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:1", "version": 1
        }),
    );
    assert_eq!(replay["artifact"]["version"], 1);
    // Same version + different digest is rejected (immutable versions).
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "doc", "digest": "sha:other", "version": 1
        }),
    );
    assert!(
        message.contains("already exists with different content"),
        "{message}"
    );
    // A second output artifact id is rejected.
    let message = err(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": worker, "attemptToken": token,
            "artifactId": "other", "digest": "sha:1"
        }),
    );
    assert!(message.contains("already outputs artifact"), "{message}");

    // Completion without acceptance is rejected; wrong token too.
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": worker, "attemptToken": token}),
    );
    assert!(message.contains("acceptance missing"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": worker, "attemptToken": "wrong"}),
    );
    assert!(
        message.contains("no running attempt matches token"),
        "{message}"
    );
    let message = err(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": worker, "attemptToken": token, "error": " "}),
    );
    assert!(message.contains("error must not be empty"), "{message}");
    let message = err(
        &mut s,
        "h",
        "instructions.failAttempt",
        json!({"instructionId": worker, "attemptToken": "wrong", "error": "boom"}),
    );
    assert!(
        message.contains("no running attempt matches token"),
        "{message}"
    );
}

#[test]
fn completion_rechecks_dependencies_after_claim() {
    let db = TempDb::new("dep-regression");
    let mut s = db.open();
    let created = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Build after gate opens",
            "dependencies": [{"kind": "condition", "key": "gate"}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    let id = created["instruction"]["id"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "gate", "outcome": "satisfied"}),
    );
    let claim = ok(
        &mut s,
        "h",
        "instructions.claim",
        json!({"instructionId": id}),
    );
    let token = claim["attempt"]["token"].as_str().unwrap().to_string();
    ok(
        &mut s,
        "h",
        "instructions.reportArtifact",
        json!({
            "instructionId": id, "attemptToken": token,
            "artifactId": "out", "digest": "sha:out"
        }),
    );
    accept_single(&mut s, "h", &id, "out", 1, "sha:out");

    // The gate is later reported failed (e.g. upstream closed unmerged).
    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "gate", "outcome": "failed", "detail": "closed unmerged"}),
    );
    let message = err(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": id, "attemptToken": token}),
    );
    assert!(message.contains("dependency failed"), "{message}");
    assert!(message.contains("closed unmerged"), "{message}");
    let v = ok(
        &mut s,
        "h",
        "instructions.get",
        json!({"instructionId": id}),
    );
    assert_eq!(v["instruction"]["status"], "running");
    assert_eq!(v["instruction"]["completedAt"], Value::Null);
    // Once the gate is satisfied again the same accepted artifact can complete.
    ok(
        &mut s,
        "h",
        "instructions.resolveCondition",
        json!({"key": "gate", "outcome": "satisfied"}),
    );
    let done = ok(
        &mut s,
        "h",
        "instructions.complete",
        json!({"instructionId": id, "attemptToken": token}),
    );
    assert_eq!(done["instruction"]["status"], "completed");
}

#[test]
fn attention_prioritizes_a_human_decision_that_blocks_more_downstream_work() {
    let db = TempDb::new("blocked-order");
    let mut s = db.open();
    let no_dependents = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Independent approval",
            "requiredCapability": "publish",
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let blocking = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Blocking approval",
            "requiredCapability": "publish",
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    )["instruction"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let _downstream = ok(
        &mut s,
        "h",
        "instructions.create",
        json!({
            "title": "Downstream work",
            "dependencies": [{"kind": "instruction", "instructionId": blocking}],
            "acceptanceCriteria": [{"id": "ok", "description": "ok"}]
        }),
    );
    let attention = ok(&mut s, "h", "attention.list", json!({}));
    let human = attention["needsHuman"].as_array().unwrap();
    assert_eq!(human.len(), 2);
    assert_eq!(human[0]["id"], blocking.as_str());
    assert_eq!(human[1]["id"], no_dependents.as_str());
}

#[test]
fn legacy_homes_consolidate_into_one_scheduler_workspace() {
    let db = TempDb::new("consolidate");
    let mut s = db.open();
    let first = create_basic(&mut s, "home-a", "Primary work");
    let second = create_basic(&mut s, "home-b", "Legacy work");
    s.consolidate_homes("home-a").unwrap();
    let listed = ok(&mut s, "home-a", "instructions.list", json!({}));
    let ids = listed["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(ids.contains(&first.as_str()));
    assert!(ids.contains(&second.as_str()));
    let legacy = ok(&mut s, "home-b", "instructions.list", json!({}));
    assert_eq!(legacy["instructions"], json!([]));
}
