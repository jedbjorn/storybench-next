//! Cursor reads are independent. The Store observes both native writes and
//! external file edits and records them before reading the library journal.
use anyhow::Result;
use serde_json::{Value, json};
use storybench_core::error;

use super::{App, get::merge, http::Route};
use crate::postures::read_postures;

fn cursor(raw: &str) -> Result<u64> {
    const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
    raw.parse::<u64>()
        .ok()
        .filter(|&n| n <= MAX_SAFE_INTEGER && raw.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| error(400, "Invalid changes cursor"))
}

pub(super) fn read(app: &App, route: &Route) -> Result<Value> {
    let since = route.param("since").map(cursor).transpose()?;
    let mut result = app.store.changes_since(since)?;
    if since.is_none() {
        // Older consumers compare complete revision lists. Read the baseline
        // first so a racing edit can still be replayed from this response.
        merge(&mut result, app.store.changes()?);
    }

    // Chat and decisions can change without advancing a project manifest.
    let id = route.value("project");
    if !id.is_empty() {
        result["postureRevision"] = app
            .store
            .project_folder(id)
            .and_then(|folder| read_postures(&folder, id, &json!({})))
            .map(|p| p["revision"].clone())
            .unwrap_or_default();
    }
    result["presetState"] = app.chat.preset_state();
    merge(&mut result, app.chat.activity());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{server, tailnet::ClientOrigin};
    use axum::Extension;
    use storybench_store::Store;
    use storybench_video::frame::PreviewHosts;
    use tokio::{net::TcpListener, task::JoinSet};

    #[tokio::test]
    async fn forwarded_ui_shares_the_desktop_cursor() -> Result<()> {
        let home = tempfile::tempdir()?;
        let store = Store::new(home.path().join("Library"))?;
        let local = TcpListener::bind("127.0.0.1:0").await?;
        let forwarded = TcpListener::bind("127.0.0.1:0").await?;
        let host = local.local_addr()?.to_string();
        let desktop = format!("http://{host}");
        let client = format!("http://{}", forwarded.local_addr()?);
        let previews = PreviewHosts::start(store.clone(), &desktop).await?;
        let router = server::tailnet_test_router(
            store.clone(),
            home.path().to_owned(),
            previews,
            desktop.clone(),
        );
        // The relay supplies ClientOrigin and rewrites Host to the desktop.
        let remote = router
            .clone()
            .layer(Extension(ClientOrigin(client.clone())));
        let mut tasks = JoinSet::new();
        tasks.spawn(axum::serve(local, router).into_future());
        tasks.spawn(axum::serve(forwarded, remote).into_future());
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(10))
            .build()?;
        let read = |url: String| async {
            http.get(url)
                .header("host", &host)
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await
        };
        let state = read(format!("{client}/api/state?project=")).await?;
        let query = format!("/api/changes?since={}", state["cursor"]);
        store.configure(&json!({"policy":{"workDays":3}}), "user", None)?;
        let local = read(format!("{desktop}{query}")).await?;
        let remote = read(format!("{client}{query}")).await?;
        assert_eq!(local, remote);
        assert_eq!(remote["changes"][0]["id"], "");
        assert!(
            remote["changes"][0]["pages"]
                .as_array()
                .unwrap()
                .contains(&json!("storage"))
        );
        tasks.shutdown().await;
        store.close();
        Ok(())
    }
}
