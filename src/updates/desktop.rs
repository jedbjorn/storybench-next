use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use flate2::read::MultiGzDecoder;
use serde_json::Value;
use tempfile::{Builder, TempDir};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

use super::Offer;

const WINDOWS_ASSET: &str = "Storybench-Setup-x64.exe";
const LINUX_ASSET: &str = "Storybench-Linux-x64.tar.gz";
const MAC_ASSET: &str = "Storybench-macOS.dmg";
const MAC_INSTALLER: &str = "scripts/install-macos.sh";
const MAC_APP: &str = "Storybench Next.app";

#[derive(Clone, Copy)]
pub(super) enum Platform {
    Windows,
    Linux,
    Mac,
    Other,
}

impl Platform {
    pub(super) fn asset(self) -> &'static str {
        match self {
            Self::Windows => WINDOWS_ASSET,
            Self::Linux => LINUX_ASSET,
            Self::Mac => MAC_ASSET,
            Self::Other => "Storybench-source.tar.gz",
        }
    }

    pub(super) fn is_windows(self) -> bool {
        matches!(self, Self::Windows)
    }
}

pub(super) struct Environment {
    pub(super) platform: Platform,
    pub(super) resources: PathBuf,
    pub(super) home: PathBuf,
    pub(super) temporary: PathBuf,
    pub(super) tray: Option<u32>,
}

impl Environment {
    pub(super) fn local() -> Self {
        let platform = if cfg!(windows) {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Mac
        } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            Platform::Linux
        } else {
            Platform::Other
        };
        Self {
            platform,
            resources: storybench_core::resources(),
            home: dirs::home_dir().unwrap_or_default(),
            temporary: env::temp_dir(),
            tray: env::var("STORYBENCH_TRAY_PID")
                .ok()
                .and_then(|pid| pid.parse().ok()),
        }
    }

    pub(super) fn installer(&self) -> Option<Installer<'_>> {
        match self.platform {
            Platform::Windows => self.tray.map(|tray| Installer::Windows(self, tray)),
            Platform::Linux => {
                let current = self.home.join(".local/share/storybench-next/current");
                if current.join(".storybench-release").exists()
                    && current.canonicalize().ok()? == self.resources.canonicalize().ok()?
                {
                    Some(Installer::Linux(self))
                } else {
                    None
                }
            }
            Platform::Mac => {
                let contents = self.resources.parent()?;
                let app = contents.parent()?;
                if contents.ends_with("Contents")
                    && app.extension().is_some_and(|extension| extension == "app")
                    && self.resources.join(MAC_INSTALLER).is_file()
                {
                    Some(Installer::Mac(self, app))
                } else {
                    None
                }
            }
            Platform::Other => None,
        }
    }

    fn scratch(&self) -> Result<TempDir> {
        Ok(Builder::new()
            .prefix("storybench-update-")
            .tempdir_in(&self.temporary)?)
    }
}

pub(super) enum Installer<'a> {
    Windows(&'a Environment, u32),
    Linux(&'a Environment),
    Mac(&'a Environment, &'a Path),
}

impl Installer<'_> {
    pub(super) async fn run(self, bytes: Vec<u8>, offer: &Offer) -> Result<()> {
        match self {
            Self::Windows(environment, tray) => windows(environment, tray, bytes, offer).await,
            Self::Linux(environment) => linux(environment, bytes, &offer.version).await,
            Self::Mac(environment, app) => mac(environment, app, bytes, &offer.version).await,
        }
    }
}

async fn linux(environment: &Environment, bytes: Vec<u8>, version: &str) -> Result<()> {
    let scratch = environment.scratch()?;
    let version = version.to_owned();
    let (scratch, root) = tokio::task::spawn_blocking(move || {
        tar::Archive::new(MultiGzDecoder::new(bytes.as_slice())).unpack(scratch.path())?;
        let root = archive_root(scratch.path())?;
        let meta: Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
        ensure!(
            meta["name"] == "storybench-next"
                && meta["version"].as_str() == version.strip_prefix('v'),
            "Incorrect source release."
        );
        Ok::<_, anyhow::Error>((scratch, root))
    })
    .await??;

    let mut command = Command::new("/bin/bash");
    command
        .args(["install.sh", "--no-open"])
        .current_dir(root)
        .env("HOME", &environment.home)
        .env("STORYBENCH_STAGE_UPDATE", "1");
    run(&mut command, Duration::from_secs(300)).await?;
    drop(scratch);
    Ok(())
}

fn archive_root(directory: &Path) -> Result<PathBuf> {
    if directory.join("package.json").is_file() {
        return Ok(directory.to_owned());
    }
    let mut entries = fs::read_dir(directory)?;
    if let Some(entry) = entries.next().transpose()?
        && entry.file_type()?.is_dir()
        && entries.next().is_none()
    {
        return Ok(entry.path());
    }
    bail!("Incorrect source release.")
}

async fn mac(environment: &Environment, app: &Path, bytes: Vec<u8>, version: &str) -> Result<()> {
    let scratch = environment.scratch()?;
    let image = scratch.path().join(MAC_ASSET);
    let mounted = scratch.path().join("mounted");
    tokio::fs::create_dir(&mounted).await?;
    tokio::fs::write(&image, bytes).await?;

    run(
        Command::new("/usr/bin/hdiutil")
            .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
            .arg(&mounted)
            .arg(&image),
        Duration::from_secs(90),
    )
    .await?;
    let result = run(
        Command::new("/bin/bash")
            .arg(environment.resources.join(MAC_INSTALLER))
            .arg("--update-app")
            .arg(app)
            .arg(mounted.join(MAC_APP))
            .arg(version.trim_start_matches('v'))
            .env("STORYBENCH_STAGE_UPDATE", "1"),
        Duration::from_secs(300),
    )
    .await;
    if run(
        Command::new("/usr/bin/hdiutil").arg("detach").arg(&mounted),
        Duration::from_secs(30),
    )
    .await
    .is_err()
        && let Err(error) = run(
            Command::new("/usr/bin/hdiutil")
                .args(["detach", "-force"])
                .arg(&mounted),
            Duration::from_secs(30),
        )
        .await
    {
        let recovery = scratch.keep();
        return result.and(Err(error).with_context(|| {
            format!(
                "Could not detach the Storybench update image in {}.",
                recovery.display()
            )
        }));
    }
    result
}

async fn windows(
    environment: &Environment,
    tray: u32,
    bytes: Vec<u8>,
    offer: &Offer,
) -> Result<()> {
    const FAILURE: &str = "Could not verify the Windows installer and its publisher.";
    let scratch = environment.scratch()?;
    let file = scratch.path().join(WINDOWS_ASSET);
    tokio::fs::write(&file, bytes).await?;

    let system = env::var_os("SystemRoot").context(FAILURE)?;
    let shell = Path::new(&system).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = Command::new(shell);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut verifier = command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(environment.resources.join("scripts/windows/update.ps1"))
        .arg(file)
        .arg(&offer.hash)
        .arg(tray.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context(FAILURE)?;
    let mut lines = BufReader::new(verifier.stdout.take().expect("piped verifier stdout")).lines();
    let ready = timeout(Duration::from_secs(65), async {
        while let Some(line) = lines.next_line().await? {
            if line == "READY" {
                return Ok(());
            }
        }
        bail!(FAILURE);
    })
    .await;
    if !matches!(ready, Ok(Ok(()))) {
        let _ = verifier.kill().await;
        return Err(anyhow::anyhow!(FAILURE));
    }
    // The verified Setup worker owns this directory after sending READY.
    let _ = scratch.keep();
    tokio::spawn(async move {
        let _ = verifier.wait().await;
    });
    Ok(())
}

async fn run(command: &mut Command, limit: Duration) -> Result<()> {
    let output = timeout(
        limit,
        command.stdin(Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .context("Storybench update installer timed out.")??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "Storybench update installer failed ({}). {}",
            output.status,
            stderr.trim()
        );
    }
    Ok(())
}
