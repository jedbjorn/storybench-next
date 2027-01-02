//! Native desktop with isolated profiles and independent loopback connections.
//! As in server_http, Windows known folders do not follow HOME.
#![cfg(unix)]

use std::{
    fs,
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

const TIMEOUT: Duration = Duration::from_secs(15);

struct Browser {
    http: Client,
    origin: String,
}

impl Browser {
    fn new(origin: &str) -> Result<Self> {
        Ok(Self {
            http: Client::builder().no_proxy().timeout(TIMEOUT).build()?,
            origin: origin.to_owned(),
        })
    }

    fn api(&self, path: &str) -> String {
        format!("{}/api/{path}", self.origin)
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let response = self
            .http
            .get(self.api(path))
            .send()
            .await?
            .error_for_status()?;
        assert_eq!(response.headers()["cache-control"], "no-store");
        Ok(response.json().await?)
    }

    async fn since(&self, cursor: u64) -> Result<Value> {
        let reply = self.get(&format!("changes?since={cursor}")).await?;
        assert_eq!(reply["reset"], false, "{reply}");
        assert!(reply.get("projects").is_none());
        Ok(reply)
    }

    async fn post(&self, path: &str, data: Value) -> Result<Value> {
        Ok(self
            .http
            .post(self.api(path))
            .header("Origin", &self.origin)
            .header("X-Storybench", "1")
            .json(&data)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
}

async fn start(home: &Path) -> Result<(Child, Browser, Browser)> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_storybench"))
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("PATH", home.join("empty-bin"))
        .current_dir(home)
        .args([
            "serve",
            "--port",
            "0",
            "--shutdown-on-stdin-close",
            "--root",
        ])
        .arg(home.join("Library"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let first = timeout(TIMEOUT, lines.next_line())
        .await??
        .context("no startup URL")?;
    let origin = first
        .strip_prefix("Storybench • ")
        .context("unexpected startup")?;
    assert!(origin.starts_with("http://127.0.0.1:"));
    // Let the server finish its startup announcement before closing stdout.
    for _ in 0..2 {
        timeout(TIMEOUT, lines.next_line())
            .await??
            .context("startup interrupted")?;
    }
    Ok((child, Browser::new(origin)?, Browser::new(origin)?))
}

async fn stop(mut child: Child) -> Result<()> {
    drop(child.stdin.take());
    assert!(timeout(TIMEOUT, child.wait()).await??.success());
    Ok(())
}

fn cursor(reply: &Value) -> u64 {
    let n = reply["cursor"].as_u64().unwrap();
    assert!(n < 1 << 53);
    n
}

fn one_change<'a>(reply: &'a Value, id: &str, page: &str) -> &'a Value {
    let changes = reply["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 1, "{reply}");
    let row = &changes[0];
    assert_eq!(row["id"], id);
    assert!(
        row["pages"].as_array().unwrap().contains(&json!(page)),
        "{row}"
    );
    row
}

#[tokio::test]
async fn clients_replay_independently_and_coalesce_page_changes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (child, a, b) = start(temp.path()).await?;
    let baseline = a.get("changes").await?;
    assert_eq!(baseline["reset"], false);
    assert_eq!(baseline["changes"], json!([]));
    assert_eq!(baseline["projects"], json!([]));
    assert_eq!(baseline["referenceVersions"], json!([]));
    let initial = cursor(&baseline);
    assert_eq!(cursor(&b.get("state?project=").await?), initial);

    let project = a
        .post("create", json!({"name":"Birds","template":"walkthrough"}))
        .await?;
    let id = project["id"].as_str().unwrap();
    let state = a.get(&format!("state?project={id}")).await?;
    let after_create = cursor(&state);
    assert!(after_create > initial);
    let creation = b.since(initial).await?;
    assert_eq!(cursor(&creation), after_create);
    assert_eq!(one_change(&creation, id, "home")["removed"], false);
    assert_eq!(a.since(initial).await?, creation);

    let legacy = b.get(&format!("changes?project={id}")).await?;
    assert_eq!(legacy["projects"][0]["id"], id);
    assert_eq!(legacy["postureRevision"], 0);
    assert_eq!(cursor(&legacy), after_create);
    a.post(
        &format!("postures/{id}"),
        json!({
            "action":"add", "revision":0, "topic":"Intro", "decision":"Start with birds"
        }),
    )
    .await?;
    let decisions = b
        .get(&format!("changes?since={after_create}&project={id}"))
        .await?;
    assert_eq!(decisions["postureRevision"], 1);
    one_change(&decisions, id, "direction");
    let after_decision = cursor(&decisions);
    assert_eq!(a.since(after_decision).await?["changes"], json!([]));
    assert_eq!(decisions["running"], json!([]));
    assert!(decisions["presetState"].is_object());

    // Both clients poll the same mutation concurrently. Neither can consume
    // the other's event or turn a second observation into a second revision.
    let update = a
        .post(
            &format!("update/{id}"),
            json!({
                "revision":project["revision"],"patch":{"brief":"A new cut"}
            }),
        )
        .await?;
    let (left, right) = tokio::try_join!(a.since(after_decision), b.since(after_decision))?;
    assert_eq!(left, right);
    let row = one_change(&left, id, "brief");
    assert_eq!(row["revision"], update["revision"]);
    assert!(!row["pages"].as_array().unwrap().contains(&json!("release")));
    let latest = cursor(&left);
    assert!(latest > after_decision);
    // A resumed tab may span several observations of the same production.
    // Return its latest revision once, with the union of affected pages.
    let replay = b.since(after_create).await?;
    let row = one_change(&replay, id, "direction");
    assert!(row["pages"].as_array().unwrap().contains(&json!("brief")));
    assert_eq!(row["revision"], update["revision"]);
    assert_eq!(cursor(&replay), latest);

    stop(child).await
}

#[tokio::test]
async fn baseline_idle_reads_and_invalid_cursors() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (child, a, b) = start(temp.path()).await?;
    for i in 0..12 {
        a.post(
            "create",
            json!({"name":format!("Page {i}"), "template":"walkthrough"}),
        )
        .await?;
    }
    let baseline = a.get("changes").await?;
    assert_eq!(baseline["changes"], json!([]));
    assert_eq!(baseline["reset"], false);
    assert_eq!(baseline["projects"].as_array().unwrap().len(), 12);
    let latest = cursor(&baseline);
    let mut times = Vec::new();
    for _ in 0..21 {
        let start = Instant::now();
        let idle = b.since(latest).await?;
        times.push(start.elapsed());
        assert_eq!(cursor(&idle), latest);
        assert_eq!(idle["changes"], json!([]));
        assert!(idle.get("style").is_none());
    }
    times.sort();
    eprintln!(
        "Warm loopback cursor reads, median {:?}, p95 {:?}",
        times[10], times[19]
    );

    for outside_history in [0_u64, 9_007_199_254_740_991] {
        let reset = a.get(&format!("changes?since={outside_history}")).await?;
        assert_eq!(reset["reset"], true);
        assert_eq!(cursor(&reset), latest);
        assert_eq!(reset["changes"], json!([]));
    }
    for raw in ["", "-1", "1.5", "1e2", "%2B1", "9007199254740992"] {
        let response = b
            .http
            .get(b.api(&format!("changes?since={raw}")))
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{raw}");
    }
    // A separate Store (e.g. stdio MCP) can publish and observe a change
    // before either browser polls. A decisions query must not filter it out.
    let other = storybench_store::Store::new(temp.path().join("Library"))?;
    let projects = &baseline["projects"];
    let id = projects[0]["id"].as_str().unwrap();
    let unrelated = projects[1]["id"].as_str().unwrap();
    other.update(id, &json!({"brief":"From another process"}), "agent", None)?;
    let external = other.changes_since(Some(latest))?;
    other.close();
    let changes = a
        .get(&format!("changes?since={latest}&project={unrelated}"))
        .await?;
    assert_eq!(changes["postureRevision"], 0);
    one_change(&changes, id, "brief");
    assert_eq!(changes["changes"], external["changes"]);
    assert_eq!(cursor(&changes), cursor(&external));
    assert_eq!(cursor(&b.since(latest).await?), cursor(&changes));
    stop(child).await
}

#[tokio::test]
async fn compact_and_full_state_report_the_same_unlinked_reference_totals() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (child, a, b) = start(temp.path()).await?;
    let mut previous = cursor(&a.get("state?project=").await?);
    let dir = temp.path().join("Library/Style references");
    fs::create_dir_all(&dir)?;
    let file = dir.join("orphan.png");
    for (count, bytes) in [(1, 21), (1, 64), (0, 0)] {
        if count == 0 {
            fs::remove_file(&file)?;
        } else {
            fs::write(&file, vec![1; bytes])?;
        }
        let snapshot = a.get("state?project=").await?;
        let full = b.get("state").await?;
        let change = b.since(previous).await?;
        let event = one_change(&change, "", "storage");
        assert_eq!(event["pages"], json!(["storage"]));
        assert_eq!(snapshot["detached"], json!({"files":count, "bytes":bytes}));
        assert_eq!(full["detached"], snapshot["detached"]);
        previous = cursor(&snapshot);
        assert_eq!(cursor(&change), previous);
        assert_eq!(a.since(previous).await?["changes"], json!([]));
    }
    stop(child).await
}

#[tokio::test]
async fn external_edits_survive_other_readers_and_restart() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (child, a, b) = start(temp.path()).await?;
    let project = a
        .post("create", json!({"name":"Beach","template":"walkthrough"}))
        .await?;
    let id = project["id"].as_str().unwrap();
    let folder = temp
        .path()
        .join("Library")
        .join(project["folder"].as_str().unwrap());
    let file = folder.join("Assets").join("notes.txt");
    let before = cursor(&a.get("state?project=").await?);
    fs::write(&file, "first")?;
    let added = b.since(before).await?;
    one_change(&added, id, "assets");
    assert_eq!(a.since(before).await?, added);

    // Same-size atomic replacement while another observer is active.
    let replacement = temp.path().join("replacement.txt");
    fs::write(&replacement, "other")?;
    fs::rename(replacement, &file)?;
    let replaced = a.since(cursor(&added)).await?;
    one_change(&replaced, id, "assets");
    let saved = cursor(&replaced);
    assert!(saved > cursor(&added));
    assert_eq!(b.since(saved).await?["changes"], json!([]));
    stop(child).await?;

    fs::write(&file, "edited while offline")?;
    let (child, a, b) = start(temp.path()).await?;
    let edit = a.since(saved).await?;
    one_change(&edit, id, "assets");
    assert!(cursor(&edit) > saved);
    assert_eq!(b.since(saved).await?, edit);
    assert_eq!(a.since(cursor(&edit)).await?["changes"], json!([]));
    fs::rename(folder, temp.path().join("Removed"))?;
    let removed = b.since(cursor(&edit)).await?;
    assert_eq!(one_change(&removed, id, "home")["removed"], true);
    stop(child).await
}

#[tokio::test]
async fn snapshot_or_its_cursor_always_covers_a_racing_write() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (child, a, b) = start(temp.path()).await?;
    let project = a
        .post("create", json!({"name":"Race","template":"walkthrough"}))
        .await?;
    let id = project["id"].as_str().unwrap();
    let state = format!("state?project={id}");
    let update = format!("update/{id}");
    let mut revision = project["revision"].clone();
    for step in 0..8 {
        let body = json!({"revision":revision,"patch":{"brief":format!("Cut {step}")}});
        let (snapshot, saved) = tokio::try_join!(a.get(&state), b.post(&update, body))?;
        revision = saved["revision"].clone();
        let delta = a.since(cursor(&snapshot)).await?;
        if snapshot["projects"][0]["revision"] != revision {
            assert_eq!(one_change(&delta, id, "brief")["revision"], revision);
        } else {
            assert_eq!(snapshot["projects"][0]["brief"], saved["brief"]);
        }
    }
    stop(child).await
}
