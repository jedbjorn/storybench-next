use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read},
};
use storybench_store::Store;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use super::*;

async fn invoke(store: &Store, id: &str, mode: &str, op: &str, parameters: Value) -> Result<Value> {
    workspace_admin_with_cancel(
        store,
        id,
        mode,
        &json!({"operation": op, "parameters": parameters}),
        CancellationToken::new(),
    )
    .await
}

fn fixture() -> (TempDir, Store, Value, Value) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = store
        .create(
            &json!({"name":"Garden","projectOnly":true,"brief":"For beginners"}),
            "user",
        )
        .unwrap();
    let output = store
        .create_output(
            text(&parent["id"]),
            &json!({"name":"Basil","mode":"video"}),
            "user",
        )
        .unwrap();
    (dir, store, parent, output)
}

#[tokio::test]
async fn admin_scope_schemas_and_batch_receipts_match_legacy() {
    let (_dir, store, parent, output) = fixture();
    let id = text(&parent["id"]);
    let production = text(&output["id"]);
    let local = workspace_admin_schema(production, "video");
    assert_eq!(array(&local["properties"]["operation"]["enum"]).len(), 6);
    let schema = workspace_admin_with_cancel(
        &store,
        production,
        "video",
        &json!({"operation":"ingest"}),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    let items = &schema["inputSchema"]["properties"]["items"]["items"];
    assert_eq!(items["properties"]["productionId"]["default"], production);
    assert_eq!(items["required"], json!(["source"]));
    assert!(
        workspace_admin_with_cancel(
            &store,
            id,
            "project",
            &json!({"operation":"create_project"}),
            CancellationToken::new(),
        )
        .await
        .is_err()
    );

    let project = invoke(&store, id, "project", "project", json!({}))
        .await
        .unwrap();
    assert_eq!(project["brief"], "For beginners");
    let created = invoke(
        &store,
        id,
        "project",
        "create_productions",
        json!({"items":[
            {"name":"Basil","mode":"video"},
            {"name":" Mint ","mode":"slides"},
            {"name":"Copied","mode":"video","sourceId":production,"brief":"Override"},
        ]}),
    )
    .await
    .unwrap();
    assert_eq!(created["failed"], 2);
    assert_eq!(created["items"][1]["name"], "Mint");
    assert_eq!(
        created["items"][2]["error"],
        "A copy uses the original template and brief."
    );

    let outside = invoke(
        &store,
        "library",
        "library",
        "create_project",
        json!({"name":"Private"}),
    )
    .await
    .unwrap();
    assert!(
        invoke(
            &store,
            id,
            "project",
            "project",
            json!({"projectId":outside["projectId"]})
        )
        .await
        .is_err()
    );
    let rows = invoke(&store, id, "project", "discover", json!({"limit":1}))
        .await
        .unwrap();
    assert_eq!(rows["total"], 3);
    assert_eq!(rows["nextOffset"], 1);
    let edit = invoke(
        &store,
        production,
        "video",
        "edit_production",
        json!({"revision":output["revision"],"archived":true}),
    )
    .await
    .unwrap();
    assert_eq!(edit["archived"], true);
    assert_eq!(
        invoke(&store, id, "project", "discover", json!({}))
            .await
            .unwrap()["total"],
        2
    );
    assert_eq!(
        invoke(
            &store,
            id,
            "project",
            "discover",
            json!({"includeArchived":true})
        )
        .await
        .unwrap()["total"],
        3
    );
    assert!(
        invoke(
            &store,
            production,
            "video",
            "edit_production",
            json!({"revision":edit["revision"],"retired":true})
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn admin_cancelled_batch_leaves_productions_unchanged() {
    let (_dir, store, parent, _) = fixture();
    let id = text(&parent["id"]);
    let before = store.get(id).unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = workspace_admin_with_cancel(
        &store,
        id,
        "project",
        &json!({"operation":"create_productions","parameters":{"items":[{"name":"Mint","mode":"slides"}]}}),
        cancel,
    )
    .await
    .unwrap_err();
    assert_eq!(storybench_core::status(&err), 499);
    assert_eq!(store.get(id).unwrap()["outputIds"], before["outputIds"]);
}

#[test]
fn style_context_versions_sorted_global_entries() {
    let (_dir, store, _, output) = fixture();
    store
        .configure(
            &json!({"style":{"voice":"Direct","audience":"Gardeners"}}),
            "user",
            None,
        )
        .unwrap();
    let response = project_context(
        &store,
        &json!({"projectId":output["id"],"scope":"style"}),
        true,
    )
    .unwrap();
    // Legacy version() hashes JSON.stringify(Object.entries(style).sort()).
    assert_eq!(response["globalVersion"], "1ff798455d3e85c23d5a");
}

#[tokio::test]
async fn admin_inbox_stage_import_duplicate_and_purge_by_scope() {
    let (dir, store, parent, output) = fixture();
    let scope = text(&parent["id"]);
    let key = text(&output["id"]);
    let staged = stage_inbox(&store, scope, "Basil.txt", "same contents".as_bytes()).unwrap();
    let unrelated = stage_inbox(&store, "library", "Different.txt", "more".as_bytes()).unwrap();
    assert_eq!(staged["size"], 13);
    assert_eq!(
        invoke(&store, key, "video", "inbox", json!({}))
            .await
            .unwrap()["total"],
        0
    );
    assert_eq!(
        invoke(&store, scope, "project", "inbox", json!({}))
            .await
            .unwrap()["items"],
        json!([staged])
    );
    let rows = json!({"items":[{"id":staged["id"],"productionId":key,"kind":"asset"},
        {"id":staged["id"],"productionId":key,"kind":"source"},
        {"id":unrelated["id"],"productionId":key,"kind":"asset"}]});
    let result = invoke(&store, scope, "project", "import_files", rows)
        .await
        .unwrap();
    assert_eq!(result["imported"], 1);
    assert_eq!(result["duplicates"], 1);
    assert_eq!(result["failed"], 1);
    assert_eq!(result["items"][0]["fileId"], result["items"][1]["fileId"]);
    assert_eq!(
        result["items"][2]["error"],
        "Upload unavailable. Select the file again."
    );
    let imported = store
        .path(key, text(&result["items"][0]["fileId"]))
        .unwrap();
    assert_eq!(fs::read(imported).unwrap(), b"same contents");

    purge_inbox(&store, &[scope.into()]).unwrap();
    assert_eq!(
        invoke(&store, scope, "project", "inbox", json!({}))
            .await
            .unwrap()["total"],
        0
    );
    assert_eq!(
        invoke(&store, "library", "library", "inbox", json!({}))
            .await
            .unwrap()["items"],
        json!([unrelated])
    );
    assert_eq!(
        fs::read_dir(dir.path().join(".storybench/inbox"))
            .unwrap()
            .count(),
        2
    );
}

#[test]
fn admin_inbox_interrupted_uploads_leave_no_partial_receipt() {
    struct Broken(bool);
    impl Read for Broken {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.0 {
                Err(io::Error::other("stream ended early"))
            } else {
                self.0 = true;
                buf[0] = 3;
                Ok(1)
            }
        }
    }
    let (dir, store, _, _) = fixture();
    assert!(stage_inbox(&store, "library", "image.png", Broken(false)).is_err());
    assert_eq!(
        fs::read_dir(dir.path().join(".storybench/inbox"))
            .unwrap()
            .count(),
        0
    );
}

#[tokio::test]
async fn admin_story_proposals_append_options_without_replacing_story() {
    let (_dir, store, parent, _) = fixture();
    let id = text(&parent["id"]);
    let deck = store
        .create_output(id, &json!({"name":"Slides","mode":"slides"}), "user")
        .unwrap();
    let key = text(&deck["id"]);
    let story = invoke(
        &store,
        id,
        "project",
        "production",
        json!({"productionId":key,"scope":"story"}),
    )
    .await
    .unwrap();
    let document = |title| {
        format!(
            "# {title}\n## TLDR Summary\nA tiny guide.\n## Open\nShow the garden.\n## Beats\n- Show a pot.\n- Pick a seed.\n## Close\nPlant it.\n## Why this arc\nThe path is clear.\n"
        )
    };
    let proposal = invoke(
        &store,
        id,
        "project",
        "propose",
        json!({"productionId":key,
        "baseRevision":story["baseRevision"],"documents":[document("Garden"),document("Seed")]}),
    )
    .await
    .unwrap();
    assert_eq!(proposal["options"], json!(["Garden", "Seed"]));
    let after = invoke(
        &store,
        id,
        "project",
        "production",
        json!({"productionId":key,"scope":"story"}),
    )
    .await
    .unwrap();
    assert_eq!(story["items"], after["items"]);
    assert_eq!(
        after["baseRevision"].as_u64(),
        Some(story["baseRevision"].as_u64().unwrap() + 1)
    );
}

#[tokio::test]
async fn admin_release_page_and_batch_edit_reuse_store_receipts() {
    let (_dir, store, parent, output) = fixture();
    let id = text(&parent["id"]);
    let key = text(&output["id"]);
    let release = store
        .add_file(
            key,
            &json!({"kind":"release","mode":"video","name":"Basil.mp4"}),
            &b"film"[..],
            "user",
        )
        .unwrap();
    let initial = invoke(&store, id, "project", "releases", json!({"limit":1}))
        .await
        .unwrap();
    assert_eq!(initial["total"], 1);
    let row = &initial["items"][0];
    assert_eq!(row["productionId"], key);
    assert_eq!(row["fileId"], release["id"]);
    assert_eq!(
        row["missing"],
        json!(["titles", "description", "thumbnailIds"])
    );

    let inputs = json!({"revision":row["revision"],"items":[{"fileId":release["id"],"format":"short",
        "titles":["Basil for a window","Planting basil","Basil in a pot"],"description":"A short demo."}]});
    let result = invoke(&store, key, "video", "edit_releases", inputs.clone())
        .await
        .unwrap();
    assert_eq!(result["updated"], 1);
    assert_eq!(result["items"][0]["format"], "short");
    assert_eq!(result["items"][0]["missing"], json!(["thumbnailIds"]));
    assert!(
        invoke(&store, key, "video", "edit_releases", inputs)
            .await
            .is_err()
    );
    let after = invoke(&store, key, "video", "releases", json!({}))
        .await
        .unwrap();
    assert_eq!(after["projectId"], id);
    assert_eq!(after["productionId"], key);
    assert_eq!(after["items"], result["items"]);
}

#[tokio::test]
async fn admin_ingest_reports_unavailable_files_and_preflight_validation() {
    let (_dir, store, parent, output) = fixture();
    let id = text(&parent["id"]);
    let key = text(&output["id"]);
    let result = invoke(
        &store,
        id,
        "project",
        "ingest",
        json!({"items":[
            {"productionId":key,"source":"Source/Absent.mp4"},
            {"productionId":key,"source":"Source/Another.mp4"}
        ]}),
    )
    .await
    .unwrap();
    assert_eq!(result["failed"], 2);
    assert_eq!(result["items"][0]["index"], 0);
    assert_eq!(result["items"][1]["index"], 1);
    assert!(
        invoke(
            &store,
            id,
            "project",
            "ingest",
            json!({"items":[
                {"productionId":key,"source":"../Absent.mp4"}
            ]})
        )
        .await
        .is_err()
    );
}
