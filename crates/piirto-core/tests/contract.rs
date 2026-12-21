use piirto_core::*;
use serde_json::{Value, from_slice, from_str, from_value, json, to_value, to_vec};

const SEED: &str = include_str!("../../../fixtures/seed.json");
const SNAPSHOT: &str = include_str!("../../../fixtures/snapshot.json");
const MOVE: &str = include_str!("../../../fixtures/move.json");
const RENAME: &str = include_str!("../../../fixtures/rename.json");
const AGENT: &str = include_str!("../../../fixtures/agent.json");

fn human(id: &str) -> Actor {
    Actor {
        id: id.into(),
        kind: ActorKind::Human,
    }
}

fn agent() -> Actor {
    Actor {
        id: "planner".into(),
        kind: ActorKind::Agent,
    }
}

fn batch(body: &str) -> Batch {
    from_str(body).unwrap()
}

fn seeded() -> Board {
    let mut board = Board::default();
    board.apply(human("ada"), batch(SEED)).unwrap();
    board
}

fn edit(base: u64, operations: Vec<Operation>) -> Batch {
    Batch {
        base_revision: base,
        request_id: format!("edit-{base}"),
        operations,
    }
}

fn patch(id: &str, patch: Patch) -> Operation {
    Operation::Patch {
        id: id.into(),
        patch,
    }
}

fn delete(id: &str) -> Operation {
    Operation::Delete { id: id.into() }
}

fn endpoints(from: &str, to: &str) -> Endpoints {
    Endpoints {
        from: from.into(),
        to: to.into(),
    }
}

fn rejected(board: &mut Board, actor: Actor, batch: Batch, code: ErrorCode) -> EditError {
    let before = board.snapshot().clone();
    let saved = board.save().unwrap();
    let error = board.apply(actor, batch).unwrap_err();
    assert_eq!(error.code, code, "{error}");
    assert_eq!(error.revision, before.revision);
    assert_eq!(board.snapshot(), &before);
    assert_eq!(board.save().unwrap(), saved);
    error
}

#[test]
fn stale_agent_rename_and_new_arrow_preserve_bobs_move_as_one_attributed_change() {
    let mut board = seeded();
    board.apply(human("bob"), batch(MOVE)).unwrap();
    let result = board.apply(agent(), batch(AGENT)).unwrap();
    let expected: Value = from_str(include_str!("../../../fixtures/accepted.json")).unwrap();
    assert_eq!(to_value(&result).unwrap(), expected);
    assert_eq!(board.last_change(), Some(result.change));

    let snapshot = board.snapshot();
    assert_eq!(snapshot.revision, 3);
    assert_eq!(snapshot.objects.len(), 6);
    let Some(Object::Rectangle {
        position, label, ..
    }) = snapshot.get("api")
    else {
        panic!()
    };
    assert_eq!(*position, Point { x: 120., y: 140. });
    assert_eq!(label, "Public API");
    for id in ["db", "cache"] {
        let Some(Object::Arrow {
            endpoints: link, ..
        }) = snapshot.get(&format!("api-{id}"))
        else {
            panic!()
        };
        assert_eq!(*link, endpoints("api", id));
        assert!(matches!(snapshot.get(id), Some(Object::Rectangle { .. })));
    }
}

#[test]
fn competing_rename_has_actionable_conflict_and_no_partial_changes() {
    let mut board = seeded();
    board.apply(human("bob"), batch(RENAME)).unwrap();
    let error = rejected(&mut board, agent(), batch(AGENT), ErrorCode::Conflict);
    let expected: Value = from_str(include_str!("../../../fixtures/conflict.json")).unwrap();
    assert_eq!(to_value(&error).unwrap(), expected);
    assert!(board.snapshot().get("cache").is_none());

    // A later unrelated change must not obscure the conflicting revision.
    board.apply(human("ada"), batch(MOVE)).unwrap();
    let mut late_conflict = batch(AGENT);
    late_conflict.operations.rotate_left(1);
    let error = rejected(&mut board, agent(), late_conflict, ErrorCode::Conflict);
    assert_eq!(error.operation_index, Some(2));
    assert_eq!(error.changed_at, Some(2));
    assert_eq!(error.revision, 3);
}

#[test]
fn restoring_the_old_label_does_not_erase_the_conflict() {
    let mut board = seeded();
    board.apply(human("bob"), batch(RENAME)).unwrap();
    let undo = patch("api", Patch::Label("API".into()));
    board.apply(human("bob"), edit(2, vec![undo])).unwrap();
    let error = rejected(&mut board, agent(), batch(AGENT), ErrorCode::Conflict);
    assert_eq!(error.field, Some(Field::Label));
    assert_eq!(error.changed_at, Some(3));
}

#[test]
fn bad_final_operation_rolls_back_objects_versions_and_request_id() {
    let mut board = seeded();
    let mut bad = batch(AGENT);
    bad.operations.pop();
    bad.operations.push(Operation::Create {
        object: Object::Arrow {
            id: "api-cache".into(),
            endpoints: endpoints("api", "missing"),
        },
    });
    let error = rejected(&mut board, agent(), bad, ErrorCode::InvalidReference);
    assert_eq!(error.operation_index, Some(2));
    assert_eq!(error.object_id.as_deref(), Some("api-cache"));
    assert!(error.message.contains("missing"));
    assert_eq!(
        board.apply(agent(), batch(AGENT)).unwrap().change.revision,
        2
    );
}

#[test]
fn retry_after_other_edits_and_restart_returns_original_receipt_once() {
    let mut board = seeded();
    let receipt = board.apply(agent(), batch(AGENT)).unwrap().change;
    board.apply(human("bob"), batch(MOVE)).unwrap();
    let saved = board.save().unwrap();
    let mut recovered = Board::restore(&saved).unwrap();
    for instance in [&mut board, &mut recovered] {
        let replay = instance.apply(agent(), batch(AGENT)).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.change, receipt);
        assert_eq!(instance.last_change().unwrap().actor, human("bob"));
        assert_eq!(instance.save().unwrap(), saved);
        assert_eq!(instance.snapshot().revision, 3);

        let mut different = batch(AGENT);
        different.base_revision = 3;
        rejected(instance, agent(), different, ErrorCode::RequestIdReused);
        rejected(instance, human("ada"), batch(RENAME), ErrorCode::Conflict);
        // Request IDs are local to a host-supplied actor.
        let mut rename = batch(RENAME);
        rename.base_revision = 3;
        rename.request_id = receipt.request_id.clone();
        assert!(!instance.apply(human("bob"), rename).unwrap().replayed);
    }
    assert_eq!(recovered.snapshot(), board.snapshot());
}

#[test]
fn delete_cascades_both_directions_and_retires_all_ids_across_restart() {
    let mut board = seeded();
    let mut add = batch(AGENT);
    add.operations[2] = Operation::Create {
        object: Object::Arrow {
            id: "cache-api".into(),
            endpoints: endpoints("cache", "api"),
        },
    };
    board.apply(agent(), add).unwrap();
    board
        .apply(human("ada"), edit(2, vec![delete("api")]))
        .unwrap();
    let mut board = Board::restore(&board.save().unwrap()).unwrap();
    let ids: Vec<_> = board.snapshot().objects.iter().map(Object::id).collect();
    assert_eq!(ids, ["db", "underline", "cache"]);
    for index in [0, 2] {
        let create = batch(SEED).operations[index].clone();
        rejected(
            &mut board,
            human("ada"),
            edit(3, vec![create]),
            ErrorCode::IdTaken,
        );
    }
    rejected(&mut board, human("bob"), batch(MOVE), ErrorCode::Conflict);
    rejected(
        &mut board,
        human("bob"),
        edit(3, vec![delete("api")]),
        ErrorCode::UnknownObject,
    );
}

#[test]
fn failed_delete_batch_leaves_attached_arrows_and_their_versions_intact() {
    let mut board = seeded();
    let bad = edit(1, vec![delete("api"), delete("missing")]);
    let error = rejected(&mut board, human("ada"), bad, ErrorCode::UnknownObject);
    assert_eq!(error.operation_index, Some(1));
    let reverse = patch("api-db", Patch::Endpoints(endpoints("db", "api")));
    board.apply(human("ada"), edit(1, vec![reverse])).unwrap();
    board.apply(human("bob"), batch(MOVE)).unwrap();
}

#[test]
fn writes_after_a_direct_or_cascaded_delete_overlap_in_the_same_batch() {
    let mut board = seeded();
    for (id, second) in [
        ("api-db", delete("api-db")),
        ("api", delete("api")),
        ("api", patch("api", Patch::Label("Gateway".into()))),
        (
            "api-db",
            patch("api-db", Patch::Endpoints(endpoints("db", "api"))),
        ),
    ] {
        let batch = edit(1, vec![delete("api"), second]);
        let error = rejected(&mut board, human("ada"), batch, ErrorCode::InvalidPatch);
        assert_eq!(error.operation_index, Some(1));
        assert_eq!(error.object_id.as_deref(), Some(id));
        assert!(error.message.contains("overlapping writes"));
    }
}

#[test]
fn stale_delete_protects_the_target_and_any_new_or_edited_arrows() {
    let mut board = seeded();
    board.apply(human("bob"), batch(MOVE)).unwrap();
    let delete_api = edit(1, vec![delete("api")]);
    let error = rejected(&mut board, human("ada"), delete_api, ErrorCode::Conflict);
    assert_eq!(error.object_id.as_deref(), Some("api"));

    let mut add = batch(AGENT);
    add.operations.remove(0);
    board.apply(agent(), add).unwrap();
    let error = rejected(
        &mut board,
        human("ada"),
        edit(2, vec![delete("api")]),
        ErrorCode::Conflict,
    );
    assert_eq!(error.object_id.as_deref(), Some("api-cache"));

    let retarget = patch("api-db", Patch::Endpoints(endpoints("cache", "db")));
    board.apply(human("bob"), edit(3, vec![retarget])).unwrap();
    let error = rejected(
        &mut board,
        human("ada"),
        edit(3, vec![delete("db")]),
        ErrorCode::Conflict,
    );
    assert_eq!(error.object_id.as_deref(), Some("api-db"));
    board
        .apply(human("ada"), edit(4, vec![delete("api-db")]))
        .unwrap();
    assert!(board.snapshot().get("db").is_some());
    assert!(board.snapshot().get("cache").is_some());
}

#[test]
fn validate_arrow_endpoints_on_create_and_patch() {
    let mut board = seeded();
    for target in ["missing", "underline", "api-db", "api"] {
        let bad = patch("api-db", Patch::Endpoints(endpoints("api", target)));
        rejected(
            &mut board,
            agent(),
            edit(1, vec![bad]),
            ErrorCode::InvalidReference,
        );
    }
    let mut reversed = batch(AGENT);
    reversed.operations.swap(1, 2);
    rejected(&mut board, agent(), reversed, ErrorCode::InvalidReference);
    board.apply(agent(), batch(AGENT)).unwrap();
    let unseen = patch("api-db", Patch::Endpoints(endpoints("api", "cache")));
    let error = rejected(
        &mut board,
        human("bob"),
        edit(1, vec![unseen]),
        ErrorCode::Conflict,
    );
    assert_eq!(error.object_id.as_deref(), Some("cache"));
}

#[test]
fn arrow_create_and_retarget_report_the_concurrent_endpoint_deletion_after_restart() {
    let mut board = seeded();
    board.apply(agent(), batch(AGENT)).unwrap();
    board
        .apply(human("ada"), edit(2, vec![delete("cache")]))
        .unwrap();
    board.apply(human("bob"), batch(MOVE)).unwrap();
    let mut board = Board::restore(&board.save().unwrap()).unwrap();

    for operation in [
        Operation::Create {
            object: Object::Arrow {
                id: "cache-db".into(),
                endpoints: endpoints("cache", "db"),
            },
        },
        patch("api-db", Patch::Endpoints(endpoints("api", "cache"))),
    ] {
        let error = rejected(
            &mut board,
            agent(),
            edit(2, vec![operation]),
            ErrorCode::Conflict,
        );
        assert_eq!(error.object_id.as_deref(), Some("cache"));
        assert_eq!(error.changed_at, Some(3));
        assert_eq!(error.field, None);
    }
}

#[test]
fn deleted_endpoints_must_have_been_valid_rectangles_at_the_base_to_conflict() {
    let mut board = seeded();
    board.apply(agent(), batch(AGENT)).unwrap();
    board
        .apply(
            human("ada"),
            edit(2, vec![delete("cache"), delete("underline")]),
        )
        .unwrap();
    board.apply(human("bob"), batch(MOVE)).unwrap();
    for (base, from, to) in [
        (4, "api", "cache"),     // deleted before the read
        (3, "api", "cache"),     // deleted at the base revision
        (1, "api", "cache"),     // created and deleted after the read
        (2, "api", "underline"), // deleted stroke
        (2, "api", "api-cache"), // cascaded arrow
        (2, "cache", "cache"),   // self-loop
    ] {
        let retarget = patch("api-db", Patch::Endpoints(endpoints(from, to)));
        let error = rejected(
            &mut board,
            agent(),
            edit(base, vec![retarget]),
            ErrorCode::InvalidReference,
        );
        assert_eq!(error.object_id.as_deref(), Some("api-db"));
        assert_eq!(error.changed_at, None);
    }

    let blank = Operation::Create {
        object: Object::Arrow {
            id: " ".into(),
            endpoints: endpoints("api", "cache"),
        },
    };
    rejected(
        &mut board,
        agent(),
        edit(2, vec![blank]),
        ErrorCode::InvalidId,
    );
}

#[test]
fn geometry_validation_includes_native_non_finite_and_degenerate_inputs() {
    let mut board = seeded();
    let point = Point { x: -2., y: 5. };
    for invalid in [
        patch(
            "api",
            Patch::Size(Size {
                width: 0.,
                height: 1.,
            }),
        ),
        patch(
            "api",
            Patch::Size(Size {
                width: 2.,
                height: -1.,
            }),
        ),
        patch("api", Patch::Position(Point { x: f64::NAN, y: 1. })),
        patch("underline", Patch::Points(vec![])),
        patch("underline", Patch::Points(vec![point.clone()])),
        patch(
            "underline",
            Patch::Points(vec![point.clone(), point.clone()]),
        ),
        patch(
            "underline",
            Patch::Points(vec![
                point.clone(),
                Point {
                    x: 0.,
                    y: f64::INFINITY,
                },
            ]),
        ),
    ] {
        rejected(
            &mut board,
            agent(),
            edit(1, vec![invalid]),
            ErrorCode::InvalidGeometry,
        );
    }
    let mut invalid = batch(SEED);
    if let Operation::Create {
        object: Object::Rectangle { size, .. },
    } = &mut invalid.operations[0]
    {
        size.height = f64::NEG_INFINITY;
    }
    rejected(
        &mut Board::default(),
        agent(),
        invalid,
        ErrorCode::InvalidGeometry,
    );
}

#[test]
fn distinct_fields_can_share_a_batch_but_overlapping_or_mistyped_writes_fail() {
    let mut board = seeded();
    let rename = patch("api", Patch::Label("Gateway".into()));
    for operations in [
        vec![rename.clone(), rename.clone()],
        vec![rename.clone(), delete("api")],
        vec![patch("underline", Patch::Label("ink".into()))],
    ] {
        rejected(
            &mut board,
            agent(),
            edit(1, operations),
            ErrorCode::InvalidPatch,
        );
    }
    let resize = patch(
        "api",
        Patch::Size(Size {
            width: 180.,
            height: 90.,
        }),
    );
    let ink = patch(
        "underline",
        Patch::Points(vec![Point { x: -5., y: 10. }, Point { x: 0., y: 0. }]),
    );
    board
        .apply(agent(), edit(1, vec![rename, resize.clone(), ink]))
        .unwrap();
    let error = rejected(
        &mut board,
        human("ada"),
        edit(1, vec![resize]),
        ErrorCode::Conflict,
    );
    assert_eq!(error.field, Some(Field::Size));
    board.apply(human("bob"), batch(MOVE)).unwrap();
}

#[test]
fn blank_patch_and_delete_ids_are_invalid_even_in_a_stale_batch() {
    let mut board = seeded();
    for operation in [patch(" ", Patch::Label("Gateway".into())), delete("")] {
        let error = rejected(
            &mut board,
            agent(),
            edit(0, vec![operation]),
            ErrorCode::InvalidId,
        );
        assert_eq!(error.operation_index, Some(0));
        assert!(error.object_id.unwrap().trim().is_empty());
    }
}

#[test]
fn malformed_batches_and_untrusted_actor_fields_are_rejected() {
    let mut board = seeded();
    rejected(&mut board, human(" "), batch(MOVE), ErrorCode::InvalidId);
    rejected(&mut board, agent(), edit(1, vec![]), ErrorCode::EmptyBatch);
    rejected(
        &mut board,
        agent(),
        edit(2, vec![delete("db")]),
        ErrorCode::FutureRevision,
    );
    let mut blank = batch(MOVE);
    blank.request_id.clear();
    rejected(&mut board, agent(), blank, ErrorCode::InvalidId);
    let mut duplicate = batch(SEED);
    duplicate.request_id = "duplicate".into();
    rejected(&mut board, agent(), duplicate, ErrorCode::IdTaken);

    for path in [
        "",
        "/operations/0",
        "/operations/0/patch",
        "/operations/0/patch/value",
    ] {
        let mut body: Value = from_str(MOVE).unwrap();
        body.pointer_mut(path).unwrap()["actor"] = json!({"kind": "human", "id": "ada"});
        assert!(from_value::<Batch>(body).is_err(), "{path}");
    }
    let mut body: Value = from_str(SEED).unwrap();
    body["operations"][0]["object"]["actor"] = json!("ada");
    assert!(from_value::<Batch>(body).is_err());
}

#[test]
fn json_requires_named_objects_and_string_patch_fields() {
    for (fixture, path, invalid) in [
        (MOVE, "", json!(["r", 1, [{"op": "delete", "id": "api"}]])),
        (MOVE, "/operations/0", json!(["delete", "api"])),
        (MOVE, "/operations/0/patch", json!(["label", "Gateway"])),
        (MOVE, "/operations/0/patch/field", json!({"position": null})),
        (MOVE, "/operations/0/patch/value", json!([10, 20])),
        (SEED, "/operations/0/object", json!(["stroke", "ink", []])),
        (SEED, "/operations/0/object/position", json!([10, 20])),
        (SEED, "/operations/0/object/size", json!([10, 20])),
        (SEED, "/operations/2/object/endpoints", json!(["api", "db"])),
        (SEED, "/operations/3/object/points/0", json!([10, 20])),
    ] {
        let mut body: Value = from_str(fixture).unwrap();
        *body.pointer_mut(path).unwrap() = invalid;
        assert!(
            from_slice::<Batch>(&to_vec(&body).unwrap()).is_err(),
            "{body}"
        );
    }
    assert!(from_str::<Snapshot>("[1,0,[]]").is_err());
    let mut snapshot: Value = from_str(SNAPSHOT).unwrap();
    snapshot["objects"][2] = json!(["arrow", "api-db", {"from":"api","to":"db"}]);
    assert!(from_value::<Snapshot>(snapshot).is_err());

    let duplicate = r#"{"requestId":"a","requestId":"b","baseRevision":0,"operations":[]}"#;
    assert!(from_str::<Batch>(duplicate).is_err());
}

#[test]
fn every_patch_shape_round_trips_in_the_journal() {
    let mut board = seeded();
    let patches = vec![
        patch("api", Patch::Label("Gateway".into())),
        patch("api", Patch::Position(Point { x: -5.5, y: 0.125 })),
        patch(
            "db",
            Patch::Size(Size {
                width: 100.,
                height: 45.,
            }),
        ),
        patch("api-db", Patch::Endpoints(endpoints("db", "api"))),
        patch(
            "underline",
            Patch::Points(vec![Point { x: -1., y: 3. }, Point { x: 0., y: 3. }]),
        ),
    ];
    let batch = edit(1, patches);
    board.apply(agent(), batch.clone()).unwrap();
    let mut restored = Board::restore(&board.save().unwrap()).unwrap();
    assert_eq!(restored.snapshot(), board.snapshot());
    assert!(restored.apply(agent(), batch).unwrap().replayed);
}

#[test]
fn snapshot_fixtures_round_trip_and_corrupt_snapshots_fail_to_load() {
    let mut board = seeded();
    let expected: Snapshot = from_str(SNAPSHOT).unwrap();
    assert_eq!(board.snapshot(), &expected);
    board.apply(agent(), batch(AGENT)).unwrap();
    for snapshot in [&Snapshot::default(), &expected, board.snapshot()] {
        let encoded = to_vec(snapshot).unwrap();
        assert_eq!(&from_slice::<Snapshot>(&encoded).unwrap(), snapshot);
    }

    for (path, invalid) in [
        ("/version", json!(2)),
        ("/revision", json!(0)),
        ("/revision", json!(9007199254740992_u64)),
        ("/objects/0/id", json!(" ")),
        ("/objects/1/id", json!("api")),
        ("/objects/1/size/height", json!(-1)),
        ("/objects/2/endpoints/from", json!("missing")),
        ("/objects/3/points", json!([])),
    ] {
        let mut value: Value = from_str(SNAPSHOT).unwrap();
        *value.pointer_mut(path).unwrap() = invalid;
        assert!(from_value::<Snapshot>(value).is_err(), "{path}");
    }
}

#[test]
fn journal_recovery_validates_every_edit() {
    assert!(Board::restore(b"[1,[]]").is_err());
    let mut journal: Value = from_slice(&seeded().save().unwrap()).unwrap();
    let mut positional = journal.clone();
    positional["edits"][0]["actor"] = json!(["ada", "human"]);
    assert!(Board::restore(&to_vec(&positional).unwrap()).is_err());
    journal["version"] = json!(2);
    assert!(Board::restore(&to_vec(&journal).unwrap()).is_err());
    journal["version"] = json!(1);
    let duplicate = journal["edits"][0].clone();
    journal["edits"].as_array_mut().unwrap().push(duplicate);
    assert!(Board::restore(&to_vec(&journal).unwrap()).is_err());
    journal["edits"][1]["batch"] = json!({"requestId":"oops","baseRevision":1,"operations":[]});
    assert!(Board::restore(&to_vec(&journal).unwrap()).is_err());
}
