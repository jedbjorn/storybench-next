use std::sync::Arc;

use anyhow::Result;
use axum::{
    Json,
    body::Body,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use storybench_chat::Chat;
use storybench_core::{error, status as error_status};

use super::{Write, uploads};

#[derive(Deserialize, Serialize)]
struct KeyList {
    keys: Vec<KeyMetadata>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyMetadata {
    provider: String,
    base_url: String,
}

fn metadata(value: Value) -> Result<Response> {
    let keys = serde_json::from_value::<KeyList>(value)
        .map_err(|_| error(500, "Could not read managed OpenCode keys."))?;
    Ok(Json(keys).into_response())
}

pub(super) async fn status(chat: &Chat) -> Result<Response> {
    let value = chat
        .opencode_keys(json!({}))
        .await
        .map_err(|err| error(error_status(&err), "Could not read managed OpenCode keys."))?;
    metadata(value)
}

pub(super) async fn mutation_data(body: Body) -> Result<Value> {
    let data = uploads::data(body).await.map_err(|err| {
        if error_status(&err) == 413 {
            error(413, "Request too large")
        } else {
            error(400, "Invalid managed OpenCode key request.")
        }
    })?;
    if !data.as_object().is_some_and(|fields| !fields.is_empty()) {
        return Err(error(400, "Invalid managed OpenCode key request."));
    }
    Ok(data)
}

pub(super) async fn update(write: Arc<Write>, data: Value) -> Result<Response> {
    const FAILURE: &str = "Could not update managed OpenCode keys.";
    // Keep counting the vault operation if the HTTP request is dropped.
    let value = tokio::spawn(async move { write.0.chat.opencode_keys(data).await })
        .await
        .map_err(|_| error(500, FAILURE))?
        .map_err(|err| error(error_status(&err), FAILURE))?;
    metadata(value)
}

#[cfg(test)]
mod tests {
    use std::{fs, net::Ipv4Addr, path::Path, time::Duration};

    use axum::{
        body::Bytes,
        extract::{Request, State},
    };
    use reqwest::{Client, Response as HttpResponse, StatusCode};
    use storybench_store::Store;
    use tokio::{
        net::TcpListener,
        sync::oneshot,
        time::{sleep, timeout},
    };
    use tokio_util::task::AbortOnDropHandle;

    use super::*;
    use crate::server::{
        App, Canva, DesktopHost, PreviewHosts, desktop_router, http, listen, test_app,
    };

    const ROUTE: &str = "/api/opencode/keys";
    const FIRST: &str = "fixture-opencode-key-initial-4bd0";
    const ROTATED: &str = "fixture-opencode-key-rotated-8af1";
    const OTHER: &str = "fixture-opencode-key-other-ce29";

    struct Desktop {
        app: Arc<App>,
        listener: AbortOnDropHandle<Result<()>>,
    }

    impl Desktop {
        async fn start(home: &Path, library: &Path) -> Result<Self> {
            let store = Store::new(library)?;
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let url = format!("http://{}", listener.local_addr()?);
            let previews = PreviewHosts::start(store.clone(), &url).await?;
            let canva = Canva::with_home(store.clone(), home.to_owned());
            let host = Arc::new(DesktopHost {
                store: store.clone(),
                home: home.to_owned(),
                canva: canva.clone(),
            });
            let app = test_app(store, home.to_owned(), previews, url, canva, host);
            let listener = AbortOnDropHandle::new(tokio::spawn(listen(
                listener,
                desktop_router(app.clone()),
                app.shutdown.clone(),
            )));
            Ok(Self { app, listener })
        }

        fn url(&self) -> String {
            format!("{}{ROUTE}", self.app.url)
        }

        fn post(&self, client: &Client) -> reqwest::RequestBuilder {
            client
                .post(self.url())
                .header("Origin", &self.app.url)
                .header("X-Storybench", "1")
        }

        async fn close(self) -> Result<()> {
            self.app.shutdown.cancel();
            timeout(Duration::from_secs(5), self.listener).await???;
            self.app.chat.close();
            self.app.previews.close();
            self.app.store.close();
            Ok(())
        }
    }

    fn no_plaintext(bytes: &[u8]) {
        for key in [FIRST, ROTATED, OTHER] {
            assert!(memchr::memmem::find(bytes, key.as_bytes()).is_none());
        }
    }

    fn check_files(path: &Path) -> Result<()> {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                check_files(&entry.path())?;
            } else if file_type.is_file() {
                no_plaintext(&fs::read(entry.path())?);
            }
        }
        Ok(())
    }

    async fn read(response: HttpResponse, expected: StatusCode) -> Result<Value> {
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = response.bytes().await?;
        no_plaintext(&bytes);
        Ok(serde_json::from_slice(&bytes)?)
    }

    #[tokio::test]
    async fn managed_keys_lifecycle_on_loopback() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().join("Desktop home");
        fs::create_dir(&home)?;
        let desktop = Desktop::start(&home, &temp.path().join("First library")).await?;
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        let empty = json!({"keys":[]});

        assert_eq!(
            read(client.get(desktop.url()).send().await?, StatusCode::OK).await?,
            empty
        );
        assert!(fs::read_dir(&home)?.next().is_none());

        let ollama = json!({"provider":"ollama-cloud","baseUrl":"https://ollama.com/v1"});
        let openai = json!({"provider":"openai","baseUrl":"https://api.openai.com/v1"});
        let save = |metadata: &Value, key| {
            let mut input = metadata.clone();
            input["key"] = json!(key);
            desktop.post(&client).json(&input).send()
        };
        let listed = json!({"keys":[ollama]});
        assert_eq!(
            read(save(&ollama, FIRST).await?, StatusCode::OK).await?,
            listed
        );
        let vault_file = home.join(".local/state/storybench-next/opencode-keys-v1.json");
        let first_record = fs::read(&vault_file)?;
        assert_eq!(serde_json::from_slice::<Value>(&first_record)?["sealed"], 1);
        check_files(temp.path())?;
        assert_eq!(
            read(save(&ollama, ROTATED).await?, StatusCode::OK).await?,
            listed
        );
        assert!(fs::read(&vault_file)? != first_record);
        let both = json!({"keys":[ollama,openai]});
        assert_eq!(
            read(save(&openai, OTHER).await?, StatusCode::OK).await?,
            both
        );
        check_files(temp.path())?;

        let bad_url = format!("https://{ROTATED}@example.invalid/v1");
        let invalid = [
            desktop
                .post(&client)
                .body(format!("{{\"key\":\"{OTHER}\",")),
            desktop
                .post(&client)
                .json(&json!({"provider":"openai","baseUrl":bad_url,"key":ROTATED})),
            client
                .post(format!("{}?provider=openai&remove=true", desktop.url()))
                .header("X-Storybench", "1"),
        ];
        for request in invalid {
            assert!(
                read(request.send().await?, StatusCode::BAD_REQUEST).await?["error"].is_string()
            );
        }
        assert_eq!(
            read(client.get(desktop.url()).send().await?, StatusCode::OK).await?,
            both
        );
        desktop.close().await?;

        let other_home = temp.path().join("Other desktop home");
        fs::create_dir(&other_home)?;
        let other = Desktop::start(&other_home, &temp.path().join("First library")).await?;
        assert_eq!(
            read(client.get(other.url()).send().await?, StatusCode::OK).await?,
            empty
        );
        assert!(fs::read_dir(&other_home)?.next().is_none());
        other.close().await?;

        // Opening a different library under the same desktop home sees the same keys.
        let desktop = Desktop::start(&home, &temp.path().join("Second library")).await?;
        assert_eq!(
            read(client.get(desktop.url()).send().await?, StatusCode::OK).await?,
            both
        );
        let remaining = json!({"keys":[openai]});
        for (provider, expected) in [
            ("ollama-cloud", &remaining),
            ("openai", &empty),
            ("openai", &empty),
        ] {
            let response = client
                .post(desktop.url())
                .header("X-Storybench", "1")
                .json(&json!({"provider":provider,"remove":true}))
                .send()
                .await?;
            assert_eq!(read(response, StatusCode::OK).await?, *expected);
        }
        assert_eq!(
            read(client.get(desktop.url()).send().await?, StatusCode::OK).await?,
            empty
        );
        desktop.close().await?;
        assert!(!vault_file.exists());
        check_files(temp.path())?;
        Ok(())
    }

    #[tokio::test]
    async fn key_rotation_stays_active_after_request_cancellation() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().join("Desktop home");
        fs::create_dir(&home)?;
        let desktop = Desktop::start(&home, &temp.path().join("Library")).await?;
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        let base_url = "https://api.openai.com/v1";
        let save = |key| json!({"provider":"openai","baseUrl":base_url,"key":key});
        let listed = json!({"keys":[{"provider":"openai","baseUrl":base_url}]});
        let response = desktop.post(&client).json(&save(FIRST)).send().await?;
        assert_eq!(read(response, StatusCode::OK).await?, listed);
        let state = home.join(".local/state/storybench-next");
        let vault_file = state.join("opencode-keys-v1.json");
        let original = fs::read(&vault_file)?;

        // Hold the real vault transaction to keep the rotation in flight.
        let (held, acquired) = oneshot::channel();
        let (release, released) = oneshot::channel();
        let transaction = tokio::task::spawn_blocking(move || {
            storybench_core::locked(&state.join("opencode-keys.lock"), || {
                held.send(()).unwrap();
                Ok(released.blocking_recv()?)
            })
        });
        acquired.await?;

        let (send_body, body) = oneshot::channel::<Bytes>();
        let request = Request::post(ROUTE)
            .header("Host", desktop.app.url.strip_prefix("http://").unwrap())
            .header("Origin", &desktop.app.url)
            .header("X-Storybench", "1")
            .body(Body::from_stream(futures_util::stream::once(body)))?;
        let app = &desktop.app;
        let mut response = Box::pin(http::handle(State(app.clone()), request));
        assert!(futures_util::poll!(&mut response).is_pending());
        assert_eq!(app.activity.lock().writes, 0);

        send_body
            .send(Bytes::from(save(ROTATED).to_string()))
            .unwrap();
        assert!(futures_util::poll!(&mut response).is_pending());
        assert_eq!(app.activity.lock().writes, 1);
        drop(response);

        // GET stays list-only while a disconnected POST still owns its write.
        let response = client
            .get(desktop.url())
            .query(&[("provider", "openai"), ("remove", "true")])
            .send()
            .await?;
        assert_eq!(read(response, StatusCode::OK).await?, listed);
        assert_eq!(app.activity.lock().writes, 1);
        assert_eq!(fs::read(&vault_file)?, original);

        release.send(()).unwrap();
        transaction.await??;
        timeout(Duration::from_secs(3), async {
            while app.activity.lock().writes != 0 {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;
        assert_ne!(fs::read(&vault_file)?, original);
        assert_eq!(
            read(client.get(desktop.url()).send().await?, StatusCode::OK).await?,
            listed
        );
        desktop.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn metadata_projection_keeps_only_public_fields() -> Result<()> {
        let response = metadata(json!({"keys":[{
            "provider":"ollama-cloud",
            "baseUrl":"https://ollama.com/v1",
            "key":FIRST,
            "models":["test-model"]
        }],"internal":OTHER}))?;
        let bytes = axum::body::to_bytes(response.into_body(), 1024).await?;
        no_plaintext(&bytes);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes)?,
            json!({"keys":[{
                "provider":"ollama-cloud","baseUrl":"https://ollama.com/v1"
            }]})
        );
        Ok(())
    }
}
