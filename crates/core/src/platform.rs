use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use crate::Result;

const PICKER_TITLE: &str = "Import into Source · originals are moved";
const PICKER_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PROCESS_BUFFER: u64 = 4 << 20;
type Environment = HashMap<String, String>;

fn home() -> PathBuf {
    env::home_dir().unwrap_or_default()
}

pub fn root_path(value: Option<&Path>) -> PathBuf {
    let path = value
        .filter(|path| !path.as_os_str().is_empty())
        .map(Path::to_owned)
        .or_else(|| {
            env::var_os("STORYBENCH_ROOT")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| home().join("Storybench"));

    let absolute = std::path::absolute(&path).unwrap_or(path);
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir if resolved.has_root() => {
                resolved.pop();
            }
            component => resolved.push(component.as_os_str()),
        }
    }
    resolved
}

pub fn resources() -> PathBuf {
    let exe = env::current_exe().ok();
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let development = workspace.canonicalize().unwrap_or(workspace);
    locate_resources(exe.as_deref(), &development)
}

fn locate_resources(exe: Option<&Path>, development: &Path) -> PathBuf {
    let mut candidates = Vec::new();
    let beside = exe.and_then(Path::parent);
    if let Some(beside) = beside {
        candidates.extend([
            beside.to_owned(),
            beside.join("Resources"),
            beside.join("resources"),
            beside.join("app"),
        ]);
        if let Some(parent) = beside.parent() {
            candidates.extend([
                parent.join("Resources"),
                parent.join("resources"),
                parent.join("app"),
                parent.join("share/storybench-next"),
                parent.join("share/storybench"),
            ]);
        }
        // A custom Cargo target directory can be nested inside the source checkout.
        candidates.extend(
            beside
                .ancestors()
                .filter(|dir| dir.join("Cargo.toml").is_file() && dir.join(".git").exists())
                .map(Path::to_owned),
        );
    }
    candidates.push(development.to_owned());
    candidates
        .into_iter()
        .find(|dir| dir.join("web/index.html").is_file() && dir.join("plugins").is_dir())
        .or_else(|| beside.map(Path::to_owned))
        .unwrap_or_else(|| development.to_owned())
}

fn process_env() -> Environment {
    env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

pub fn runtime_env() -> Environment {
    let env = process_env();
    #[cfg(target_os = "macos")]
    return mac_environment(env, cfg!(target_arch = "x86_64"));
    #[cfg(windows)]
    return windows_environment(env, env::current_exe().ok().as_deref());

    #[cfg(not(any(windows, target_os = "macos")))]
    env
}

#[cfg(any(test, target_os = "macos"))]
fn mac_environment(mut env: Environment, intel: bool) -> Environment {
    let brew = if intel {
        ["/usr/local/bin", "/opt/homebrew/bin"]
    } else {
        ["/opt/homebrew/bin", "/usr/local/bin"]
    };
    let path = env
        .get("PATH")
        .filter(|path| !path.is_empty())
        .map_or("/usr/bin:/bin:/usr/sbin:/sbin", String::as_str);
    let mut dirs = Vec::new();
    for dir in path.split(':').filter(|dir| !dir.is_empty()).chain(brew) {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    env.insert("PATH".into(), dirs.join(":"));
    env
}

#[cfg(windows)]
pub fn windows_env_value<'a>(env: &'a Environment, name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

#[cfg(windows)]
fn windows_path_dirs(value: Option<&str>) -> impl Iterator<Item = &Path> {
    value
        .unwrap_or_default()
        .split(';')
        .map(str::trim)
        .map(|dir| {
            dir.strip_prefix('"')
                .and_then(|dir| dir.strip_suffix('"'))
                .unwrap_or(dir)
        })
        .map(Path::new)
        .filter(|dir| dir.has_root())
}

pub mod runtime_env {
    use std::path::{Path, PathBuf};

    /// Installed PATH prefixes and optional OCR data, without the caller's
    /// environment. The installer places app/ and media/ side by side.
    pub fn windows_tools(runtime: &Path, resources: &Path) -> (Vec<PathBuf>, Option<PathBuf>) {
        let mut prefixes = vec![runtime.to_owned()];
        let beside = runtime.join("media");
        let parent = runtime.parent().unwrap_or(runtime).join("media");
        let installed = resources.join("media");
        let media = [&beside, &installed, &parent]
            .into_iter()
            .find(|path| path.is_dir())
            .unwrap_or(&parent);
        prefixes.extend(
            [
                "ffmpeg/bin",
                "poppler/Library/bin",
                "production/python/Scripts",
                "production/uv",
                "production/ucrt64/bin",
            ]
            .into_iter()
            .map(|dir| media.join(dir))
            .filter(|dir| dir.exists()),
        );
        let tessdata = media.join("production/ucrt64/share/tessdata");
        (prefixes, tessdata.exists().then_some(tessdata))
    }
}

#[cfg(windows)]
fn windows_environment(mut env: Environment, exe: Option<&Path>) -> Environment {
    let dirs: Vec<_> = windows_path_dirs(windows_env_value(&env, "PATH"))
        .map(Path::to_owned)
        .collect();
    env.retain(|key, _| !key.eq_ignore_ascii_case("PATH"));
    let (mut prefixes, tessdata) = exe
        .and_then(Path::parent)
        .map(|runtime| runtime_env::windows_tools(runtime, &resources()))
        .unwrap_or_default();
    if let Some(tessdata) = tessdata
        && windows_env_value(&env, "TESSDATA_PREFIX")
            .unwrap_or("")
            .is_empty()
    {
        env.retain(|key, _| !key.eq_ignore_ascii_case("TESSDATA_PREFIX"));
        env.insert("TESSDATA_PREFIX".into(), tessdata.to_string_lossy().into());
    }
    let names: Vec<_> = prefixes
        .iter()
        .map(|dir| dir.to_string_lossy().replace('/', "\\").to_lowercase())
        .collect();
    prefixes.extend(
        dirs.into_iter().filter(|dir| {
            !names.contains(&dir.to_string_lossy().replace('/', "\\").to_lowercase())
        }),
    );
    let path = prefixes
        .iter()
        .map(|dir| dir.to_string_lossy().replace('/', "\\"))
        .collect::<Vec<_>>()
        .join(";");
    env.insert("PATH".into(), path);
    env
}

pub fn executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};

        let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // Same access check as fs.accessSync(..., X_OK), including ACLs.
        unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(windows)]
    true
}

pub fn chromium_executable() -> Option<PathBuf> {
    if let Some(path) = env::var_os("CHROMIUM").filter(|path| !path.is_empty()) {
        return Some(path.into());
    }
    #[cfg(target_os = "macos")]
    let env = runtime_env();
    #[cfg(not(target_os = "macos"))]
    let env = process_env();
    let home = home();
    system_browsers(&env, &home)
        .into_iter()
        .find(|path| executable(path))
        .or_else(|| chromium_bundle(&env, &home, &resources()))
}

#[cfg(target_os = "macos")]
fn system_browsers(env: &Environment, home: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let apps = [PathBuf::from("/Applications"), home.join("Applications")];
    for app in [
        "Google Chrome",
        "Chromium",
        "Brave Browser",
        "Microsoft Edge",
    ] {
        for dir in &apps {
            candidates.push(dir.join(format!("{app}.app/Contents/MacOS/{app}")));
        }
    }
    if let Some(path) = env.get("PATH") {
        candidates.extend(
            env::split_paths(path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join("chromium")),
        );
    }
    candidates
}

#[cfg(target_os = "linux")]
fn system_browsers(_env: &Environment, _home: &Path) -> Vec<PathBuf> {
    [
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium-browser",
    ]
    .map(PathBuf::from)
    .into()
}

#[cfg(windows)]
fn system_browsers(env: &Environment, home: &Path) -> Vec<PathBuf> {
    let places = [
        ("Google/Chrome", "chrome.exe"),
        ("Chromium", "chrome.exe"),
        ("BraveSoftware/Brave-Browser", "brave.exe"),
        ("Microsoft/Edge", "msedge.exe"),
    ];
    let lookup = |name| windows_env_value(env, name).filter(|value| !value.is_empty());
    let drive = lookup("SYSTEMDRIVE")
        .or_else(|| {
            let path = Path::new(lookup("SYSTEMROOT")?);
            match path.components().next()? {
                Component::Prefix(prefix) => prefix.as_os_str().to_str(),
                _ => None,
            }
        })
        .unwrap_or("C:");
    let drive = PathBuf::from(format!("{}\\", drive.trim_end_matches(['\\', '/'])));
    let roots = [
        lookup("PROGRAMFILES")
            .map(PathBuf::from)
            .unwrap_or_else(|| drive.join("Program Files")),
        lookup("PROGRAMFILES(X86)")
            .map(PathBuf::from)
            .unwrap_or_else(|| drive.join("Program Files (x86)")),
        lookup("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Local")),
    ];
    let mut candidates = Vec::new();
    for (app, name) in places {
        for root in roots.iter().filter(|root| root.has_root()) {
            candidates.push(root.join(app).join("Application").join(name));
        }
    }
    for dir in windows_path_dirs(lookup("PATH")) {
        candidates.extend(["chrome.exe", "brave.exe", "msedge.exe"].map(|name| dir.join(name)));
    }
    candidates
}

#[cfg(target_os = "macos")]
const CHROMIUM_LAYOUTS: &[&str] = &[
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
];
#[cfg(target_os = "linux")]
const CHROMIUM_LAYOUTS: &[&str] = &[
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-linux64/chrome-headless-shell",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome",
    "chromium",
    "chrome-headless-shell",
];
#[cfg(windows)]
const CHROMIUM_LAYOUTS: &[&str] = &[
    "chrome-win64/chrome.exe",
    "chrome-win/chrome.exe",
    "chrome-headless-shell-win64/chrome-headless-shell.exe",
    "chrome.exe",
    "chrome-headless-shell.exe",
];

fn chromium_bundle(env: &Environment, home: &Path, resources: &Path) -> Option<PathBuf> {
    let mut roots = vec![
        resources.join("chromium"),
        resources.join("browsers"),
        resources.join("media/chromium"),
    ];
    match env
        .get("PLAYWRIGHT_BROWSERS_PATH")
        .filter(|path| !path.is_empty())
    {
        Some(path) if path == "0" => {
            roots.push(resources.join("node_modules/playwright-core/.local-browsers"))
        }
        Some(path) => roots.push(PathBuf::from(path)),
        None => {
            #[cfg(target_os = "linux")]
            roots.push(
                env.get("XDG_CACHE_HOME")
                    .filter(|path| !path.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".cache"))
                    .join("ms-playwright"),
            );
            #[cfg(target_os = "macos")]
            roots.push(home.join("Library/Caches/ms-playwright"));
            #[cfg(windows)]
            roots.push(
                windows_env_value(env, "LOCALAPPDATA")
                    .filter(|path| !path.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join("AppData/Local"))
                    .join("ms-playwright"),
            );
        }
    }
    roots.into_iter().find_map(|root| {
        let find = |dir: &Path| {
            CHROMIUM_LAYOUTS
                .iter()
                .map(|name| dir.join(name))
                .find(|path| executable(path))
        };
        find(&root).or_else(|| {
            let entries = fs::read_dir(&root).ok()?;
            let mut versions: Vec<_> = entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name();
                    let name = name.to_str()?;
                    let (full, revision) = if let Some(revision) = name.strip_prefix("chromium-") {
                        (true, revision)
                    } else {
                        (false, name.strip_prefix("chromium_headless_shell-")?)
                    };
                    Some(((full, revision.parse::<u64>().ok()?), entry.path()))
                })
                .collect();
            versions.sort_unstable_by_key(|(version, _)| std::cmp::Reverse(*version));
            versions.into_iter().find_map(|(_, dir)| find(&dir))
        })
    })
}

#[cfg(unix)]
pub fn open_local(target: &str) -> Result<()> {
    use std::os::unix::process::CommandExt;

    let program = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    };
    let mut command = Command::new(program);
    command
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Start a new session so app and stdio shutdown cannot signal the OS opener.
    unsafe {
        command.pre_exec(|| {
            (libc::setsid() != -1)
                .then_some(())
                .ok_or_else(io::Error::last_os_error)
        })
    };
    let mut child = command.spawn()?;
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(windows)]
fn powershell() -> Command {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let system = env::var_os("SYSTEMROOT")
        .filter(|path| !path.is_empty())
        .map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let mut command = Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
    command
        .args(["-NoLogo", "-NoProfile", "-NonInteractive"])
        .creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(windows)]
pub fn open_local(target: &str) -> Result<()> {
    let mut command = powershell();
    command
        .args([
            "-Command",
            "Start-Process -FilePath $env:STORYBENCH_OPEN_TARGET -ErrorAction Stop",
        ])
        .env("STORYBENCH_OPEN_TARGET", target);
    command_output(command, Duration::from_secs(10), false)?;
    Ok(())
}

fn read_output(stream: impl Read) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream.take(PROCESS_BUFFER + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > PROCESS_BUFFER {
        return Err(io::Error::other("Desktop command output exceeded 4 MiB"));
    }
    Ok(bytes)
}

fn command_output(mut command: Command, timeout: Duration, picker: bool) -> Result<Vec<u8>> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let out = child.stdout.take().expect("piped stdout");
    let err = child.stderr.take().expect("piped stderr");
    let (results, readers) = mpsc::channel();
    let stdout = results.clone();
    thread::spawn(move || {
        let _ = stdout.send((true, read_output(out)));
    });
    thread::spawn(move || {
        let _ = results.send((false, read_output(err)));
    });
    let mut output = None;
    let mut diagnostics = None;
    let started = Instant::now();
    loop {
        for (is_stdout, result) in readers.try_iter() {
            match result {
                Ok(bytes) if is_stdout => output = Some(bytes),
                Ok(bytes) => diagnostics = Some(bytes),
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error.into());
                }
            }
        }
        if let Some(status) = child.try_wait()?
            && let (Some(out), Some(err)) = (&mut output, &diagnostics)
        {
            if status.success() {
                return Ok(std::mem::take(out));
            }
            if picker && matches!(status.code(), Some(1 | -128)) {
                return Ok(Vec::new());
            }
            anyhow::bail!(
                "{} exited with {}: {}",
                command.get_program().to_string_lossy(),
                status,
                String::from_utf8_lossy(err).trim()
            );
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("{} timed out", command.get_program().to_string_lossy());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

// Adjacent slashes cannot occur inside a path built from GTK file components.
#[cfg(target_os = "linux")]
const ZENITY_SEPARATOR: &str = "//";

#[cfg(unix)]
fn decode_picker_url(path: &str) -> Result<PathBuf> {
    // Both NSURL and QUrl escape line breaks and literal percent signs. Decode
    // once, after separating records, so %250A stays a literal %0A.
    let mut decoded = Vec::with_capacity(path.len());
    let mut bytes = path.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut digit = || {
                bytes
                    .next()
                    .and_then(|b| char::from(b).to_digit(16))
                    .ok_or_else(|| anyhow::anyhow!("Invalid file URL from picker"))
            };
            decoded.push((digit()? * 16 + digit()?) as u8);
        } else {
            decoded.push(byte);
        }
    }
    Ok(String::from_utf8(decoded)?.into())
}

#[cfg(any(windows, test))]
fn windows_picker_paths(output: &str) -> Vec<PathBuf> {
    output
        .lines()
        .map(PathBuf::from)
        .filter(|path| path.has_root())
        .collect()
}

#[cfg(unix)]
fn unix_picker_paths(output: &str) -> Result<Vec<PathBuf>> {
    // Zenity prints absolute paths with one final LF. CR and LF anywhere
    // before that, even immediately before a slash, are filename bytes.
    #[cfg(target_os = "linux")]
    if output.starts_with('/') {
        return Ok(output
            .strip_suffix('\n')
            .unwrap_or(output)
            .split(ZENITY_SEPARATOR)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .collect());
    }

    // Only the URL-producing choosers use line-oriented records.
    output
        .lines()
        .filter_map(|line| line.strip_prefix("file://"))
        .filter(|path| path.starts_with('/'))
        .map(decode_picker_url)
        .collect()
}

pub fn pick_files() -> Result<Vec<PathBuf>> {
    let out = command_output(picker_command()?, PICKER_TIMEOUT, true)?;
    // A replacement character from lossy decoding could name another file.
    let output = std::str::from_utf8(&out)?;
    #[cfg(windows)]
    return Ok(windows_picker_paths(output));
    #[cfg(unix)]
    unix_picker_paths(output)
}

#[cfg(windows)]
fn picker_command() -> Result<Command> {
    let mut command = powershell();
    command
        .args([
            "-STA",
            "-Command",
            concat!(
                "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ",
                "Add-Type -AssemblyName System.Windows.Forms; ",
                "$d = New-Object System.Windows.Forms.OpenFileDialog; ",
                "$d.Multiselect = $true; ",
                "$d.Title = $env:STORYBENCH_PICKER_TITLE; ",
                "if ($d.ShowDialog() -eq 'OK') { $d.FileNames }",
            ),
        ])
        .env("STORYBENCH_PICKER_TITLE", PICKER_TITLE);
    Ok(command)
}

#[cfg(target_os = "macos")]
fn picker_command() -> Result<Command> {
    let mut command = Command::new("/usr/bin/osascript");
    command.args([
        "-e", "use framework \"Foundation\"",
        "-e", "use scripting additions",
        "-e", &format!("set picked to choose file with prompt \"{PICKER_TITLE}\" with multiple selections allowed"),
        "-e", "set out to \"\"",
        "-e", "repeat with f in picked",
        "-e", "set pickedURL to current application's NSURL's fileURLWithPath:(POSIX path of f)",
        "-e", "set out to out & (pickedURL's absoluteString() as text) & linefeed",
        "-e", "end repeat",
        "-e", "return out",
    ]);
    Ok(command)
}

#[cfg(target_os = "linux")]
fn picker_command() -> Result<Command> {
    let path = env::var_os("PATH")
        .filter(|path| !path.is_empty())
        .unwrap_or_else(|| "/usr/bin:/bin".into());
    let find = |name| {
        env::split_paths(&path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(name))
            .find(|path| executable(path))
    };
    if let Some(kdialog) = find("kdialog") {
        let mut command = Command::new(kdialog);
        command
            .args(["--title", PICKER_TITLE, "--getopenurl"])
            .arg(
                env::var_os("HOME")
                    .filter(|home| !home.is_empty())
                    .unwrap_or_else(|| "/".into()),
            )
            .args(["--multiple", "--separate-output"]);
        return Ok(command);
    }
    if let Some(zenity) = find("zenity") {
        let mut command = Command::new(zenity);
        command.args([
            "--file-selection",
            "--multiple",
            &format!("--separator={ZENITY_SEPARATOR}"),
            &format!("--title={PICKER_TITLE}"),
        ]);
        return Ok(command);
    }
    Err(crate::error(
        501,
        "No file picker found. Install kdialog or zenity, or ask your agent to import.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_resources(path: &Path) -> io::Result<()> {
        fs::create_dir_all(path.join("web"))?;
        fs::create_dir_all(path.join("plugins"))?;
        fs::write(path.join("web/index.html"), "")
    }

    #[test]
    fn searches_desktop_resources_before_development_checkout() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let app = temp.path().join("Storybench");
        let developer = temp.path().join("dev");
        let contents = app.join("Contents");
        let beside = contents.join("MacOS");
        let installed = contents.join("Resources");
        let exe = beside.join("storybench");
        fixture_resources(&installed)?;
        fixture_resources(&developer)?;
        assert_eq!(locate_resources(Some(&exe), &developer), installed);
        fixture_resources(&beside)?;
        assert_eq!(locate_resources(Some(&exe), &developer), beside);
        assert_eq!(locate_resources(None, &developer), developer);
        Ok(())
    }

    #[test]
    fn mac_tools_preserve_existing_path_order() {
        let input = Environment::from([
            ("PATH".into(), "/custom:/usr/bin".into()),
            ("LANG".into(), "en_US.UTF-8".into()),
        ]);
        assert_eq!(
            mac_environment(input.clone(), false)["PATH"],
            "/custom:/usr/bin:/opt/homebrew/bin:/usr/local/bin"
        );
        let result = mac_environment(input, true);
        assert_eq!(
            result["PATH"],
            "/custom:/usr/bin:/usr/local/bin:/opt/homebrew/bin"
        );
        assert_eq!(result["LANG"], "en_US.UTF-8");
        let input = Environment::from([("PATH".into(), "/usr/local/bin:/custom".into())]);
        assert_eq!(
            mac_environment(input, false)["PATH"],
            "/usr/local/bin:/custom:/opt/homebrew/bin"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_media_and_browser_paths_handle_installer_and_desktop_layouts() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let runtime = temp.path().join("runtime");
        let ffmpeg = temp.path().join("media/ffmpeg/bin");
        let tessdata = temp.path().join("media/production/ucrt64/share/tessdata");
        for dir in [&runtime, &ffmpeg, &tessdata] {
            fs::create_dir_all(dir)?;
        }
        let input = Environment::from([(
            "Path".into(),
            format!(
                "\"D:\\User tools\";{};relative;C:\\Windows\\System32",
                runtime.display()
            ),
        )]);
        let result = windows_environment(input, Some(&runtime.join("Storybench.exe")));
        let paths: Vec<_> = windows_path_dirs(result.get("PATH").map(String::as_str)).collect();
        assert_eq!(
            paths,
            [
                runtime.as_path(),
                ffmpeg.as_path(),
                Path::new(r"D:\User tools"),
                Path::new(r"C:\Windows\System32")
            ]
        );
        assert_eq!(Path::new(&result["TESSDATA_PREFIX"]), tessdata);
        let input = Environment::from([
            ("SystemRoot".into(), r"C:\Windows".into()),
            (
                "LOCALAPPDATA".into(),
                r"C:\Users\Reviewer\AppData\Local".into(),
            ),
            ("Path".into(), r#""D:\Browsers""#.into()),
        ]);
        let candidates = system_browsers(&input, temp.path());
        for path in [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Users\Reviewer\AppData\Local\Google\Chrome\Application\chrome.exe",
            r"D:\Browsers\chrome.exe",
        ] {
            assert!(candidates.contains(&PathBuf::from(path)), "{path}");
        }
        Ok(())
    }

    #[test]
    fn finds_most_recent_full_playwright_browser_in_disposable_cache() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let browsers = temp.path().join("browser-cache");
        let old = browsers.join("chromium-90").join(CHROMIUM_LAYOUTS[0]);
        let new = browsers.join("chromium-110").join(CHROMIUM_LAYOUTS[0]);
        for path in [&old, &new] {
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, "")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            }
        }
        let env = Environment::from([(
            "PLAYWRIGHT_BROWSERS_PATH".into(),
            browsers.to_string_lossy().into(),
        )]);
        assert_eq!(chromium_bundle(&env, temp.path(), temp.path()), Some(new));
        Ok(())
    }

    #[test]
    fn finds_package_local_playwright_browser_when_browsers_path_is_zero() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let resources = temp.path().join("app");
        let home = temp.path().join("home");
        let browser = resources
            .join("node_modules/playwright-core/.local-browsers/chromium-110")
            .join(CHROMIUM_LAYOUTS[0]);
        fs::create_dir_all(browser.parent().unwrap())?;
        fs::write(&browser, "")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&browser, fs::Permissions::from_mode(0o700))?;
        }
        assert_eq!(
            chromium_bundle(&Environment::new(), &home, &resources),
            None
        );
        let env = Environment::from([("PLAYWRIGHT_BROWSERS_PATH".into(), "0".into())]);
        assert_eq!(chromium_bundle(&env, &home, &resources), Some(browser));
        Ok(())
    }

    #[test]
    fn picker_windows_removes_only_line_endings() {
        let root = if cfg!(windows) {
            "C:\\Takes\\"
        } else {
            "/Takes/"
        };
        let first = format!("{root}夏.mov\u{a0}");
        let second = format!("{root}Clip 🎬.mp4 ");
        let output = format!("{first}\r\nrelative\n {first}\r\n{second}\n");
        assert_eq!(
            windows_picker_paths(&output),
            [PathBuf::from(first), PathBuf::from(second)]
        );
        assert!(windows_picker_paths("").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn picker_keeps_selected_trailing_space_with_both_files_present() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let selected = dir.path().join("take.mov ");
        let other = dir.path().join("take.mov");
        fs::write(&selected, "selected")?;
        fs::write(&other, "other")?;
        let base = dir.path().to_str().unwrap();
        let url = base.replace('%', "%25").replace(' ', "%20");
        let outputs = [
            // QUrl displays spaces. NSURL escapes them and osascript adds an LF.
            format!("file://{url}/take.mov \n"),
            format!("file://{url}/take.mov%20\n\n"),
            #[cfg(target_os = "linux")]
            format!("{base}/take.mov \n"),
        ];
        for output in outputs {
            let paths = unix_picker_paths(&output)?;
            assert_eq!(paths, std::slice::from_ref(&selected));
            assert_eq!(fs::read_to_string(&paths[0])?, "selected");
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn picker_file_urls_separate_before_decoding() -> Result<()> {
        let outputs = [
            "file:///tmp/été%0A/other.mov%0D\nfile:///tmp/%250A+%23%3F%09 \n",
            "file:///tmp/%C3%A9t%C3%A9%0A/other.mov%0D\nfile:///tmp/%250A+%23%3F%09%20\n\n",
        ];
        for output in outputs {
            assert_eq!(
                unix_picker_paths(output)?,
                [
                    PathBuf::from("/tmp/été\n/other.mov\r"),
                    PathBuf::from("/tmp/%0A+#?\t ")
                ]
            );
        }
        assert!(unix_picker_paths("file:///tmp/%FF\n").is_err());
        assert!(unix_picker_paths("file:///tmp/%0\n").is_err());
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn picker_zenity_keeps_newlines_inside_each_selection() -> Result<()> {
        assert_eq!(
            unix_picker_paths("/tmp/take.mov\n/tmp/other.mov\n")?,
            [PathBuf::from("/tmp/take.mov\n/tmp/other.mov")]
        );
        let output = "/tmp/été\n/other.mov\r\n///tmp/🎬.mov \t///tmp/last\r\n";
        assert_eq!(
            unix_picker_paths(output)?,
            [
                PathBuf::from("/tmp/été\n/other.mov\r\n"),
                PathBuf::from("/tmp/🎬.mov \t"),
                PathBuf::from("/tmp/last\r")
            ]
        );
        assert!(unix_picker_paths("")?.is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn picker_cancel_discards_any_output() -> Result<()> {
        let mut cancel = Command::new("/bin/sh");
        cancel.args(["-c", "echo file:///tmp/take.mov; exit 1"]);
        let output = command_output(cancel, Duration::from_secs(2), true)?;
        assert!(unix_picker_paths(std::str::from_utf8(&output)?)?.is_empty());
        Ok(())
    }
}
