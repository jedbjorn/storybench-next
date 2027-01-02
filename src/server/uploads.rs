//! Single-file requests use a streaming reader. Only JSON and browser forms
//! have bounded in-memory bodies, with the original limits for each endpoint.
use std::io::{self, Read};

use anyhow::Result;
use axum::{
    body::{Body, Bytes, HttpBody},
    http::{HeaderMap, header},
};
use futures_util::{StreamExt, TryStreamExt};
use memchr::memmem;
use serde_json::{Value, json};
use storybench_core::error;
use tokio_util::io::{StreamReader, SyncIoBridge};

const MIB: usize = 1 << 20;

pub(super) fn reader(body: Body) -> impl Read + Send {
    let chunks = body.into_data_stream().map_err(io::Error::other);
    SyncIoBridge::new(StreamReader::new(chunks))
}

pub(super) async fn data(body: Body) -> Result<Value> {
    let mut bytes = Vec::new();
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk?;
        if bytes.len() + chunk.len() > 4 * MIB {
            return Err(error(413, "Request too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

pub(super) struct Field {
    pub key: String,
    pub filename: Option<String>,
    pub bytes: Bytes,
}

// Dropping an unread HTTP/1 body can make Hyper close the socket while the
// browser is still writing. Send the original rejection immediately and
// discard only this request's frames, without retaining a stalled upload.
pub(super) fn discard_rejected_form(body: Body) {
    if body.is_end_stream() {
        return;
    }
    tokio::spawn(async move {
        let mut chunks = body.into_data_stream();
        let idle = std::time::Duration::from_secs(5);
        while let Ok(Some(Ok(_))) = tokio::time::timeout(idle, chunks.next()).await {}
    });
}

pub(super) async fn form(headers: &HeaderMap, body: &mut Body, html: bool) -> Result<Vec<Field>> {
    let (limit, choose, large) = if html {
        (
            128 * MIB,
            "Choose an HTML folder.",
            "For large folders, copy the folder into Assets on disk and choose Refresh.",
        )
    } else {
        (
            64 * MIB,
            "Choose style screenshots.",
            "Save fewer screenshots at once.",
        )
    };
    let kind = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !kind
        .get(..20)
        .is_some_and(|s| s.eq_ignore_ascii_case("multipart/form-data;"))
    {
        return Err(error(400, choose));
    }
    let size = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    if !size.is_some_and(|n| n <= limit) {
        return Err(error(413, large));
    }
    let mime = kind.parse::<mime::Mime>()?;
    let boundary = mime
        .get_param("boundary")
        .map(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)?;
    let bytes = axum::body::to_bytes(std::mem::take(body), limit)
        .await
        .map_err(|_| error(413, large))?;
    parse(bytes, boundary)
}

fn invalid() -> anyhow::Error {
    error(400, "Invalid multipart form data")
}

// The file name on the HTML-folder wire is a relative path. Preserve the
// complete UTF-8 value including slashes and semicolons for Store validation.
fn disposition(headers: &str) -> Result<(String, Option<String>)> {
    let mut rest = headers
        .split("\r\n")
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("content-disposition"))
        .ok_or_else(invalid)?
        .1
        .trim();
    let (kind, params) = rest.split_once(';').ok_or_else(invalid)?;
    if !kind.trim().eq_ignore_ascii_case("form-data") {
        return Err(invalid());
    }
    rest = params.trim();
    let mut key = None;
    let mut filename = None;
    while !rest.is_empty() {
        let (param, tail) = rest.split_once('=').ok_or_else(invalid)?;
        let tail = tail.trim_start();
        let (value, next) = if let Some(quoted) = tail.strip_prefix('"') {
            let (value, suffix) = quoted.split_once('"').ok_or_else(invalid)?;
            (value, suffix.trim_start())
        } else {
            tail.split_at(tail.find(';').unwrap_or(tail.len()))
        };
        match param.trim().to_ascii_lowercase().as_str() {
            "name" => key = Some(value.to_owned()),
            "filename" => filename = Some(value.to_owned()),
            _ => (),
        }
        if next.is_empty() {
            break;
        }
        rest = next.strip_prefix(';').ok_or_else(invalid)?.trim();
    }
    Ok((key.ok_or_else(invalid)?, filename))
}

fn parse(mut body: Bytes, boundary: &str) -> Result<Vec<Field>> {
    let delimiter = format!("\r\n--{boundary}");
    let marker = delimiter.as_bytes();
    if !body.starts_with(&marker[2..]) {
        return Err(invalid());
    }
    body = body.slice(marker.len() - 2..);
    let mut fields = Vec::new();
    let finder = memmem::Finder::new(marker);
    while !body.starts_with(b"--") {
        if !body.starts_with(b"\r\n") {
            return Err(invalid());
        }
        body = body.slice(2..);
        let end = memmem::find(&body, b"\r\n\r\n").ok_or_else(invalid)?;
        let (key, filename) = disposition(std::str::from_utf8(&body[..end])?)?;
        body = body.slice(end + 4..);
        let length = finder
            .find_iter(&body)
            .find(|i| {
                let tail = &body[*i + marker.len()..];
                tail.starts_with(b"--") || tail.starts_with(b"\r\n")
            })
            .ok_or_else(invalid)?;
        fields.push(Field {
            key,
            filename,
            bytes: body.slice(..length),
        });
        body = body.slice(length + marker.len()..);
    }
    Ok(fields)
}

#[cfg(test)]
mod tests {
    use super::*;
    use storybench_core::status;

    #[tokio::test]
    async fn browser_forms_keep_paths_and_binary_bytes() {
        let wire = b"--Aa\r\nContent-Disposition: form-data; name=\"files\"; filename=\"Map #1/\xc3\xa9; x.htm\"\r\nContent-Type: text/html\r\n\r\n\x00\xff\r\n--Aax\r\n--Aa\r\nContent-Disposition: form-data; name=\"profile\"\r\n\r\n{}\r\n--Aa--\r\n";
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            "multipart/form-data; boundary=\"Aa\"".parse().unwrap(),
        );
        headers.insert(header::CONTENT_LENGTH, wire.len().into());
        let fields = form(&headers, &mut Body::from(wire.as_slice()), true)
            .await
            .unwrap();
        assert_eq!(fields.len(), 2);
        assert_eq!(fields[0].key, "files");
        assert_eq!(fields[0].filename.as_deref(), Some("Map #1/é; x.htm"));
        assert_eq!(fields[0].bytes.as_ref(), b"\x00\xff\r\n--Aax");
        assert_eq!(&fields[1].bytes[..], b"{}");
        assert!(fields[1].filename.is_none());
        assert!(parse(Bytes::copy_from_slice(&wire[..wire.len() - 8]), "Aa").is_err());
    }

    #[tokio::test]
    async fn only_forms_need_a_length() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            "multipart/form-data; boundary=z".parse().unwrap(),
        );
        for html in [false, true] {
            let err = form(&headers, &mut Body::empty(), html)
                .await
                .err()
                .unwrap();
            assert_eq!(status(&err), 413);
            let mut large = headers.clone();
            large.insert(
                header::CONTENT_LENGTH,
                (((if html { 128 } else { 64 }) * MIB) + 1).into(),
            );
            let err = form(&large, &mut Body::empty(), html).await.err().unwrap();
            assert_eq!(status(&err), 413);
        }
        assert_eq!(data(Body::empty()).await.unwrap(), json!({}));
        let mut bytes = vec![b' '; 4 * MIB];
        bytes[0] = b'1';
        assert_eq!(data(Body::from(bytes.clone())).await.unwrap(), 1);
        bytes.push(b' ');
        assert_eq!(status(&data(Body::from(bytes)).await.unwrap_err()), 413);
    }

    #[tokio::test]
    async fn unbounded_reader_streams_and_propagates_disconnect() {
        let chunk = Bytes::from(vec![1; MIB]);
        let stream =
            futures_util::stream::iter((0..130).map(move |_| Ok::<_, io::Error>(chunk.clone())));
        let mut source = reader(Body::from_stream(stream));
        let size = tokio::task::spawn_blocking(move || io::copy(&mut source, &mut io::sink()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(size, 130 * MIB as u64);
        let mut source = reader(Body::from_stream(futures_util::stream::iter([
            Ok(Bytes::from_static(b"partial")),
            Err(io::Error::other("disconnected")),
        ])));
        let result = tokio::task::spawn_blocking(move || io::copy(&mut source, &mut io::sink()))
            .await
            .unwrap();
        assert!(result.is_err());
    }
}
