//! Both ends use the daemon's node addresses. Names are selectors only and
//! never reach a DNS resolver or a shell.
use std::{collections::HashSet, net::Ipv4Addr, process::Stdio, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use tokio::{
    process::Command,
    sync::watch,
    time::{sleep, timeout},
};

pub(super) const SERVER: &str = "tag:sb-server";
pub(super) const CLIENT: &str = "tag:sb-client";
pub(super) type Peers = watch::Receiver<HashSet<Ipv4Addr>>;

async fn status() -> Result<Value> {
    let mut command = Command::new("tailscale");
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
        .args(["status", "--json"])
        .kill_on_drop(true)
        .stdin(Stdio::null());
    let output = timeout(Duration::from_secs(5), command.output())
        .await
        .context("Tailscale status timed out")?
        .context("Install the Tailscale CLI on PATH for Storybench remote mode")?;
    ensure!(
        output.status.success(),
        "Cannot read Tailscale status. Check 'tailscale status' on this device."
    );
    serde_json::from_slice(&output.stdout).context("Cannot parse Tailscale status")
}

fn tagged(device: &Value, tag: &str) -> bool {
    device["Tags"]
        .as_array()
        .is_some_and(|tags| tags.iter().any(|t| t == tag))
}

fn address(device: &Value) -> Option<Ipv4Addr> {
    device["TailscaleIPs"]
        .as_array()?
        .iter()
        .filter_map(|s| s.as_str()?.parse::<Ipv4Addr>().ok())
        .find(|ip| matches!(ip.octets(), [100, 64..=127, _, _]))
}

struct Peer {
    ip: Ipv4Addr,
    host: String,
    dns: String,
    online: bool,
}

impl Peer {
    fn matches(&self, name: &str) -> bool {
        let name = name.trim_end_matches('.');
        !name.is_empty()
            && (self.host.eq_ignore_ascii_case(name)
                || self.dns.eq_ignore_ascii_case(name)
                || self
                    .dns
                    .split('.')
                    .next()
                    .is_some_and(|first| first.eq_ignore_ascii_case(name))
                || self.ip.to_string() == name)
    }

    fn label(&self) -> String {
        if self.dns.is_empty() {
            self.ip.to_string()
        } else {
            self.dns.clone()
        }
    }
}

pub(super) struct Network {
    pub ip: Ipv4Addr,
    peers: Vec<Peer>,
}

impl Network {
    pub async fn read(role: &str) -> Result<Self> {
        Self::parse(&status().await?, role)
    }

    fn parse(data: &Value, role: &str) -> Result<Self> {
        ensure!(
            data["BackendState"] == "Running",
            "Connect this device to Tailscale."
        );
        let local = &data["Self"];
        ensure!(
            tagged(local, role),
            "This device needs {role} in Tailscale."
        );
        let ip = address(local)
            .or_else(|| address(data))
            .context("No local Tailscale IPv4 address.")?;
        let remote = if role == SERVER { CLIENT } else { SERVER };
        let peers = data["Peer"]
            .as_object()
            .into_iter()
            .flat_map(|map| map.values())
            .filter(|node| tagged(node, remote))
            .filter_map(|node| {
                Some(Peer {
                    ip: address(node)?,
                    host: node["HostName"].as_str().unwrap_or_default().into(),
                    dns: node["DNSName"]
                        .as_str()
                        .unwrap_or_default()
                        .trim_end_matches('.')
                        .into(),
                    online: node["Online"] == true,
                })
            })
            .collect();
        Ok(Self { ip, peers })
    }

    pub fn select(&self, name: Option<&str>) -> Result<(Ipv4Addr, String)> {
        let mut choices: Vec<_> = self
            .peers
            .iter()
            .filter(|node| name.map_or(node.online, |s| node.matches(s)))
            .collect();
        if let [server] = choices.as_slice() {
            return Ok((server.ip, server.label()));
        }
        let issue = if choices.is_empty() {
            choices.extend(&self.peers);
            "No matching Storybench server"
        } else {
            "Several Storybench servers match"
        };
        let mut labels: Vec<_> = choices.iter().map(|p| p.label()).collect();
        labels.sort();
        if labels.is_empty() {
            bail!("No visible {SERVER} devices. Check Tailscale tags and grants.");
        }
        bail!(
            "{issue}. Use 'storybench client NAME' with a {SERVER} device from this list: {}",
            labels.join(", ")
        )
    }

    fn addresses(&self) -> HashSet<Ipv4Addr> {
        self.peers.iter().map(|p| p.ip).collect()
    }

    // One refresh per process, independent of browser request volume. Never
    // retain a previous set on error or switch a running UI to another server.
    pub fn watch(self, role: &'static str) -> (Peers, impl Future<Output = ()> + Send + 'static) {
        let ip = self.ip;
        let (tx, rx) = watch::channel(self.addresses());
        (rx, async move {
            loop {
                sleep(Duration::from_secs(10)).await;
                let peers = match Self::read(role).await {
                    Ok(network) if network.ip == ip => network.addresses(),
                    Ok(_) => HashSet::new(),
                    Err(err) => {
                        eprintln!("Storybench tailnet unavailable: {err}");
                        HashSet::new()
                    }
                };
                if tx.send(peers).is_err() {
                    break;
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status_fixture() -> Value {
        json!({
            "BackendState":"Running",
            "Self":{"Tags":[CLIENT,"tag:other"],"TailscaleIPs":["100.64.1.1"]},
            "Peer":{
                "a":{"HostName":"workstation","DNSName":"desk.test.","Online":true,
                     "Tags":["tag:other",SERVER],"TailscaleIPs":["::1","100.64.1.2"]},
                "b":{"HostName":"spare","DNSName":"studio.test.","Online":false,
                     "Tags":[SERVER],"TailscaleIPs":["100.64.1.3"]},
                "c":{"HostName":"unrelated","Online":true,
                     "Tags":["tag:sb-server-extra"],"TailscaleIPs":["100.64.1.4"]},
                "d":{"HostName":"other","Online":true,"Tags":[CLIENT],"TailscaleIPs":["100.64.1.5"]}
            }
        })
    }

    #[test]
    fn exact_tags_and_tailscale_addresses_only() {
        let mut data = status_fixture();
        assert!(Network::parse(&data, SERVER).is_err());
        data["Self"]["Tags"] = json!([SERVER, CLIENT, "tag:other"]);
        let network = Network::parse(&data, SERVER).unwrap();
        assert_eq!(
            network.addresses(),
            HashSet::from([Ipv4Addr::new(100, 64, 1, 5)])
        );
        for ip in [
            "127.0.0.1",
            "0.0.0.0",
            "10.1.2.3",
            "100.63.255.255",
            "100.128.0.0",
            "192.0.2.5",
        ] {
            data["Self"]["TailscaleIPs"] = json!([ip]);
            assert!(Network::parse(&data, CLIENT).is_err());
        }
        data["TailscaleIPs"] = json!(["100.127.255.254"]);
        data["Peer"]["a"]["TailscaleIPs"] = json!(["192.168.10.2"]);
        assert!(Network::parse(&data, CLIENT).unwrap().select(None).is_err());
        data["BackendState"] = json!("Stopped");
        assert!(Network::parse(&data, CLIENT).is_err());
    }

    #[test]
    fn auto_discovery_and_explicit_names() {
        let mut data = status_fixture();
        let client = Network::parse(&data, CLIENT).unwrap();
        let chosen = client.select(None).unwrap();
        assert_eq!(chosen, (Ipv4Addr::new(100, 64, 1, 2), "desk.test".into()));
        for name in ["workstation", "Desk", "Desk.Test.", "100.64.1.2"] {
            assert_eq!(client.select(Some(name)).unwrap(), chosen);
        }
        for name in [
            "unrelated",
            "100.64.1.4",
            "other",
            "desk.test:4717",
            "http://desk.test",
            "",
        ] {
            assert!(client.select(Some(name)).is_err());
        }
        data["Peer"]["b"]["Online"] = json!(true);
        let client = Network::parse(&data, CLIENT).unwrap();
        let message = client.select(None).unwrap_err().to_string();
        assert!(message.contains("desk.test, studio.test"));
        assert_eq!(
            client.select(Some("studio")).unwrap().0,
            Ipv4Addr::new(100, 64, 1, 3)
        );
    }
}
