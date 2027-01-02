use super::*;

#[test]
fn windows_spelling_changes_only_verbatim_drive_and_unc_prefixes() {
    for (path, expected) in [
        (r"\\?\D:\", r"D:\"),
        (r"\\?\d:\MiX", r"d:\MiX"),
        (r"\\?\UNC\studio\Share\α", r"\\studio\Share\α"),
        (r"\\studio\Share\α", r"\\studio\Share\α"),
        (r"\\?\Volume{0123}\test", r"\\?\Volume{0123}\test"),
        (r"\\?\D:relative", r"\\?\D:relative"),
    ] {
        assert_eq!(windows_path_spelling(path), expected);
        assert_eq!(
            canonical_path_spelling(Path::new(path)),
            if cfg!(windows) { expected } else { path }
        );
    }
}

#[cfg(unix)]
#[test]
fn mac_registrations_and_frames_restore_installer_tools_with_a_minimal_path() -> Result<()> {
    use std::{
        os::unix::fs::{PermissionsExt, symlink},
        process::Command,
    };

    let temp = tempfile::tempdir()?;
    let home = temp.path().join("Home α");
    let base = home.join(".local/share/storybench-next");
    let release = base.join("release-4.0.0.test");
    let current = base.join("current");
    let launcher = home.join(".local/bin/storybench-next");
    let wrapper = release.join("scripts/macos/cli");
    let binary = "Storybench Next.app/Contents/MacOS/storybench";
    let exe = release.join(binary);
    let tools = home.join("media tools");
    for file in [&launcher, &exe, &wrapper] {
        fs::create_dir_all(file.parent().unwrap())?;
    }
    fs::create_dir_all(&tools)?;
    let tool = tools.join("pdfinfo");
    fs::write(&tool, "#!/bin/sh\necho restored\n")?;
    fs::write(&wrapper, include_bytes!("../../scripts/macos/cli"))?;
    fs::write(&exe, "#!/bin/sh\nset -e\npdfinfo\nprintf '%s\\n' \"$@\"\n")?;
    for file in [&tool, &wrapper, &exe] {
        fs::set_permissions(file, fs::Permissions::from_mode(0o755))?;
    }
    fs::write(
        release.join("runtime-path"),
        format!("{}\n", tools.display()),
    )?;
    symlink(release.file_name().unwrap(), &current)?;
    // An unrelated launcher or a standalone app must not be redirected.
    fs::write(&launcher, "unrelated")?;
    assert_eq!(unix_executable(&exe, &home, true), current.join(binary));
    fs::remove_file(&launcher)?;
    symlink(current.join("scripts/macos/cli"), &launcher)?;
    let standalone = home.join("Applications").join(binary);
    fs::create_dir_all(standalone.parent().unwrap())?;
    fs::write(&standalone, "")?;
    assert_eq!(unix_executable(&standalone, &home, true), standalone);
    let selected = unix_executable(&exe, &home, true);
    assert_eq!(selected, launcher);
    let root = home.join("Studio $library");
    let mut desktop = storybench_chat::mcp_config(&root, "", &Value::Null);
    desktop["command"] = json!(selected);
    let configs = connection_configs(desktop)?;
    let mcp = format!(
        "'{}' 'mcp' '--root' '{}'",
        launcher.display(),
        root.display()
    );
    assert_eq!(
        configs[0]["config"],
        format!("codex mcp add storybench -- {mcp}")
    );
    assert_eq!(
        configs[1]["config"],
        format!("claude mcp add --scope user --transport stdio storybench -- {mcp}")
    );
    assert_eq!(
        configs[2]["config"],
        format!(
            "opencode mcp add storybench -- {mcp}\n'{}' 'skills' '--root' '{}'",
            launcher.display(),
            root.display()
        )
    );
    let config: Value = serde_json::from_str(configs[3]["config"].as_str().unwrap())?;
    let server = &config["mcpServers"]["storybench"];
    assert_eq!(
        server,
        &json!({"command": launcher, "args": ["mcp", "--root", root]})
    );

    let run = |cmd: &mut Command| -> Result<String> {
        let output = cmd
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", temp.path())
            .current_dir(temp.path())
            .output()?;
        assert!(output.status.success(), "{output:?}");
        Ok(String::from_utf8(output.stdout)?)
    };
    let mut command = Command::new(server["command"].as_str().unwrap());
    command.args(
        server["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap()),
    );
    assert_eq!(
        run(&mut command)?,
        format!("restored\nmcp\n--root\n{}\n", root.display())
    );
    let frame = frame_command_for(&selected, &root, "clip's $id");
    assert_eq!(
        run(Command::new("/bin/sh").args(["-c", &frame]))?,
        format!(
            "restored\nframe\n--root\n{}\n--project\nclip's $id\n--note\nNOTE_ID\n",
            root.display()
        )
    );
    Ok(())
}

#[test]
fn commands_bind_the_native_executable_and_preserve_arguments() -> Result<()> {
    let dir = tempfile::Builder::new()
        .prefix("Storybench α's $workspace-")
        .tempdir()?;
    let root = dir.path();
    let connections = connections(root)?;
    let data: Value = serde_json::from_str(connections[3]["config"].as_str().unwrap())?;
    let desktop = &data["mcpServers"]["storybench"];
    assert_eq!(desktop["args"], json!(["mcp", "--root", root]));
    let executable = Path::new(desktop["command"].as_str().unwrap());
    assert_eq!(
        executable.canonicalize()?,
        env::current_exe()?.canonicalize()?
    );
    for index in 0..2 {
        let config = connections[index]["config"].as_str().unwrap();
        assert!(config.ends_with(&format!(
            "-- {} 'mcp' '--root' {}",
            quote(&executable.to_string_lossy()),
            quote(&root.to_string_lossy())
        )));
    }
    let frame = frame_command(root, "scene's $id");
    assert!(frame.ends_with(&format!(
        "'frame' '--root' {} '--project' {} '--note' 'NOTE_ID'",
        quote(&root.to_string_lossy()),
        quote("scene's $id")
    )));
    Ok(())
}

#[cfg(unix)]
#[test]
fn matching_managed_install_uses_its_stable_native_path() -> Result<()> {
    let home = tempfile::tempdir()?;
    let base = home.path().join(".local/share/storybench-next");
    let release = base.join("4.0.0");
    let relative = if cfg!(target_os = "macos") {
        "Storybench Next.app/Contents/MacOS/storybench"
    } else {
        "storybench"
    };
    let executable = release.join(relative);
    fs::create_dir_all(executable.parent().unwrap())?;
    fs::write(&executable, "")?;
    std::os::unix::fs::symlink(&release, base.join("current"))?;
    assert_eq!(
        registered_executable(&executable, Some(home.path())),
        base.join("current").join(relative)
    );
    let unrelated = home.path().join("storybench");
    fs::write(&unrelated, "")?;
    assert_eq!(
        registered_executable(&unrelated, Some(home.path())),
        unrelated
    );
    Ok(())
}

#[test]
fn all_steps_and_reference_readers_use_the_shipped_plugins() -> Result<()> {
    let root = tempfile::tempdir()?;
    for (mode, plugin) in ["video", "slides"].into_iter().zip(PLUGINS) {
        let setup = pipeline(mode, "setup", root.path())?;
        assert_eq!(setup["configured"], false);
        assert!(setup["init"].as_str().unwrap().contains(" init "));
        for step in setup["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
        {
            let plan = pipeline(mode, step, root.path())?;
            assert_eq!(
                plan["skill"],
                json!(
                    native_plugin(plugin)?
                        .join("skills")
                        .join(step)
                        .join("SKILL.md")
                )
            );
            assert!(plan["check"].as_str().unwrap().ends_with(" check --deep"));
        }
        let profile = Path::new(setup["profile"].as_str().unwrap());
        fs::create_dir_all(profile.parent().unwrap())?;
        fs::write(profile, "{}")?;
        let configured = pipeline(mode, "setup", root.path())?;
        assert_eq!(configured["configured"], true);
        assert!(configured["inspect"].as_str().unwrap().ends_with(" --json"));
        assert!(configured["init"].is_null());
        assert!(pipeline(mode, "../outside", root.path()).is_err());
    }
    assert!(native_plugin("../outside").is_err());
    let publish = pipeline("video", "publish", root.path())?;
    assert!(
        publish["speech"]["transcribe"]
            .as_str()
            .unwrap()
            .contains("uv run --python 3.12 --with faster-whisper")
    );
    let instructions = publish["handoff"].to_string();
    assert!(instructions.contains("releaseAccepted=true"));
    assert!(instructions.contains("Use Canva for thumbnails whenever connected"));
    let draft = pipeline("video", "draft", root.path())?["handoff"].to_string();
    assert!(draft.contains("video_rough_cut"));
    assert!(!draft.contains("releaseAccepted=true"));
    let build = pipeline("slides", "build", root.path())?;
    assert!(
        build["handoff"]
            .to_string()
            .contains("Drafts/Slides/<version>/index.html")
    );

    let source = json!({"role": "example", "path": "a director's $cut.MOV"});
    let reference = reference_handoff_value(&source, true);
    let argv = reference["optional"]["argv"].as_array().unwrap();
    assert!(argv.contains(&json!(
        native_plugin(PLUGINS[0])?.join("tools").join("frames.py")
    )));
    assert!(argv.contains(&source["path"]));
    assert!(
        reference["report"]
            .as_str()
            .unwrap()
            .contains("shared: true")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&reference_handoff(&source, true))?,
        reference
    );
    let page = reference_handoff_value(
        &json!({"role": "requirement", "url": "https://example.invalid"}),
        false,
    );
    assert_eq!(
        page["optional"]["tool"],
        json!(native_plugin(PLUGINS[1])?.join("tools").join("ingest.py"))
    );
    assert!(page["optional"]["argv"].is_null());
    Ok(())
}

#[test]
fn skills_install_is_idempotent_and_preserves_a_custom_guide() -> Result<()> {
    let root = tempfile::tempdir()?;
    let output = install_skills(root.path())?;
    assert_eq!(install_skills(root.path())?, output);
    assert_eq!(output.as_str().unwrap().lines().count(), 2);
    let video = root
        .path()
        .join(".opencode/skills/storybench-video/SKILL.md");
    assert_eq!(
        fs::read(&video)?,
        fs::read(native_plugin(PLUGINS[0])?.join("SKILL.md"))?
    );
    fs::write(&video, "custom skill")?;
    assert!(
        install_skills(root.path())
            .unwrap_err()
            .to_string()
            .contains("Preserving existing file")
    );
    assert_eq!(fs::read_to_string(video)?, "custom skill");
    Ok(())
}
