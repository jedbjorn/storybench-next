use std::time::Duration;

use anyhow::{Result, anyhow, ensure};
use base64::{Engine as _, engine::general_purpose};
use reqwest::{Method, Url, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::form_urlencoded::Serializer;
use uuid::Uuid;

use super::http::Http;

const SCOPE: &str =
    "design:meta:read design:content:read design:content:write asset:read asset:write";
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn resource(custom: bool) -> &'static str {
    if custom {
        "https://api.canva.com/connect/v1/mcp"
    } else {
        "https://mcp.canva.com/mcp"
    }
}

pub(super) async fn register(http: &Http, redirect: &str) -> Result<Value> {
    let request = http
        .request(Method::POST, "https://mcp.canva.com/register")?
        .json(&json!({
            "client_name": "Storybench",
            "redirect_uris": [redirect],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "scope": SCOPE
        }));
    let response = response_json(http, request).await?;
    ensure!(
        response["client_id"].is_string()
            && response["redirect_uris"].as_array().is_some_and(|urls| {
                urls.iter().all(|value| {
                    value
                        .as_str()
                        .and_then(|value| Url::parse(value).ok())
                        .is_some_and(|url| {
                            !matches!(url.scheme(), "javascript" | "data" | "vbscript")
                        })
                })
            })
            && response.get("client_secret").is_none_or(Value::is_string)
            && response
                .get("token_endpoint_auth_method")
                .is_none_or(Value::is_string),
        "Invalid Canva client registration."
    );
    Ok(response)
}

pub(super) fn authorize(
    custom: bool,
    client: &Value,
    redirect: &str,
    state: &str,
) -> Result<(Url, String)> {
    let endpoint = if custom {
        "https://www.canva.com/api/oauth/authorize"
    } else {
        "https://mcp.canva.com/authorize"
    };
    let mut url = Url::parse(endpoint)?;
    // Two independently generated UUIDs supply 244 random bits for S256.
    let mut randomness = [0; 32];
    randomness[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    randomness[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let verifier = general_purpose::URL_SAFE_NO_PAD.encode(randomness);
    let challenge = general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let client_id = required_string(client, "client_id")?;
    for (name, value) in [
        ("response_type", "code"),
        ("client_id", client_id),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("redirect_uri", redirect),
        ("state", state),
        ("scope", SCOPE),
        ("resource", resource(custom)),
    ] {
        url.query_pairs_mut().append_pair(name, value);
    }
    Ok((url, verifier))
}

pub(super) async fn exchange(
    http: &Http,
    custom: bool,
    client: &Value,
    code: &str,
    verifier: &str,
    redirect: &str,
) -> Result<Value> {
    token(
        http,
        custom,
        client,
        vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect),
        ],
    )
    .await
}

pub(super) async fn refresh(http: &Http, data: &Value) -> Result<Value> {
    let refresh_token = required_string(&data["tokens"], "refresh_token")?;
    let mut tokens = token(
        http,
        data["custom"] == true,
        &data["clientInformation"],
        vec![
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ],
    )
    .await?;
    if tokens.get("refresh_token").is_none() {
        tokens["refresh_token"] = json!(refresh_token);
    }
    let mut updated = data.clone();
    updated["tokens"] = tokens;
    Ok(updated)
}

async fn token(
    http: &Http,
    custom: bool,
    client: &Value,
    mut fields: Vec<(&str, &str)>,
) -> Result<Value> {
    let endpoint = if custom {
        "https://api.canva.com/auth/v1/oauth/token"
    } else {
        "https://mcp.canva.com/token"
    };
    let client_id = required_string(client, "client_id")?;
    let secret = client["client_secret"].as_str();
    let method = match client["token_endpoint_auth_method"].as_str() {
        Some(method @ ("none" | "client_secret_basic" | "client_secret_post")) => method,
        _ if secret.is_some() => "client_secret_basic",
        _ => "none",
    };
    fields.push(("resource", resource(custom)));
    let mut request = http
        .request(Method::POST, endpoint)?
        .header(header::ACCEPT, "application/json")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    match method {
        "client_secret_basic" => {
            let secret = secret
                .filter(|value| !value.is_empty())
                .ok_or_else(|| anyhow!("Canva client secret missing."))?;
            request = request.basic_auth(client_id, Some(secret));
        }
        "client_secret_post" => {
            fields.push(("client_id", client_id));
            if let Some(secret) = secret.filter(|value| !value.is_empty()) {
                fields.push(("client_secret", secret));
            }
        }
        _ => fields.push(("client_id", client_id)),
    }
    let body = Serializer::new(String::new()).extend_pairs(fields).finish();
    let mut tokens = response_json(http, request.body(body)).await?;
    ensure!(
        tokens["access_token"].is_string()
            && tokens["token_type"].is_string()
            && ["refresh_token", "scope", "id_token"]
                .iter()
                .all(|key| tokens.get(key).is_none_or(Value::is_string)),
        "Invalid Canva token response."
    );
    if let Some(expires) = tokens.get_mut("expires_in")
        && !expires.is_number()
    {
        let seconds = match expires {
            Value::String(value) if !value.trim().is_empty() => value.trim().parse::<f64>()?,
            Value::String(_) | Value::Null | Value::Bool(false) => 0.0,
            Value::Bool(true) => 1.0,
            _ => return Err(anyhow!("Invalid Canva token expiration.")),
        };
        *expires = Value::Number(
            serde_json::Number::from_f64(seconds)
                .ok_or_else(|| anyhow!("Invalid Canva token expiration."))?,
        );
    }
    tokens
        .as_object_mut()
        .expect("token response was validated")
        .retain(|key, _| {
            matches!(
                key.as_str(),
                "access_token"
                    | "token_type"
                    | "refresh_token"
                    | "expires_in"
                    | "scope"
                    | "id_token"
            )
        });
    Ok(tokens)
}

async fn response_json(http: &Http, request: reqwest::RequestBuilder) -> Result<Value> {
    tokio::time::timeout(HTTP_TIMEOUT, async {
        let response = http.send(request).await?;
        ensure!(
            response.status().is_success(),
            "Canva OAuth request failed."
        );
        Ok(response.json().await?)
    })
    .await?
}

fn required_string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| anyhow!("Invalid Canva OAuth response."))
}
