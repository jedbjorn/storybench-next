mod admin;
mod agents;
mod canva;
mod mcp;
mod plugins;
mod postures;
mod server;
mod tailnet;
mod updates;

use std::{env, path::Path, process::ExitCode};

use anyhow::{Result, bail};
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use storybench_core::{root_path, runtime_env};
use storybench_store::Store;

#[derive(Default)]
struct Options {
    positional: Vec<String>,
    root: Option<String>,
    port: Option<String>,
    project: Option<String>,
    surface: Option<String>,
    note: Option<String>,
    output: Option<String>,
    open: Option<bool>,
    stdin_shutdown: bool,
    help: bool,
}

impl Options {
    fn parse(args: impl IntoIterator<Item = String>) -> Result<Self> {
        let mut opts = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--" => {
                    opts.positional.extend(args);
                    break;
                }
                "--help" | "-h" => opts.help = true,
                "--open" => opts.open = Some(true),
                "--no-open" => opts.open = Some(false),
                "--shutdown-on-stdin-close" => opts.stdin_shutdown = true,
                "--mac-probe" => opts.positional.push("probe".into()),
                key if key.starts_with('-') => {
                    let (key, inline) = key
                        .split_once('=')
                        .map_or((key, None), |(k, v)| (k, Some(v.to_owned())));
                    let dest = match key {
                        "--root" => &mut opts.root,
                        "--port" => &mut opts.port,
                        "--project" => &mut opts.project,
                        "--surface" => &mut opts.surface,
                        "--note" => &mut opts.note,
                        "--output" => &mut opts.output,
                        _ => bail!("Unknown option {key}"),
                    };
                    let Some(value) =
                        inline.or_else(|| args.next().filter(|v| !v.starts_with('-')))
                    else {
                        bail!("Option {key} requires a value");
                    };
                    *dest = Some(value);
                }
                _ => opts.positional.push(arg),
            }
        }
        Ok(opts)
    }
}

async fn run() -> Result<()> {
    let opts = Options::parse(env::args().skip(1))?;
    let command = opts.positional.first().map_or("serve", String::as_str);
    let probe = command == "probe";
    let root = root_path(
        opts.root
            .as_ref()
            .or_else(|| if probe { opts.positional.get(1) } else { None })
            .filter(|s| !s.is_empty())
            .map(Path::new),
    );
    if opts.help || command == "help" {
        println!(
            "storybench [serve|mcp|skills|frame|probe] [--root DIRECTORY] [--port PORT] [--open]\n\
             storybench frame --project ID --note ID [--output FILE.png]\n\
             storybench production-tools [PLUGIN_DIRECTORY]\n\
             storybench server [--root DIRECTORY] [--port PORT] [--open]  (share over Tailscale)\n\
             storybench client [NAME] [--port PORT] [--no-open]  (connect over Tailscale)\n\
             Library • {}",
            root.display()
        );
        return Ok(());
    }
    match command {
        "frame" => {
            let (Some(project), Some(note)) = (
                opts.project.filter(|s| !s.is_empty()),
                opts.note.filter(|s| !s.is_empty()),
            ) else {
                bail!("Provide --project ID --note ID");
            };
            let store = Store::new(root)?;
            let output = opts.output.as_deref().map(Path::new);
            let path = storybench_video::frame::note_frame(&store, &project, &note, output).await?;
            println!("{}", path.display());
        }
        "mcp" => {
            let surface = if let Some(encoded) = opts.surface.filter(|s| !s.is_empty()) {
                let bytes = URL_SAFE_NO_PAD
                    .decode(&encoded)
                    .or_else(|_| URL_SAFE.decode(&encoded))?;
                Some(serde_json::from_slice(&bytes)?)
            } else {
                None
            };
            mcp::serve(root, opts.project, surface).await?;
        }
        "skills" => {
            let result = agents::install_skills(&root)?;
            if let Some(message) = result.as_str() {
                println!("{message}");
            } else {
                println!("{result}");
            }
        }
        "production-tools" => {
            plugins::prepare_production(
                opts.positional.get(1).map(Path::new),
                runtime_env(),
                |line| println!("{line}"),
            )
            .await?;
        }
        "client" => {
            let port = opts.port.as_deref().map_or(Ok(4718), parse_port)?;
            let name = opts.positional.get(1).map(String::as_str);
            tokio::select! {
                r = tailnet::client(name,port,opts.open.unwrap_or(true)) => r?,
                r = server::stop_signal(opts.stdin_shutdown) => r?,
            }
        }
        "serve" | "desktop" | "probe" | "server" => {
            let port = opts
                .port
                .or_else(|| {
                    if probe {
                        opts.positional.get(2).cloned()
                    } else {
                        None
                    }
                })
                .or_else(|| env::var("SC_DEV_PORT").ok())
                .as_deref()
                .map_or(Ok(4716), parse_port)?;
            if probe {
                println!("{}", server::probe(&root, port).await?);
            } else {
                let desktop = command == "desktop";
                server::serve(
                    root,
                    port,
                    opts.open.unwrap_or(desktop),
                    desktop || opts.stdin_shutdown,
                    command == "server",
                )
                .await?;
            }
        }
        _ => bail!("Unknown command. Run storybench --help"),
    }
    Ok(())
}

fn parse_port(value: &str) -> Result<u16> {
    value
        .trim()
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid port."))
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err:#}");
            ExitCode::FAILURE
        }
    }
}
