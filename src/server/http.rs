use std::sync::Arc;

use anyhow::Result;
use axum::{
    Json,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, Uri, header, request::Parts},
    response::{Html, IntoResponse, Response},
};
use serde_json::{Value, json};
use storybench_core::{error, status};

use super::{App, get, post, uploads};
use crate::tailnet::ClientOrigin;

#[derive(Debug)]
pub(super) struct Route {
    pub area: String,
    pub op: String,
    pub id: String,
    pub part: String,
    pub query: Vec<(String, String)>,
    pub client_origin: Option<ClientOrigin>,
}

impl Route {
    fn new(uri: &Uri, client_origin: Option<ClientOrigin>) -> Self {
        let mut path = uri.path().split('/').skip(1);
        let mut next = || path.next().unwrap_or_default().to_owned();
        Self {
            area: next(),
            op: next(),
            id: next(),
            part: next(),
            client_origin,
            query: url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                .into_owned()
                .collect(),
        }
    }

    pub fn param(&self, key: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn value(&self, key: &str) -> &str {
        self.param(key).unwrap_or_default()
    }

    pub fn fields(&self) -> Value {
        Value::Object(
            self.query
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                .collect(),
        )
    }

    // OAuth uses URLSearchParams.get (first), unlike the uploads' Object.fromEntries.
    fn callback_fields(self) -> Value {
        let mut fields = serde_json::Map::new();
        for (key, value) in self.query {
            fields.entry(key).or_insert(Value::String(value));
        }
        Value::Object(fields)
    }

    pub fn scope(&self) -> Option<&str> {
        (!self.id.is_empty()).then_some(self.id.as_str())
    }
}

pub(super) fn check(ok: bool, code: u16, message: &str) -> Result<()> {
    if !ok {
        return Err(error(code, message));
    }
    Ok(())
}

pub(super) fn json(value: Value) -> Response {
    Json(value).into_response()
}

fn single<'a>(headers: &'a HeaderMap, key: &str) -> Result<&'a str> {
    let mut values = headers.get_all(key).iter();
    let Some(value) = values.next() else {
        return Ok("");
    };
    check(values.next().is_none(), 403, "Local use only")?;
    value.to_str().map_err(|_| error(403, "Local use only"))
}

pub(super) async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    let callback = req.method() == Method::GET && req.uri().path() == "/oauth/callback";
    let (mut parts, mut body) = req.into_parts();
    let route = Route::new(&parts.uri, parts.extensions.remove());
    let form = parts.method == Method::POST
        && route.area == "api"
        && matches!(route.op.as_str(), "html-folder" | "style-profile");
    let mut response = match dispatch(app.clone(), parts, route, &mut body, callback).await {
        Ok(response) => response,
        Err(err) => {
            if form {
                uploads::discard_rejected_form(body);
            }
            let code = StatusCode::from_u16(status(&err)).unwrap_or(StatusCode::BAD_REQUEST);
            (code, Json(json!({"error":err.to_string()}))).into_response()
        }
    };
    let headers = response.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert("x-dns-prefetch-control", "off".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    if callback {
        headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    }
    // send_file supplies its own sandbox policy for user content.
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert_with(|| format!(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; frame-src {} {}",
        app.previews.deck_origin,app.previews.html_origin
    ).parse().unwrap());
    response
}

async fn dispatch(
    app: Arc<App>,
    parts: Parts,
    route: Route,
    body: &mut Body,
    callback: bool,
) -> Result<Response> {
    let headers = &parts.headers;
    check(
        Some(single(headers, "host")?) == app.url.strip_prefix("http://"),
        403,
        "Local use only",
    )?;
    if callback {
        // Once the one-use state is consumed, only Canva owns cancellation.
        // Dropping the browser's response must not drop the exchange.
        let canva = app.canva.clone();
        let fields = route.callback_fields();
        tokio::spawn(async move { canva.callback(&fields).await }).await??;
        return Ok(Html(r##"<!doctype html><meta http-equiv="refresh" content="0;url=/#agents/setup"><title>Storybench</title><a href="/#agents/setup">Return to MCP setup</a>"##).into_response());
    }
    let origin = single(headers, "origin")?;
    let site = single(headers, "sec-fetch-site")?;
    let local = origin == app.url;
    check(
        (origin.is_empty() || local) && matches!(site, "" | "same-origin" | "none"),
        403,
        "Local use only",
    )?;
    match parts.method {
        Method::POST => {
            check(
                route.area == "api" && single(headers, "x-storybench")? == "1",
                403,
                "Expected Storybench request",
            )?;
            post::handle(
                app,
                route,
                local,
                site.is_empty() && origin.is_empty(),
                headers,
                body,
            )
            .await
        }
        Method::GET | Method::HEAD => {
            get::handle(
                app,
                route,
                parts.uri.path(),
                headers,
                parts.method == Method::HEAD,
            )
            .await
        }
        _ => Err(error(405, "Invalid method")),
    }
}

pub(super) fn bytes(kind: &'static str, bytes: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, kind)], Body::from(bytes)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canva_callback_keeps_first_decoded_values_including_empty_ones() {
        let uri =
            "/oauth/callback?state=a%2Bb&st%61te=c&code=&code=ignored&error=one+two&error=other"
                .parse()
                .unwrap();
        assert_eq!(
            Route::new(&uri, None).callback_fields(),
            json!({"state":"a+b","code":"","error":"one two"})
        );
    }

    #[test]
    fn query_semantics_keep_zip_ids_and_browser_upload_fields() {
        let uri =
            "/api/add/project?id=1&id=2&name=Draft+%231.mp4&name=Fr%C3%A8re%20%232.mp4&download"
                .parse()
                .unwrap();
        let route = Route::new(&uri, None);
        assert_eq!(route.scope(), Some("project"));
        assert_eq!(route.param("download"), Some(""));
        assert_eq!(route.param("missing"), None);
        assert_eq!(route.value("name"), "Draft #1.mp4");
        assert_eq!(route.fields()["name"], "Frère #2.mp4");
        assert_eq!(route.query.iter().filter(|(k, _)| k == "id").count(), 2);
    }
}
