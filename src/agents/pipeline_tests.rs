use super::*;
use std::{fs, process::Command};

#[test]
fn powershell_uses_installer_media_and_keeps_the_callers_path() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let install = temp.path().join("Studio's $tools α");
    let app = install.join("app");
    fs::create_dir_all(&app)?;
    fs::write(app.join("storybench.exe"), "")?;
    let windows = |path: &Path| {
        path.to_string_lossy()
            .replace('/', "\\")
            .replace('\'', "''")
    };
    let prefix = format!("$env:Path = '{};", windows(&app));
    assert_eq!(windows_shell(&app, &app), format!("{prefix}' + $env:Path"));

    let media = install.join("media");
    for file in [
        "ffmpeg/bin/ffmpeg.exe",
        "poppler/Library/bin/pdfinfo.exe",
        "production/python/Scripts/python.exe",
        "production/uv/uv.exe",
        "production/ucrt64/bin/tesseract.exe",
        "production/ucrt64/share/tessdata/eng.traineddata",
    ] {
        let file = media.join(file);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, "")?;
    }
    let setup = windows_shell(&app, &app);
    let m = windows(&media);
    assert_eq!(
        setup,
        format!(
            "{prefix}{m}\\ffmpeg\\bin;{m}\\poppler\\Library\\bin;{m}\\production\\python\\Scripts;\
             {m}\\production\\uv;{m}\\production\\ucrt64\\bin;' + $env:Path\n\
             $env:TESSDATA_PREFIX = '{m}\\production\\ucrt64\\share\\tessdata'"
        )
    );
    #[cfg(windows)]
    {
        let script = format!(
            r#"$ErrorActionPreference = 'Stop'
$env:Path = ''
{setup}
foreach ($tool in 'ffmpeg','pdfinfo','python','uv','tesseract') {{
  Get-Command "$tool.exe" -CommandType Application | Out-Null
}}
if (!(Test-Path -LiteralPath "$env:TESSDATA_PREFIX\eng.traineddata")) {{ exit 1 }}"#
        );
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .current_dir(temp.path())
            .output()?;
        assert!(output.status.success(), "{output:?}");
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn mac_slide_commands_leave_bundled_python_sources_pristine() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let plugin = temp
        .path()
        .join("Storybench Next.app/Contents/Resources/plugins/storybench-slides");
    let tools = plugin.join("tools");
    let workspace = temp.path().join("Creator's $workspace");
    let source = native_plugin(PLUGINS[1])?;
    for file in [
        "tools/deck.py",
        "tools/brandkit.py",
        "tools/build.py",
        "tools/diagram.py",
        "templates/presentations.json",
        "templates/brand/brand.json",
    ] {
        let target = plugin.join(file);
        fs::create_dir_all(target.parent().unwrap())?;
        fs::copy(source.join(file), target)?;
    }
    let entry = tools.join("deck.py");
    let mut plan = json!({});
    pipeline_commands(&mut plan, &entry, &workspace, false, true);
    let prefix = format!(
        r#"env PATH="{MAC_PATH}:$PATH" python3 -B '{}'"#,
        entry.display()
    );
    let arg = quote(&workspace.to_string_lossy());
    assert_eq!(plan["init"], format!("{prefix} init {arg}"));
    assert_eq!(plan["check"], format!("{prefix} check --deep"));
    let run = |cmd: &str| -> Result<Vec<u8>> {
        let output = Command::new("/bin/sh")
            .args(["-ec", cmd])
            .current_dir(temp.path())
            .env_clear()
            .env("HOME", temp.path())
            .env("PATH", "/usr/bin:/bin")
            .output()?;
        assert!(output.status.success(), "{output:?}");
        Ok(output.stdout)
    };
    run(plan["init"].as_str().unwrap())?;
    assert!(workspace.join("presentations.json").is_file());
    pipeline_commands(&mut plan, &entry, &workspace, true, true);
    assert_eq!(plan["inspect"], format!("{prefix} show --dir {arg} --json"));
    let profile = run(plan["inspect"].as_str().unwrap())?;
    assert!(serde_json::from_slice::<Value>(&profile)?.is_object());
    assert_eq!(
        mac_shell(),
        format!("export PATH=\"{MAC_PATH}:$PATH\"\nexport PYTHONDONTWRITEBYTECODE=1")
    );
    run(&format!(
        "{}\ncd {}\npython3 -c 'import build'",
        mac_shell(),
        quote(&tools.to_string_lossy())
    ))?;
    assert!(!tools.join("__pycache__").exists());
    Ok(())
}
