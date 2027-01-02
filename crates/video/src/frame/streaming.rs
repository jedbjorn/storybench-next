use std::fmt::Write as _;
use std::io::SeekFrom;
use std::path::Path;

use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use storybench_core::{Result, error};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use super::extension;

fn mime(path: &Path) -> &'static str {
    match extension(path).as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "otf" => "font/otf",
        "ttf" => "font/ttf",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "ogg" => "audio/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "md" | "srt" => "text/plain",
        "vtt" => "text/vtt",
        _ => "application/octet-stream",
    }
}

pub(super) fn encode_component(value: &str, attachment: bool) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b if b.is_ascii_alphanumeric() || b"-_.!~".contains(&b) => encoded.push(b as char),
            b'\'' | b'(' | b')' | b'*' if attachment => write!(encoded, "%{byte:02x}").unwrap(),
            b'\'' | b'(' | b')' | b'*' => encoded.push(byte as char),
            _ => write!(encoded, "%{byte:02X}").unwrap(),
        }
    }
    encoded
}

pub fn attachment(name: &str) -> String {
    format!(
        "attachment; filename*=UTF-8''{}",
        encode_component(name, true)
    )
}

/// Empty bounds are meaningful and arbitrarily large numbers are clamped
/// before comparing with the file size.
fn bound(value: &str) -> Option<Option<u64>> {
    if value.is_empty() {
        return Some(None);
    }
    value
        .bytes()
        .try_fold(0_u64, |number, digit| {
            digit.is_ascii_digit().then(|| {
                number
                    .saturating_mul(10)
                    .saturating_add(u64::from(digit - b'0'))
            })
        })
        .map(Some)
}

fn requested_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (left, right) = value.strip_prefix("bytes=")?.split_once('-')?;
    match (bound(left)?, bound(right)?) {
        (None, None) => None,
        (None, Some(suffix)) => Some((size.saturating_sub(suffix), size)),
        (Some(start), end) => Some((start, end.map_or(size, |n| size.min(n.saturating_add(1))))),
    }
}

pub async fn send_file(
    path: &Path,
    headers: &HeaderMap,
    head: bool,
    user_file: bool,
    download: bool,
) -> Result<Response> {
    let mut file = tokio::fs::File::open(path).await.map_err(|cause| {
        if cause.kind() == std::io::ErrorKind::NotFound {
            error(404, cause.to_string())
        } else {
            cause.into()
        }
    })?;
    let info = file.metadata().await?;
    if !info.is_file() {
        return Err(error(404, "File unavailable"));
    }
    let size = info.len();
    let mut kind = mime(path);
    let mut response = Response::builder().header(header::ACCEPT_RANGES, "bytes");
    if user_file {
        response = response.header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        if download
            || !(kind.starts_with("image/")
                || kind.starts_with("audio/")
                || kind.starts_with("video/")
                || kind == "text/plain")
        {
            kind = "application/octet-stream";
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            response = response.header(header::CONTENT_DISPOSITION, attachment(&name));
        }
    }
    response = response.header(header::CONTENT_TYPE, kind);
    let mut ranges = headers.get_all(header::RANGE).iter();
    let range = ranges.next();
    let invalid = StatusCode::RANGE_NOT_SATISFIABLE;
    if ranges.next().is_some() {
        return Ok(response.status(invalid).body(Body::empty())?);
    }
    let (start, end) = if let Some(range) = range.filter(|range| !range.is_empty()) {
        let parsed = range
            .to_str()
            .ok()
            .and_then(|value| requested_range(value, size));
        let Some((start, end)) = parsed else {
            return Ok(response.status(invalid).body(Body::empty())?);
        };
        if start >= end {
            return Ok(response
                .status(invalid)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())?);
        }
        response = response.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{size}", end - 1),
        );
        (start, end)
    } else {
        (0, size)
    };
    let length = end - start;
    let body = if head || length == 0 {
        Body::empty()
    } else {
        if start != 0 {
            file.seek(SeekFrom::Start(start)).await?;
        }
        Body::from_stream(ReaderStream::new(file.take(length)))
    };
    Ok(response.header(header::CONTENT_LENGTH, length).body(body)?)
}
