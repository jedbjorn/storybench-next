use std::{fs, path::Path, time::Duration};

use axum::{
    extract::{Request, State},
    http::StatusCode,
};
use tokio::{sync::oneshot, time::timeout};

use super::*;
use crate::server::{Canva, DesktopHost, PreviewHosts, http, test_app};

async fn project(home: &Path) -> Result<(Arc<App>, String, PathBuf)> {
    let store = Store::new(home.join("Library"))?;
    let project = store.create(&json!({"name":"Rushes","projectOnly":true}), "user")?;
    let id = string(&project["id"]).to_owned();
    let folder = store.root.join(string(&project["folder"]));
    let url = "http://127.0.0.1:8080".to_owned();
    let previews = PreviewHosts::start(store.clone(), &url).await?;
    let canva = Canva::with_home(store.clone(), home.to_owned());
    let host = Arc::new(DesktopHost {
        store: store.clone(),
        home: home.to_owned(),
        canva: canva.clone(),
    });
    let app = test_app(store, home.to_owned(), previews, url, canva, host);
    Ok((app, id, folder))
}

async fn read(response: Response) -> Result<Value> {
    let bytes = response.into_body().collect().await?.to_bytes();
    Ok(serde_json::from_slice(&bytes)?)
}

async fn cleanup(app: &Arc<App>, id: &str, item: &Value) -> Result<Response> {
    let body = json!({"action":"clear-cache","selected":[item]});
    let request = Request::post(format!("/api/project-storage/{id}"))
        .header("Host", app.url.strip_prefix("http://").unwrap())
        .header("Origin", &app.url)
        .header("X-Storybench", "1")
        .body(Body::from(body.to_string()))?;
    Ok(http::handle(State(app.clone()), request).await)
}

#[tokio::test]
async fn cleanup_runs_during_selection_but_waits_for_import() -> Result<()> {
    // Keep source paths visible even if the CI runner sets TMPDIR under .cache.
    let mut trial = tempfile::Builder::new();
    trial.prefix("storybench-picker-");
    #[cfg(unix)]
    let temp = trial.tempdir_in("/tmp")?;
    #[cfg(not(unix))]
    let temp = trial.tempdir()?;
    let (app, id, folder) = project(temp.path()).await?;
    let clip = temp.path().join("Take 1.mov");
    fs::write(&clip, "clip")?;
    let raw = folder.join("Source/raw.mp4");
    fs::write(&raw, "raw")?;
    let scan = folder.join(
        ".pipeline/Video/series/content/2026-03-demo/privacy/work/recording/screen-text-raw.json",
    );
    fs::create_dir_all(scan.parent().unwrap())?;
    fs::write(
        &scan,
        json!({
            "video":"raw.mp4","fps":3,"width":1920,"height":1080,"duration":12,
            "ignore":[],"stats":{"sampled":36},"frames":[{"t":0,"words":[]}]
        })
        .to_string(),
    )?;
    let review = app
        .store
        .project_storage(&id, &json!({"action":"review-cache"}))?;
    let item = &review["items"][0]["id"];
    assert!(item.is_string());

    let (opened, waiting) = oneshot::channel();
    let (choose, selected) = oneshot::channel();
    let picker = tokio::spawn(pick_source(
        app.clone(),
        id.clone(),
        json!({"folder":"Day one","paths":[raw]}),
        move || {
            opened.send(()).unwrap();
            Ok(selected.blocking_recv()?)
        },
    ));
    waiting.await?;
    let response = cleanup(&app, &id, item).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(read(response).await?["removed"], 1);
    assert!(!scan.exists());

    // Hold the real workspace transaction so even a tiny import is observable.
    let lock = app.root.join(".storybench/lock.db");
    let (held, acquired) = oneshot::channel();
    let (release, released) = oneshot::channel();
    let transaction = tokio::task::spawn_blocking(move || {
        storybench_core::locked(&lock, || {
            held.send(()).unwrap();
            Ok(released.blocking_recv()?)
        })
    });
    acquired.await?;
    choose.send(vec![clip.clone()]).unwrap();
    timeout(Duration::from_secs(3), async {
        while app.activity.lock().writes == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert!(!picker.is_finished());
    let response = cleanup(&app, &id, item).await?;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        read(response).await?["error"],
        "Wait for agents and file operations to finish before cleanup."
    );
    release.send(()).unwrap();
    transaction.await??;
    let response = picker.await??;
    assert_eq!(app.activity.lock().writes, 1);
    let receipt = read(response).await?;
    assert_eq!(app.activity.lock().writes, 0);
    let target = "Source/Day one/Take 1.mov";
    assert_eq!(receipt["files"][0]["path"], target);
    assert_eq!(receipt["bytes"], 4);
    assert_eq!(fs::read(folder.join(target))?, b"clip");
    assert!(!clip.exists());
    assert!(raw.exists());
    Ok(())
}

#[tokio::test]
async fn cancelled_or_disconnected_picker_never_starts_an_import() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (app, id, _) = project(temp.path()).await?;
    let clip = temp.path().join("Untouched.mov");
    fs::write(&clip, "clip")?;
    let input = json!({"paths":[clip]});
    let response = pick_source(app.clone(), id.clone(), input.clone(), || Ok(vec![])).await?;
    assert_eq!(app.activity.lock().writes, 0);
    assert_eq!(
        read(response).await?,
        json!({"files":[],"skipped":[],"bytes":0})
    );

    let (opened, waiting) = oneshot::channel();
    let (choose, selected) = oneshot::channel();
    let (closed, returned) = oneshot::channel();
    let picker = tokio::spawn(pick_source(app.clone(), id, input, move || {
        opened.send(()).unwrap();
        let paths = selected.blocking_recv()?;
        closed.send(()).unwrap();
        Ok(paths)
    }));
    waiting.await?;
    picker.abort();
    assert!(picker.await.unwrap_err().is_cancelled());
    choose.send(vec![clip.clone()]).unwrap();
    returned.await?;
    assert_eq!(app.activity.lock().writes, 0);
    assert_eq!(fs::read(clip)?, b"clip");
    Ok(())
}
