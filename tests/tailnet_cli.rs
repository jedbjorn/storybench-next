//! Exercise the real CLI without using the host's Tailscale, browser or home.
#![cfg(unix)]

use anyhow::Result;
use std::{fs, os::unix::fs::PermissionsExt, time::Duration};
use tokio::{process::Command, time::timeout};

#[tokio::test]
async fn discovery_is_opt_in_and_the_client_never_opens_a_store() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let home = dir.path().canonicalize()?;
    let executable = home.join("tailscale");
    fs::write(
        &executable,
        r#"#!/bin/sh
[ "$*" = "status --json" ] || exit 1
echo status >> calls
printf '%s\n' '{"BackendState":"Running","Self":{"Tags":["tag:sb-client"],"TailscaleIPs":["100.66.1.1"]},"Peer":{
    "a":{"Online":true,"Tags":["tag:sb-server"],"TailscaleIPs":["100.66.1.2"],"DNSName":"desk.test."},
    "b":{"Online":true,"Tags":["tag:sb-server"],"TailscaleIPs":["100.66.1.3"],"DNSName":"studio.test."}
}}'
"#,
    )?;
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700))?;
    let run = |args: &[&str]| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_storybench"));
        cmd.args(args)
            .current_dir(&home)
            .env_clear()
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .env("PATH", &home)
            .kill_on_drop(true);
        timeout(Duration::from_secs(10), cmd.output())
    };
    let port = std::net::TcpListener::bind("127.0.0.1:0")?
        .local_addr()?
        .port()
        .to_string();
    let probe = run(&["probe", "--port", &port]).await??;
    assert!(probe.status.success());
    assert!(!home.join("calls").exists());

    for (name, expected) in [
        (None, "Several Storybench servers"),
        (Some("missing"), "No matching Storybench server"),
    ] {
        let mut args = vec!["client", "--no-open", "--port", "0"];
        args.extend(name);
        let output = run(&args).await??;
        assert!(!output.status.success());
        let message = String::from_utf8(output.stderr)?;
        assert!(
            message.contains(expected) && message.contains("desk.test, studio.test"),
            "{message}"
        );
    }
    assert!(!home.join("Storybench").exists());
    let server = run(&["server", "--port", "0", "--no-open"]).await??;
    assert!(!server.status.success());
    let message = String::from_utf8(server.stderr)?;
    assert!(message.contains("tag:sb-server"), "{message}");
    assert_eq!(fs::read_to_string(home.join("calls"))?.lines().count(), 3);
    Ok(())
}
