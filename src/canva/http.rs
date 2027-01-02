use std::sync::Arc;

use anyhow::{Result, anyhow};
use reqwest::{Client, Method, RequestBuilder, Response, Url};

#[cfg(test)]
type Fixture = Arc<
    dyn Fn(reqwest::Request) -> futures_util::future::BoxFuture<'static, Result<Response>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub(super) struct Http {
    client: Arc<OnceClient>,
    #[cfg(test)]
    fixture: Option<Fixture>,
}

type OnceClient = std::sync::OnceLock<Result<Client, reqwest::Error>>;

impl Default for Http {
    fn default() -> Self {
        Self {
            client: Arc::new(OnceClient::new()),
            #[cfg(test)]
            fixture: None,
        }
    }
}

impl Http {
    #[cfg(test)]
    pub(super) fn fixture(handler: Fixture) -> Self {
        Self {
            fixture: Some(handler),
            ..Self::default()
        }
    }

    pub(super) fn request(
        &self,
        method: Method,
        url: impl reqwest::IntoUrl,
    ) -> Result<RequestBuilder> {
        let client = self
            .client
            .get_or_init(|| {
                Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
            })
            .as_ref()
            .map_err(|_| anyhow!("Could not start the Canva HTTP client."))?;
        Ok(client.request(method, url))
    }

    pub(super) async fn send(&self, request: RequestBuilder) -> Result<Response> {
        #[cfg(test)]
        if let Some(handler) = &self.fixture {
            return handler(request.build()?).await;
        }
        Ok(request.send().await?)
    }
}

pub(super) fn https_host(url: &Url, host: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}
