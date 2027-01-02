use std::fs;
use std::path::Path;
use std::time::Duration;

use axum::body::to_bytes;
use axum::http::{HeaderMap, StatusCode, header};
use serde_json::{Value, json};
use storybench_core::{Result, status};
use storybench_store::Store;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

use super::*;

fn dimensions(png: &[u8]) -> (u32, u32) {
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    (
        u32::from_be_bytes(png[16..20].try_into().unwrap()),
        u32::from_be_bytes(png[20..24].try_into().unwrap()),
    )
}

#[tokio::test]
async fn file_ranges_and_downloads() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("Draft #1.mp4");
    fs::write(&file, b"0123456789")?;
    let mut headers = HeaderMap::new();
    let head = send_file(&file, &headers, true, true, false).await?;
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(head.headers()[header::CONTENT_TYPE], "video/mp4");
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "10");
    assert_eq!(head.headers()[header::ACCEPT_RANGES], "bytes");
    assert!(to_bytes(head.into_body(), 10).await?.is_empty());
    for (range, content_range, expected) in [
        ("bytes=2-5", "bytes 2-5/10", "2345"),
        ("bytes=-2", "bytes 8-9/10", "89"),
        ("bytes=8-", "bytes 8-9/10", "89"),
        ("bytes=8-12", "bytes 8-9/10", "89"),
    ] {
        headers.insert(header::RANGE, range.parse()?);
        let response = send_file(&file, &headers, false, true, false).await?;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], content_range);
        assert_eq!(to_bytes(response.into_body(), 10).await?, expected);
    }
    for (range, content_range) in [
        ("bytes=10-", Some("bytes */10")),
        ("bytes=4-3", Some("bytes */10")),
        ("bytes=-0", Some("bytes */10")),
        ("bytes=-", None),
        ("bytes=0-1,4-5", None),
    ] {
        headers.insert(header::RANGE, range.parse()?);
        let response = send_file(&file, &headers, false, true, false).await?;
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
            content_range
        );
    }
    let download = send_file(&file, &HeaderMap::new(), false, true, true).await?;
    assert_eq!(
        download.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename*=UTF-8''Draft%20%231.mp4"
    );
    assert_eq!(
        download.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    let html = dir.path().join("Page.html");
    fs::write(&html, b"<p>Review</p>")?;
    let user_html = send_file(&html, &HeaderMap::new(), false, true, false).await?;
    assert_eq!(
        user_html.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    assert!(
        user_html.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()?
            .contains("sandbox")
    );
    Ok(())
}

fn two_pages() -> Vec<u8> {
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = String::from("0000000000 65535 f \n");
    for (i, object) in [
        "/Type /Catalog /Pages 2 0 R",
        "/Type /Pages /Count 2 /Kids [3 0 R 4 0 R]",
        "/Type /Page /Parent 2 0 R /MediaBox [0 0 160 90] /Resources << >>",
        "/Type /Page /Parent 2 0 R /MediaBox [0 0 90 160] /Resources << >>",
    ]
    .iter()
    .enumerate()
    {
        use std::fmt::Write;
        writeln!(offsets, "{:010} 00000 n ", pdf.len()).unwrap();
        writeln!(pdf, "{} 0 obj\n<< {object} >>\nendobj", i + 1).unwrap();
    }
    let xref = pdf.len();
    pdf.push_str(&format!(
        "xref\n0 5\n{offsets}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
    ));
    pdf.into_bytes()
}

#[test]
fn carried_note_uses_the_original_draft_and_detects_disk_changes() -> Result<()> {
    let mut project = json!({
        "notes": [{
            "id": "note", "fileId": "current", "fromFileId": "original",
            "createdAt": "2027-01-02T10:00:00.000Z",
        }],
        "files": [
            {"id": "current", "kind": "draft", "changedAt": "2027-01-02T10:01:00.000Z"},
            {"id": "original", "kind": "draft", "changedAt": "2027-01-02T09:00:00.000Z"},
        ],
    });
    let (draft, _) = review_target(&project, "note", Some("current"))?;
    assert_eq!(draft["id"], "original");
    assert!(review_target(&project, "note", Some("original")).is_err());
    project["files"][1]["changedAt"] = json!("2027-01-02T10:01:00.000Z");
    assert_eq!(
        review_target(&project, "note", None)
            .unwrap_err()
            .to_string(),
        "The draft changed on disk after this note.",
    );
    Ok(())
}

#[tokio::test]
async fn selected_pdf_page_and_note_are_rendered() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let pdf = dir.path().join("customer slides.PDF");
    fs::write(&pdf, two_pages())?;
    assert_eq!(pdf_pages(&pdf).await?, 2);
    assert_eq!(dimensions(&pdf_image(&pdf, 2, None).await?), (1013, 1800));
    assert_eq!(dimensions(&reference_poster(&pdf).await?), (640, 360));
    assert!(pdf_image(&pdf, 3, None).await.is_err());
    assert_eq!(
        pdf_image(&pdf, 0, None).await.unwrap_err().to_string(),
        "Invalid PDF page"
    );
    assert!(pdf_pages(Path::new("relative.pdf")).await.is_err());

    let store = Store::new(dir.path().join("Library"))?;
    let project = store.create(
        &json!({"name":"Training", "template":"presentation"}),
        "user",
    )?;
    let project_id = project["id"].as_str().unwrap();
    let draft = store.add_local_file(
        project_id,
        &json!({"kind":"draft", "mode":"slides"}),
        &pdf,
        "user",
    )?;
    let saved = store.update(
        project_id,
        &json!({
            "notes": [{
                "fileId": draft["id"], "text": "Check this", "slide": 2,
                "box": {"x": 0.1, "y": 0.3, "w": 0.5, "h": 0.6}
            }]
        }),
        "user",
        None,
    )?;
    let note = saved["notes"][0]["id"].as_str().unwrap();
    let path = dir.path().join("feedback.png");
    assert_eq!(
        note_frame(&store, project_id, note, Some(&path)).await?,
        path
    );
    let png = fs::read(&path)?;
    assert_eq!(dimensions(&png).1, 1600);
    assert!(
        note_frame(&store, project_id, note, Some(&path))
            .await
            .is_err()
    );
    assert_eq!(fs::read(&path)?, png);
    assert!(
        note_frame(&store, project_id, note, Some(&store.root.join("no.png")))
            .await
            .is_err()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o077, 0);
    }
    Ok(())
}

async fn two_colors(path: &Path, codec: &str) -> Result<()> {
    let result = media::command("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=64x64:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=white:s=64x64:d=1",
            "-threads",
            "2",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[v]",
            "-map",
            "[v]",
            "-c:v",
            codec,
        ])
        .arg(path)
        .output()
        .await?;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(())
}

#[tokio::test]
async fn seekable_video_input_and_invalid_media() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let video = dir.path().join("source.mp4");
    two_colors(&video, "libx264").await?;
    let dark = source_thumbnail(&video, 0.5).await?;
    let bright = source_thumbnail(&video, 1.5).await?;
    assert_eq!(dimensions(&dark), (64, 64));
    assert_ne!(dark, bright);
    assert!(reference_poster(&video).await?.starts_with(b"\xff\xd8"));
    let playlist = dir.path().join("playlist.mp4");
    fs::write(&playlist, b"ffconcat version 1.0\nfile source.mp4\n")?;
    assert!(
        source_thumbnail(&playlist, 0.)
            .await
            .unwrap_err()
            .to_string()
            .contains("Could not decode")
    );
    assert!(source_thumbnail(&video, f64::NAN).await.is_err());
    Ok(())
}

async fn get(url: &str, extra: &str) -> Result<(u16, String, Vec<u8>)> {
    let url = Url::parse(url)?;
    let addr = (url.host_str().unwrap(), url.port().unwrap());
    let path = &url[url::Position::BeforePath..];
    let mut socket = tokio::net::TcpStream::connect(addr).await?;
    socket
        .write_all(
            format!(
                "GET {path} HTTP/1.0\r\nHost: {}:{}\r\n{extra}\r\n",
                addr.0, addr.1,
            )
            .as_bytes(),
        )
        .await?;
    let mut response = Vec::new();
    socket.read_to_end(&mut response).await?;
    let end = response
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .unwrap();
    let headers = std::str::from_utf8(&response[..end])?.to_ascii_lowercase();
    let status = headers.split_whitespace().nth(1).unwrap().parse()?;
    Ok((status, headers, response.split_off(end + 4)))
}

fn path_id<'a>(project: &'a Value, path: &str) -> &'a str {
    rows(&project["files"])
        .iter()
        .find(|f| f["path"] == path)
        .unwrap()["id"]
        .as_str()
        .unwrap()
}

#[tokio::test]
async fn html_bundle_is_scoped_and_streams_ranges() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::new(dir.path().join("Library"))?;
    let created = store.create(&json!({"name":"HTML project"}), "user")?;
    let project_id = created["id"].as_str().unwrap();
    let project_dir = store.project_folder(project_id)?;
    let entry = "Assets/Map/Scene #1.HTM";
    for (path, contents) in [
        (
            entry,
            "<script type=\"module\" src=\"lib/app.mjs\"></script>",
        ),
        ("Assets/Map/lib/app.mjs", "window.ready = true"),
        ("Assets/Map/video.webm", "0123456789"),
        ("Assets/Loose.html", "standalone"),
        ("Assets/secret.json", "{}"),
    ] {
        let path = project_dir.join(path);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, contents)?;
    }
    let project = store.get(project_id)?;
    let hosts = PreviewHosts::start(store, "http://127.0.0.1:8123").await?;
    let preview = hosts.html(project_id, path_id(&project, entry)).await?;
    let url = preview["url"].as_str().unwrap();
    let base = Url::parse(url)?;
    assert_ne!(hosts.deck_origin, hosts.html_origin);
    assert!(url.starts_with(&hosts.html_origin));
    assert!(url.ends_with("Scene%20%231.HTM"));
    let (status, headers, _) = get(url, "").await?;
    assert_eq!(status, 200);
    assert!(headers.contains("sandbox allow-scripts"));
    assert!(headers.contains("access-control-allow-origin: null"));
    assert!(headers.contains("frame-ancestors http://127.0.0.1:8123"));
    let module = base.join("lib/app.mjs?v=3")?;
    assert_eq!(get(module.as_str(), "").await?.2, b"window.ready = true");
    let (status, _, bytes) = get(base.join("video.webm")?.as_str(), "Range: bytes=1-3\r\n").await?;
    assert_eq!(status, 206);
    assert_eq!(bytes, b"123");
    for path in [
        "../secret.json",
        "..%2fsecret.json",
        "/api/state",
        "new.txt",
    ] {
        assert_eq!(get(base.join(path)?.as_str(), "").await?.0, 404);
    }
    let loose = hosts
        .html(project_id, path_id(&project, "Assets/Loose.html"))
        .await?;
    let base = Url::parse(loose["url"].as_str().unwrap())?;
    assert_eq!(get(base.join("secret.json")?.as_str(), "").await?.0, 404);
    fs::rename(
        project_dir.join("Assets/Map/lib/app.mjs"),
        project_dir.join("Assets/Map/lib/old.mjs"),
    )?;
    assert_eq!(get(module.as_str(), "").await?.0, 404);
    hosts.close();
    let address = base.socket_addrs(|| None)?[0];
    tokio::time::timeout(Duration::from_secs(2), async {
        while tokio::net::TcpStream::connect(address).await.is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local Chromium executable"]
async fn chromium_captures_pinned_sample_deck_stages_and_poster() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::new(dir.path().join("Library"))?;
    let created = store.create(
        &json!({"name":"Deck project", "template":"presentation"}),
        "user",
    )?;
    let project = created["id"].as_str().unwrap();
    let base = store
        .project_folder(project)?
        .join("Drafts/Slides/Tideglass Line");
    fs::create_dir_all(&base)?;
    let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/line-atlas/dist");
    for entry in fs::read_dir(resources)? {
        let entry = entry?;
        fs::copy(entry.path(), base.join(entry.file_name()))?;
    }
    let stored = store.get(project)?;
    let file_id = path_id(&stored, "Drafts/Slides/Tideglass Line/index.html");
    let draft = rows(&stored["files"])
        .iter()
        .find(|file| file["id"] == file_id)
        .unwrap();
    let hosts = PreviewHosts::start(store.clone(), "http://127.0.0.1:8123").await?;
    let review = hosts.deck(project, file_id).await?;
    let url = Url::parse(review["url"].as_str().unwrap())?;
    let (code, policy, markup) = get(url.as_str(), "").await?;
    assert_eq!(code, 200);
    assert!(policy.contains("script-src 'self'"));
    assert!(String::from_utf8(markup)?.contains("storybench-bridge.js"));
    let bridge = get(url.join("storybench-bridge.js")?.as_str(), "").await?.2;
    assert!(String::from_utf8(bridge)?.contains("http://127.0.0.1:8123"));
    assert_eq!(get(url.join("presenter.html")?.as_str(), "").await?.0, 200);
    assert_eq!(get(url.join("README.txt")?.as_str(), "").await?.0, 404);
    let stage_one = capture_frame(
        &store,
        project,
        draft,
        &json!({"slide":2,"slideKey":"route","stage":1}),
    )
    .await?;
    let stage_two = capture_frame(
        &store,
        project,
        draft,
        &json!({"slide":2,"slideKey":"route","stage":2}),
    )
    .await?;
    let marked = capture_frame(
        &store,
        project,
        draft,
        &json!({
            "slide":2,"slideKey":"route","stage":2,
            "box":{"x":0.2,"y":0.2,"w":0.5,"h":0.4},
        }),
    )
    .await?;
    assert_eq!(dimensions(&stage_one), (1366, 768));
    assert_eq!(dimensions(&stage_two), (1366, 768));
    assert_eq!(dimensions(&marked), (1366, 768));
    assert!(
        stage_one != stage_two,
        "The selected build stage did not change"
    );
    assert!(
        stage_two != marked,
        "The review box did not change the screenshot"
    );
    let invalid = capture_frame(
        &store,
        project,
        draft,
        &json!({"slide":2,"slideKey":"arrival","stage":2}),
    )
    .await;
    assert_eq!(invalid.unwrap_err().to_string(), "Review stage unavailable");
    let poster_path = base.join("index.html");
    let (thumb_a, thumb_b) = tokio::try_join!(
        poster(&store, project, file_id, &poster_path),
        poster(&store, project, file_id, &poster_path),
    )?;
    assert_eq!(dimensions(&thumb_a), (683, 384));
    assert!(
        thumb_a == thumb_b,
        "Concurrent poster requests returned different images"
    );
    two_colors(&base.join("clip.webm"), "libvpx-vp9").await?;
    let markup = fs::read_to_string(&poster_path)?.replacen(
        r#"<div class="speaker-notes" hidden>"#,
        r#"<video src="clip.webm" preload="none" style="position:fixed; left:24px; top:24px; width:96px; height:96px; z-index:100"></video><div class="speaker-notes" hidden>"#,
        1,
    );
    fs::write(&poster_path, markup)?;
    let updated = store.get(project)?;
    let draft = rows(&updated["files"])
        .iter()
        .find(|file| file["id"] == file_id)
        .unwrap();
    let earlier = capture_frame(
        &store,
        project,
        draft,
        &json!({"slide":1,"slideKey":"departure","stage":1,"time":0.4}),
    )
    .await?;
    let later = capture_frame(
        &store,
        project,
        draft,
        &json!({"slide":1,"slideKey":"departure","stage":1,"time":1.4}),
    )
    .await?;
    assert_eq!(dimensions(&earlier), (1366, 768));
    for (name, image, white) in [("early.png", earlier, false), ("later.png", later, true)] {
        let path = dir.path().join(name);
        fs::write(&path, image)?;
        let sampled = media::command("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(path)
            .args([
                "-vf",
                "crop=2:2:48:48",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-",
            ])
            .output()
            .await?;
        assert!(
            sampled.status.success(),
            "{}",
            String::from_utf8_lossy(&sampled.stderr)
        );
        assert_eq!(sampled.stdout.len(), 12);
        assert!(
            sampled
                .stdout
                .iter()
                .all(|byte| if white { *byte > 235 } else { *byte < 20 }),
            "{name} decoded as {:?} at the marked video position",
            sampled.stdout,
        );
    }
    fs::write(base.join("deck.js"), "// changed")?;
    assert_eq!(
        status(&hosts.deck(project, file_id).await.unwrap_err()),
        400
    );
    assert_eq!(get(url.join("deck.js")?.as_str(), "").await?.0, 200);
    hosts.close();
    Ok(())
}
