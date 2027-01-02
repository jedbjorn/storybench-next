use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use storybench_core::status;
use url::Url;

pub(super) const REFERENCE_FOLDER: &str = "Style references";
const MAX_SCREENSHOT: usize = 16 * 1024 * 1024;

pub struct StyleUpload {
    pub field: String,
    pub name: String,
    pub bytes: Vec<u8>,
    pub ready: bool,
}

fn trim_text(value: &str) -> &str {
    value.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
}

fn text<'a>(value: &'a Value, label: &str, max: usize, required: bool) -> Result<&'a str> {
    let clean = trim_text(s(value));
    check!(
        value.is_string()
            && s(value).encode_utf16().count() <= max
            && (!required || !clean.is_empty()),
        format!("{label} must be {}–{max} characters", u8::from(required))
    );
    Ok(clean)
}

fn screenshot_type(field: &str, name: &str, bytes: Option<&[u8]>) -> Result<&'static str> {
    check!(data::style_field(field), "Choose a style field.");
    let mime = match ext(name).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        _ => return Err(error(400, "Choose a PNG, JPEG or WebP screenshot.")),
    };
    if let Some(bytes) = bytes {
        check!(
            bytes.len() <= MAX_SCREENSHOT,
            "Choose a screenshot up to 16 MB."
        );
        let matches = match mime {
            "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
            // Node's ASCII decoding masks the high bit of each byte.
            _ => bytes
                .get(..4)
                .zip(bytes.get(8..12))
                .is_some_and(|(riff, webp)| {
                    riff.iter()
                        .chain(webp)
                        .zip(b"RIFFWEBP")
                        .all(|(byte, expected)| byte & 0x7f == *expected)
                }),
        };
        check!(matches, "The screenshot does not match its file type.");
    }
    Ok(mime)
}

fn reference_fields(input: &Value) -> Result<Value> {
    let role = s(&input["role"]);
    check!(
        matches!(role, "requirement" | "example" | "inspiration"),
        "Choose a reference role"
    );
    let title = text(&input["title"], "Title", 200, true)?;
    let instructions = match input.get("instructions") {
        Some(value) => text(value, "Instructions", 4000, false)?,
        None => "",
    };
    Ok(json!({"title": title, "role": role, "instructions": instructions}))
}

// A reference address is stored for the creator's agent to use later.
pub(super) fn address(value: &Value) -> Result<String> {
    let clean = text(value, "URL", 4096, true)?;
    let message = "Use an HTTP or HTTPS URL without embedded credentials";
    check!(
        pattern!(r"(?i)^https?://[^/\\?#@\x09-\x0d\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?:[/?#]|$)").is_match(clean),
        message
    );
    let url = Url::parse(clean).map_err(|_| error(400, message))?;
    check!(
        url.username().is_empty()
            && url.password().is_none()
            && url.as_str().encode_utf16().count() <= 4096,
        message
    );
    Ok(url.into())
}

fn metadata_present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn workspace_reference_path(root: &Path, relative: &str) -> Result<PathBuf> {
    check!(
        relative_path(relative)?
            .split_once('/')
            .is_some_and(|(dir, name)| dir == REFERENCE_FOLDER && !name.contains('/')),
        "Invalid workspace reference file"
    );
    let target = checked_path(root, relative)?;
    check!(
        !metadata_present(&root.join(REFERENCE_FOLDER).join(MANIFEST))?,
        "Style references cannot be stored in a production directory"
    );
    Ok(target)
}

fn upload_folder(root: &Path) -> Result<PathBuf> {
    let dir = directory(root, REFERENCE_FOLDER)?;
    workspace_reference_path(root, &format!("{REFERENCE_FOLDER}/upload"))?;
    Ok(dir)
}

pub fn detached_uploads(root: &Path, refs: &Value) -> Result<Value> {
    let dir = root.join(REFERENCE_FOLDER);
    let known: HashSet<_> = rows(refs)
        .iter()
        .map(|reference| s(&reference["path"]))
        .collect();
    let (mut files, mut bytes) = (0, 0);
    if lstat(&dir)?.is_some_and(|info| info.is_dir()) && !metadata_present(&dir.join(MANIFEST))? {
        for entry in fs::read_dir(&dir)? {
            let name = entry?.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.')
                || known.contains(format!("{REFERENCE_FOLDER}/{name}").as_str())
            {
                continue;
            }
            if let Some(info) = lstat(&dir.join(name.as_ref()))?.filter(|info| info.is_file()) {
                files += 1;
                bytes += info.len();
            }
        }
    }
    Ok(json!({"files": files, "bytes": bytes}))
}

fn file_state(root: &Path, files: Option<&[Value]>, reference: &Value) -> Value {
    if let Some(files) = files {
        // A restored path has a new file ID and requires fresh preparation.
        return match files.iter().find(|file| file["path"] == reference["path"]) {
            Some(file) => json!({"stamp": file["stamp"], "fileId": file["id"]}),
            None => json!({"stamp": null}),
        };
    }
    // Missing files, links and conflicting productions all invalidate the reference.
    let info = workspace_reference_path(root, s(&reference["path"]))
        .and_then(|path| lstat(&path))
        .ok()
        .flatten();
    match info.filter(|info| info.is_file()) {
        Some(info) => json!({"stamp": fingerprint(&info), "size": info.len()}),
        None => json!({"stamp": null, "size": 0}),
    }
}

pub(super) fn refresh_references(root: &Path, data: &mut Value) -> Result<bool> {
    let mut references = std::mem::take(&mut data["references"]);
    let files = valid_id(&data["id"]).then(|| rows(&data["files"]));
    let mut changed = false;
    for reference in rows_mut(&mut references) {
        if has(reference, "url") {
            continue;
        }
        let state = file_state(root, files, reference);
        if state["stamp"] == reference["stamp"]
            && (!has(&state, "fileId") || state["fileId"] == reference["fileId"])
        {
            continue;
        }
        let next_status = if s(&state["stamp"]).is_empty() {
            "missing"
        } else {
            "new"
        };
        merge(reference, &state);
        reference["version"] = uuid().into();
        reference["status"] = next_status.into();
        remove(reference, "findings");
        changed = true;
    }
    data["references"] = references;
    Ok(changed)
}

fn resolved_reference_path(root: &Path, data: &Value, id: &Value) -> Result<PathBuf> {
    let reference = find_id(&data["references"], id)
        .filter(|reference| has(reference, "path") && reference["status"] != "missing")
        .ok_or_else(|| error(404, "Reference file unavailable"))?;
    let relative = s(&reference["path"]);
    let target = if valid_id(&data["id"]) {
        checked_path(&root.join(s(&data["folder"])), relative)?
    } else {
        workspace_reference_path(root, relative)?
    };
    let info = lstat(&target)?;
    check!(
        info.is_some_and(|info| info.is_file() && fingerprint(&info) == s(&reference["stamp"])),
        "Reference changed. Refresh and retry.",
        409
    );
    Ok(target)
}

fn read_screenshot(
    root: &Path,
    owner: &Value,
    reference: &Value,
) -> Result<(&'static str, Vec<u8>)> {
    check!(
        reference["status"] == "ready",
        "Prepare this screenshot in Style before inspection.",
        409
    );
    let path = resolved_reference_path(root, owner, &reference["id"])?;
    let mut file = read_nofollow(&path)?;
    let info = fstat(&file)?;
    let changed = "Screenshot changed. Refresh and retry.";
    check!(
        info.is_file() && fingerprint(&info) == s(&reference["stamp"]),
        changed,
        409
    );
    check!(
        info.len() <= MAX_SCREENSHOT as u64,
        "Screenshot exceeds 16 MB."
    );
    let mut bytes = vec![0; info.len() as usize];
    if let Err(err) = file.read_exact(&mut bytes) {
        return Err(if err.kind() == io::ErrorKind::UnexpectedEof {
            error(409, changed)
        } else {
            err.into()
        });
    }
    resolved_reference_path(root, owner, &reference["id"])?;
    Ok((
        screenshot_type(
            s(&reference["styleField"]),
            s(&reference["path"]),
            Some(&bytes),
        )?,
        bytes,
    ))
}

fn public_reference(reference: &Value) -> Value {
    without(reference, &["stamp"])
}

fn add_reference(root: &Path, data: &mut Value, fields: &Value, target: &Value) -> Result<Value> {
    let mut reference = json!({"id": uuid(), "version": uuid()});
    merge(&mut reference, fields);
    merge(&mut reference, target);
    reference["status"] = "new".into();
    if !has(&reference, "url") {
        let files = valid_id(&data["id"]).then(|| rows(&data["files"]));
        let state = file_state(root, files, &reference);
        check!(
            !s(&state["stamp"]).is_empty(),
            "Reference file unavailable",
            404
        );
        merge(&mut reference, &state);
    }
    let result = public_reference(&reference);
    rows_mut(&mut data["references"]).push(reference);
    Ok(result)
}

fn change_reference(root: &Path, data: &mut Value, action: &str, input: &Value) -> Result<Value> {
    check!(input.is_object(), "Provide reference details");
    if action == "add" {
        let fields = reference_fields(input)?;
        let link = !input["url"].is_null();
        let file = !input["fileId"].is_null();
        check!(
            !has(input, "path") && link != file,
            "Provide one URL or project file ID"
        );
        let target = if link {
            json!({"url": address(&input["url"])?})
        } else {
            let file = find_id(&data["files"], &input["fileId"])
                .ok_or_else(|| error(400, "Choose a file in this production"))?;
            json!({"fileId": file["id"], "path": file["path"]})
        };
        return add_reference(root, data, &fields, &target);
    }
    let references = rows_mut(&mut data["references"]);
    let index = references
        .iter()
        .position(|row| row["id"] == input["id"] && row["version"] == input["version"])
        .ok_or_else(|| error(409, "Reference changed. Refresh and retry."))?;
    if action == "remove" {
        references.remove(index);
        return Ok(json!({}));
    }
    let reference = &mut references[index];
    match action {
        "edit" => {
            merge(reference, &reference_fields(input)?);
            if reference["status"] != "missing" {
                reference["status"] = "new".into();
            }
            remove(reference, "findings");
        }
        "prepare" => {
            check!(
                reference["status"] != "missing",
                "Restore the missing file first",
                409
            );
            reference["status"] = "ready".into();
            remove(reference, "findings");
        }
        "analyze" => {
            check!(
                reference["status"] == "ready",
                "Prepare the reference for analysis first",
                409
            );
            reference["findings"] = text(&input["findings"], "Findings", 4000, true)?.into();
            reference["status"] = "analyzed".into();
        }
        _ => return Err(error(400, "Unknown reference action")),
    }
    reference["version"] = uuid().into();
    Ok(public_reference(reference))
}

fn proposed_fields(input: &Value, scope: &Value) -> Result<Value> {
    let patch = data::style(&input["style"])?;
    let fields = object(&patch, "style")?;
    check!(
        !fields.is_empty() && fields.values().all(|value| !trim_text(s(value)).is_empty()),
        "Propose one or more nonempty style fields"
    );
    let sources = rows(&input["sources"]);
    check!(!sources.is_empty(), "Choose analyzed references");
    let mut ids = HashSet::new();
    let mut source_rows = Vec::with_capacity(sources.len());
    for source in sources {
        check!(
            valid_id(&source["id"]) && valid_id(&source["version"]),
            "Invalid proposal source"
        );
        source_rows.push(pick(source, &["id", "version"]));
    }
    check!(
        sources.iter().all(|source| ids.insert(s(&source["id"]))),
        "Duplicate proposal source"
    );
    check!(
        !has(input, "specimens") || input["specimens"].is_array(),
        "Expected draft specimens"
    );
    let specimens = rows(&input["specimens"]);
    let mut specimen_rows = Vec::with_capacity(specimens.len());
    for sample in specimens {
        check!(
            valid_id(&sample["projectId"])
                && valid_id(&sample["fileId"])
                && (scope.is_null() || scope == &sample["projectId"]),
            "Choose a specimen from this scope"
        );
        specimen_rows.push(pick(sample, &["projectId", "fileId"]));
    }
    let mut pairs = HashSet::new();
    check!(
        specimens
            .iter()
            .all(|sample| pairs.insert((s(&sample["projectId"]), s(&sample["fileId"])))),
        "Duplicate draft specimen"
    );
    Ok(json!({
        "style": patch,
        "summary": text(&input["summary"], "Proposal summary", 4000, true)?,
        "sources": source_rows,
        "specimens": specimen_rows
    }))
}

pub(super) fn validate_style_data(data: &mut Value) -> Result<()> {
    if !has(data, "references") {
        data["references"] = json!([]);
    }
    if !has(data, "proposal") {
        data["proposal"] = Value::Null;
    }
    let mut seen = HashSet::new();
    check!(
        data["references"].is_array()
            && rows(&data["references"])
                .iter()
                .all(|row| seen.insert(s(&row["id"]))),
        "Invalid style references"
    );
    for row in rows(&data["references"]) {
        let status = s(&row["status"]);
        check!(
            valid_id(&row["id"])
                && valid_id(&row["version"])
                && matches!(status, "new" | "ready" | "analyzed" | "missing"),
            "Invalid reference identity"
        );
        let mut reference = pick(row, &["id", "version", "status"]);
        merge(&mut reference, &reference_fields(row)?);
        if let Some(url) = row.get("url") {
            check!(status != "missing", "Invalid URL status");
            reference["url"] = address(url)?.into();
        } else {
            let path = relative_path(s(&row["path"]))?;
            reference["path"] = path.into();
            check!(
                if status == "missing" {
                    row.get("stamp") == Some(&Value::Null)
                } else {
                    !s(&row["stamp"]).is_empty()
                },
                "Invalid reference fingerprint"
            );
            reference["stamp"] = row["stamp"].clone();
            if valid_id(&data["id"]) {
                check!(
                    valid_id(&row["fileId"])
                        && (status == "missing"
                            || rows(&data["files"])
                                .iter()
                                .any(|file| file["id"] == row["fileId"]
                                    && file["path"] == row["path"])),
                    "Invalid project reference"
                );
                reference["fileId"] = row["fileId"].clone();
            } else {
                check!(
                    path.starts_with(&format!("{REFERENCE_FOLDER}/"))
                        && path.split('/').count() == 2
                        && whole(&row["size"]),
                    "Invalid global reference"
                );
                reference["size"] = row["size"].clone();
            }
        }
        if has(row, "styleField") {
            check!(
                has(&reference, "path") && row["styleField"].is_string(),
                "Invalid style screenshot"
            );
            screenshot_type(s(&row["styleField"]), s(&reference["path"]), None)?;
            reference["styleField"] = row["styleField"].clone();
        }
        if status == "analyzed" {
            reference["findings"] = text(&row["findings"], "Findings", 4000, true)?.into();
        }
        check!(&reference == row, "Invalid reference metadata");
    }
    let proposal = &data["proposal"];
    if !proposal.is_null() {
        check!(
            valid_id(&proposal["id"])
                && timestamp(&proposal["createdAt"])
                && proposal["seal"].is_string(),
            "Invalid style proposal"
        );
        let mut clean = pick(proposal, &["id", "createdAt", "seal"]);
        merge(&mut clean, &proposed_fields(proposal, &data["id"])?);
        check!(&clean == proposal, "Invalid proposal metadata");
    }
    Ok(())
}

// Keep the stored key order when hashing so written JS proposals remain valid.
fn signature(root: &Path, data: &Value, proposal: &Value, inherited: &Value) -> Result<String> {
    let mut evidence = Vec::new();
    for source in rows(&proposal["sources"]) {
        let reference = find_id(&data["references"], &source["id"])
            .filter(|reference| {
                reference["status"] == "analyzed" && reference["version"] == source["version"]
            })
            .ok_or_else(|| {
                error(
                    409,
                    "Proposal source changed. Use current analyzed references.",
                )
            })?;
        evidence.push(reference);
    }
    let local = valid_id(&data["id"]);
    let mut previews = Vec::new();
    for sample in rows(&proposal["specimens"]) {
        let project;
        let owner = if local {
            data
        } else {
            project = project_for(root, s(&sample["projectId"]), true)?;
            &project
        };
        let file = find_id(&owner["files"], &sample["fileId"])
            .filter(|file| file["kind"] == "draft")
            .ok_or_else(|| error(409, "Choose an available draft as the specimen"))?;
        let mut preview = vec![file["path"].clone(), file["stamp"].clone()];
        if s(&file["path"]).ends_with("/index.html") {
            preview.push(file["changedAt"].clone());
        }
        previews.push(preview);
    }
    let template = if local {
        &data::preset(s(&data["template"]))["style"]
    } else {
        &Value::Null
    };
    let dependencies = (
        without(proposal, &["seal"]),
        &data["id"],
        &data["style"],
        template,
        inherited,
        evidence,
        previews,
    );
    Ok(sha256(serde_json::to_vec(&dependencies)?))
}

fn merged_style(current: &Value, patch: &Value) -> Result<Value> {
    let mut result = current.clone();
    merge(&mut result, patch);
    let previous = s(&current["privacy"]);
    let added = s(&patch["privacy"]);
    if !previous.is_empty() && !added.is_empty() && previous != added {
        result["privacy"] = format!("{previous}\n{added}").into();
    }
    data::style(&result)
}

fn proposal_stale(root: &Path, data: &Value, inherited: &Value) -> bool {
    let proposal = &data["proposal"];
    !signature(root, data, proposal, inherited).is_ok_and(|seal| proposal["seal"] == seal)
}

fn public_style_with_inherited(root: &Path, data: &Value, inherited: &Value) -> Value {
    let mut proposal = without(&data["proposal"], &["seal"]);
    if !proposal.is_null() {
        proposal["stale"] = proposal_stale(root, data, inherited).into();
    }
    json!({"references": rows(&data["references"]).iter().map(public_reference).collect::<Vec<_>>(), "proposal": proposal})
}

pub(super) fn public_style_data(root: &Path, data: &Value) -> Result<Value> {
    let inherited = if data["proposal"].is_null() {
        Value::Null
    } else {
        inherited_style(root, data)?
    };
    Ok(public_style_with_inherited(root, data, &inherited))
}

pub(super) fn discard_legacy_routing(data: &mut Value) {
    if let Some(style) = data.get_mut("style") {
        remove(style, "delegation");
    }
    if let Some(patch) = data
        .get_mut("proposal")
        .and_then(|proposal| proposal.get_mut("style"))
        && remove(patch, "delegation").is_some()
        && patch.as_object().is_some_and(Map::is_empty)
    {
        data["proposal"] = Value::Null;
    }
}

fn settings_path(root: &Path) -> PathBuf {
    root.join(".storybench").join("settings.json")
}

// JS has one number type. JSON such as 7.0 or 7e0 represents a whole day.
fn normalize_whole(value: &mut Value) {
    if value.is_f64()
        && let Some(number) = value.as_f64()
        && (0.0..=MAX_INTEGER as f64).contains(&number)
        && number.fract() == 0.0
    {
        *value = (number as u64).into();
    }
}

fn retention_policy(value: &Value) -> Result<Value> {
    let mut normalized = value.clone();
    for key in ["workDays", "draftDays"] {
        if let Some(day) = normalized.get_mut(key) {
            normalize_whole(day);
        }
    }
    data::policy(&normalized)
}

pub(super) fn config(root: &Path) -> Result<Value> {
    let location = settings_path(root);
    if !metadata_present(&location)? {
        return Ok(
            json!({"style": {}, "policy": {"workDays": 7, "draftDays": 30, "automatic": false}, "references": [], "proposal": null}),
        );
    }
    let mut contents = read_json(&location)?;
    discard_legacy_routing(&mut contents);
    let mut data = json!({"style": data::style(&contents["style"])?, "policy": retention_policy(&contents["policy"])?});
    merge(&mut data, &pick(&contents, &["references", "proposal"]));
    if let Some(references) = data.get_mut("references").and_then(Value::as_array_mut) {
        for row in references {
            if let Some(size) = row.get_mut("size") {
                normalize_whole(size);
            }
        }
    }
    validate_style_data(&mut data)?;
    if refresh_references(root, &mut data)? {
        write_json(&location, &data)?;
    }
    Ok(data)
}

pub(super) fn public_config(root: &Path, mut data: Value) -> Result<Value> {
    let style = public_style_data(root, &data)?;
    merge(&mut data, &style);
    Ok(data)
}

fn scope_data(root: &Path, scope: Option<&str>) -> Result<Value> {
    match scope {
        Some(id) => project_for(root, id, true),
        None => config(root),
    }
}

fn inherited_style(root: &Path, project: &Value) -> Result<Value> {
    if !valid_id(&project["id"]) {
        return Ok(Value::Null);
    }
    let workspace = config(root)?["style"].clone();
    if !yes(&project["fixedMode"]) {
        return Ok(workspace);
    }
    match primary_for(root, project) {
        Ok(primary) if yes(&primary["projectOnly"]) => {
            Ok(json!({"workspace": workspace, "project": primary["style"]}))
        }
        Ok(_) => Ok(workspace),
        Err(err) if matches!(status(&err), 404 | 409) => Ok(Value::Null),
        Err(err) => Err(err),
    }
}

fn save_scope(
    root: &Path,
    data: &mut Value,
    actor: &str,
    summary: impl Into<String>,
) -> Result<()> {
    if valid_id(&data["id"]) {
        commit(root, data, actor, summary)
    } else {
        write_json(&settings_path(root), data)
    }
}

impl Store {
    pub fn settings(&self) -> Result<Value> {
        self.run(|root| public_config(root, config(root)?))
    }

    pub fn configure(
        &self,
        input: &Value,
        _actor: &str,
        expected_style: Option<&Value>,
    ) -> Result<Value> {
        check!(!input.is_null(), "Expected workspace settings");
        check!(
            !has(input, "proposal") && !has(input, "references"),
            "Use reference and proposal actions for style evidence"
        );
        self.run(|root| {
            let mut data = config(root)?;
            if let Some(expected_style) = expected_style {
                check!(
                    &data["style"] == expected_style,
                    "Workspace style changed. Reload and retry.",
                    409
                );
            }
            if let Some(style) = input.get("style") {
                data["style"] = data::style(style)?;
            }
            if let Some(policy) = input.get("policy") {
                merge(&mut data["policy"], policy);
                data["policy"] = retention_policy(&data["policy"])?;
            }
            write_json(&settings_path(root), &data)?;
            public_config(root, data)
        })
    }

    pub fn save_style_profile(
        &self,
        scope: Option<&str>,
        input: &Value,
        uploads: Vec<StyleUpload>,
    ) -> Result<Value> {
        for upload in &uploads {
            file_name(&upload.name)?;
            screenshot_type(&upload.field, &upload.name, Some(&upload.bytes))?;
        }
        self.run(|root| {
            let mut data = scope_data(root, scope)?;
            check!(!yes(&data["retired"]), "Restore this work before editing.", 409);
            check!(data["style"] == input["expectedStyle"], "Style changed. Refresh and retry.", 409);
            data["style"] = data::style(&input["style"])?;
            for action in ["remove", "prepare"] {
                check!(input[action].is_array(), "Choose screenshots.");
                for row in rows(&input[action]) {
                    check!(find_id(&data["references"], &row["id"]).is_some_and(|reference| has(reference, "styleField")), "Screenshot changed. Refresh and retry.", 409);
                    change_reference(root, &mut data, action, row)?;
                }
            }
            if !uploads.is_empty() {
                let folder = scope.map(|_| checked_path(root, s(&data["folder"]))).transpose()?;
                let dir = match &folder {
                    Some(folder) => directory(folder, "Assets")?,
                    None => upload_folder(root)?,
                };
                let mut staged = Vec::with_capacity(uploads.len());
                for upload in uploads {
                    let file = files::upload_with_mode(&dir,upload.bytes.as_slice(),0o600)?.into_temp_path();
                    staged.push((file, upload.field, upload.name, upload.ready));
                }
                for (file, field, name, ready) in staged {
                    let published = publish_upload(&file, &dir, &name)?;
                    let path = if let Some(folder) = &folder {
                        let index = register_copy(folder, &mut data, &published)?;
                        data["files"][index]["path"].clone()
                    } else {
                        format!("{REFERENCE_FOLDER}/{}", published.file_name().unwrap_or_default().to_string_lossy()).into()
                    };
                    // Limit the title to 200 UTF-16 units at a scalar boundary.
                    let mut units = 0;
                    let title_end = name.char_indices().find_map(|(index, ch)| {
                        units += ch.len_utf16();
                        (units > 200).then_some(index)
                    }).unwrap_or(name.len());
                    let fields = json!({"title": trim_text(&name[..title_end]), "role": "example", "instructions": "", "styleField": field});
                    let reference = add_reference(root, &mut data, &fields, &json!({"path": path}))?;
                    if ready {
                        change_reference(root, &mut data, "prepare", &reference)?;
                    }
                }
            }
            save_scope(root, &mut data, "user", "Updated style and screenshots")?;
            Ok(json!({"saved": true}))
        })
    }

    pub fn style_screenshots(&self, id: &str, screenshot_id: Option<&str>) -> Result<Value> {
        self.run(|root| {
            let local = project_for(root, id, true)?;
            let mut layers = vec![("global", config(root)?)];
            if yes(&local["fixedMode"]) {
                let mut parent = primary_for(root, &local)?;
                if yes(&parent["projectOnly"]) {
                    reconcile(root, &mut parent)?;
                    layers.push(("project", parent));
                }
            }
            layers.push((if yes(&local["projectOnly"]) { "project" } else { "production" }, local));
            let mut items = Vec::new();
            for (scope, owner) in layers {
                for reference in rows(&owner["references"]) {
                    let field = s(&reference["styleField"]);
                    if field.is_empty() {
                        continue;
                    }
                    let mut item = json!({
                        "id": reference["id"], "field": field, "title": reference["title"],
                        "scope": scope, "status": reference["status"]
                    });
                    merge(&mut item, &pick(reference, &["findings", "instructions"]));
                    if Some(s(&reference["id"])) == screenshot_id {
                        if let Some(text) = owner["style"].get(field) {
                            item["text"] = text.clone();
                        }
                        let (mime, bytes) = read_screenshot(root, &owner, reference)?;
                        return Ok(json!({"item": item, "mimeType": mime, "bytes": STANDARD.encode(bytes)}));
                    }
                    items.push(item);
                }
            }
            check!(screenshot_id.is_none(), "Screenshot not found in this style.", 404);
            Ok(items.into())
        })
    }

    pub fn reference(
        &self,
        scope: Option<&str>,
        action: &str,
        input: &Value,
        actor: &str,
    ) -> Result<Value> {
        self.run(|root| {
            let mut data = scope_data(root, scope)?;
            let result = change_reference(root, &mut data, action, input)?;
            save_scope(
                root,
                &mut data,
                actor,
                format!("Style reference · {action}"),
            )?;
            Ok(result)
        })
    }

    pub fn reference_path(&self, scope: Option<&str>, id: &str) -> Result<PathBuf> {
        self.run(|root| resolved_reference_path(root, &scope_data(root, scope)?, &id.into()))
    }

    pub fn upload_reference(
        &self,
        scope: Option<&str>,
        input: &Value,
        source: impl Read,
    ) -> Result<Value> {
        let mut fields = reference_fields(input)?;
        let name = file_name(s(&input["name"]))?;
        if let Some(id) = scope {
            let file =
                self.add_file(id, &json!({"name": name, "kind": "asset"}), source, "user")?;
            fields["fileId"] = file["id"].clone();
            return self.reference(scope, "add", &fields, "user");
        }
        let dir = self.run(upload_folder)?;
        let temp = files::upload(&dir, source)?.into_temp_path();
        self.run(|root| {
            let mut data = config(root)?;
            check!(
                upload_folder(root)? == dir,
                "Workspace moved during upload",
                409
            );
            let published = publish_upload(&temp, &dir, name)?;
            let path = format!(
                "{REFERENCE_FOLDER}/{}",
                published.file_name().unwrap_or_default().to_string_lossy()
            );
            let reference = add_reference(root, &mut data, &fields, &json!({"path": path}))?;
            save_scope(root, &mut data, "user", "Added style reference")?;
            Ok(reference)
        })
    }

    pub fn propose(&self, scope: Option<&str>, input: &Value, actor: &str) -> Result<Value> {
        self.run(|root| {
            let mut data = scope_data(root, scope)?;
            let inherited = inherited_style(root, &data)?;
            check!(
                scope.is_none() || !inherited.is_null(),
                "Reconnect the project before proposing production style.",
                409
            );
            check!(input.is_object(), "Provide style proposal details");
            let mut proposal = json!({"id": uuid(), "createdAt": now()});
            merge(&mut proposal, &proposed_fields(input, &data["id"])?);
            merged_style(&data["style"], &proposal["style"])?;
            proposal["seal"] = signature(root, &data, &proposal, &inherited)?.into();
            data["proposal"] = proposal;
            save_scope(root, &mut data, actor, "Proposed style changes")?;
            Ok(public_style_with_inherited(root, &data, &inherited)["proposal"].clone())
        })
    }

    pub fn decide(&self, scope: Option<&str>, proposal_id: &str, decision: &str) -> Result<Value> {
        self.run(|root| {
            let mut data = scope_data(root, scope)?;
            let inherited = inherited_style(root, &data)?;
            check!(
                !proposal_id.is_empty() && data["proposal"]["id"] == proposal_id,
                "Proposal changed. Refresh and retry.",
                409
            );
            check!(
                matches!(decision, "approve" | "dismiss"),
                "Choose approve or dismiss"
            );
            let summary = if decision == "approve" {
                check!(
                    !proposal_stale(root, &data, &inherited),
                    "Style, source or specimen changed. Request a fresh proposal.",
                    409
                );
                data["style"] = merged_style(&data["style"], &data["proposal"]["style"])?;
                "Approved style changes"
            } else {
                "Dismissed style proposal"
            };
            data["proposal"] = Value::Null;
            save_scope(root, &mut data, "user", summary)?;
            Ok(json!({}))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_screenshot_types_and_size_boundaries() -> Result<()> {
        let mut png = vec![0; MAX_SCREENSHOT];
        png[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        assert_eq!(
            screenshot_type("visuals", "Example.PNG", Some(&png))?,
            "image/png"
        );
        png.push(0);
        assert!(
            screenshot_type("visuals", "Example.PNG", Some(&png))
                .unwrap_err()
                .to_string()
                .contains("16 MB")
        );
        assert_eq!(
            screenshot_type("voice", "shot.jpeg", Some(b"\xff\xd8\xff"))?,
            "image/jpeg"
        );
        assert_eq!(
            screenshot_type("voice", "shot.webp", Some(b"RIFF\x00\x00\x00\x00WEBP"))?,
            "image/webp"
        );
        assert!(screenshot_type("voice", "shot.webp", Some(b"RIFF\x00\x00\x00\x00WEB")).is_err());
        assert!(screenshot_type("voice", "shot.gif", None).is_err());
        Ok(())
    }

    #[test]
    fn persisted_references_reject_metadata_injection() -> Result<()> {
        let file = json!({
            "id": "reference", "version": "one", "status": "missing", "title": "Brand", "role": "example",
            "instructions": "", "path": "Style references/Example.png", "stamp": null, "size": 0, "styleField": "visuals"
        });
        validate_style_data(&mut json!({"references": [file]}))?;
        for (key, value) in [
            ("path", json!("Style references/nested/Example.png")),
            ("path", json!("Style references/../Example.png")),
            ("stamp", json!("unexpected")),
            ("fileId", json!("belongs-in-manifest-only")),
            ("findings", json!("not analyzed")),
            ("styleField", json!("delegation")),
            ("size", json!(-1)),
        ] {
            let mut changed = file.clone();
            changed[key] = value;
            assert!(
                validate_style_data(&mut json!({"references": [changed]})).is_err(),
                "{key}"
            );
        }
        assert!(validate_style_data(&mut json!({"references": [file, file]})).is_err());
        assert!(validate_style_data(&mut json!({"references": null})).is_err());
        Ok(())
    }

    #[test]
    fn deck_signature_includes_dependent_file_changes() -> Result<()> {
        let mut data = json!({
            "id": "owner", "template": "blank", "style": {},
            "references": [{"id": "reference", "version": "version", "status": "analyzed"}],
            "files": [{"id": "deck", "path": "Drafts/Slides/example/index.html", "kind": "draft", "stamp": "same"}]
        });
        let proposal = json!({
            "id": "proposal", "sources": [{"id": "reference", "version": "version"}],
            "specimens": [{"projectId": "owner", "fileId": "deck"}]
        });
        let root = Path::new("");
        let seal = signature(root, &data, &proposal, &json!({}))?;
        data["files"][0]["changedAt"] = "2026-01-02T03:04:05.678Z".into();
        assert_ne!(signature(root, &data, &proposal, &json!({}))?, seal);
        Ok(())
    }

    #[test]
    fn project_reference_uses_new_identity_after_restore() -> Result<()> {
        let root = Path::new("");
        let mut data = json!({
            "id": "owner", "files": [],
            "references": [{
                "id": "reference", "version": "original", "status": "analyzed", "title": "Brand", "role": "example",
                "instructions": "", "findings": "Use blue.", "path": "Assets/reference.png", "stamp": "same", "fileId": "old"
            }]
        });
        assert!(refresh_references(root, &mut data)?);
        let missing = &data["references"][0];
        assert_eq!(missing["status"], "missing");
        assert_eq!(missing["fileId"], "old");
        assert!(missing.get("findings").is_none());
        let version = missing["version"].clone();
        validate_style_data(&mut data)?;
        data["files"] =
            json!([{"path": "Assets/reference.png", "stamp": "same", "id": "restored"}]);
        assert!(refresh_references(root, &mut data)?);
        let restored = &data["references"][0];
        assert_eq!(restored["status"], "new");
        assert_eq!(restored["fileId"], "restored");
        assert_ne!(restored["version"], version);
        assert!(!refresh_references(root, &mut data)?);
        validate_style_data(&mut data)?;
        Ok(())
    }
}
