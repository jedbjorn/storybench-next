//! Optional desktop transport. The server still owns its ordinary loopback
//! listeners. A single tailnet TCP port serves the same desktop router and
//! relays its two previews, never connecting to a caller-specified port.
mod discovery;
mod proxy;

use anyhow::{Context, Result, ensure};
use axum::{Extension, Router};
use discovery::{CLIENT, Network, Peers, SERVER};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use std::{
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpSocket, TcpStream},
    task::JoinSet,
    time::timeout,
};

const PORT: u16 = 4717;
const LOCAL: Ipv4Addr = Ipv4Addr::LOCALHOST;
const DIAL: Duration = Duration::from_secs(10);
const UI: usize = 0;
const DECK: usize = 1;
const HTML: usize = 2;
type Ports = [u16; 3];

fn origin(port: u16) -> String {
    format!("http://{LOCAL}:{port}")
}

/// Attached only to requests arriving over the UI tunnel. The local desktop
/// never takes its browser origin or instance identity from forwarding headers.
#[derive(Clone, Debug)]
pub(crate) struct ClientOrigin(pub String);

fn local_port(origin: &str) -> Result<u16> {
    let addr: SocketAddrV4 = origin
        .strip_prefix("http://")
        .context("Missing Storybench origin")?
        .parse()?;
    ensure!(
        *addr.ip() == LOCAL && addr.port() != 0,
        "Expected a Storybench loopback origin"
    );
    Ok(addr.port())
}

/// Owns the listener, status refresh and active relays together.
#[must_use]
pub struct Server {
    tasks: JoinSet<()>,
}

pub async fn listen(ui: &str, deck: &str, html: &str, router: Router) -> Result<Server> {
    let ports = [local_port(ui)?, local_port(deck)?, local_port(html)?];
    let network = Network::read(SERVER).await?;
    let socket = TcpListener::bind((network.ip, PORT))
        .await
        .context("Cannot bind the Storybench Tailscale listener")?;
    let (peers, refresh) = network.watch(SERVER);
    let mut server = Server::start(socket, peers, ports, router);
    server.tasks.spawn(refresh);
    println!("Storybench server • Tailscale TCP {PORT}");
    Ok(server)
}

impl Server {
    fn start(socket: TcpListener, peers: Peers, ports: Ports, router: Router) -> Self {
        let mut tasks = JoinSet::new();
        tasks.spawn(async move {
            let mut active = JoinSet::new();
            loop {
                tokio::select! {
                    _ = active.join_next(), if !active.is_empty() => (),
                    accepted = socket.accept() => {
                        let (stream,address) = match accepted {
                            Ok(pair) => pair,
                            Err(err) => {
                                eprintln!("Storybench tailnet listener: {err}");
                                tokio::time::sleep(Duration::from_secs(1)).await;
                                continue;
                            }
                        };
                        let SocketAddr::V4(peer) = address else {continue};
                        let ip = *peer.ip();
                        if !peers.borrow().contains(&ip) {continue}
                        let mut peers = peers.clone();
                        let router = router.clone();
                        active.spawn(async move {
                            tokio::select! {
                                _ = peers.wait_for(|set| !set.contains(&ip)) => (),
                                _ = relay(stream,ports,router) => (),
                            }
                        });
                    }
                }
            }
        });
        Self { tasks }
    }
}

// One byte selects UI, deck or HTML. The reply contains the three current
// loopback ports in network order. For UI only, the client then sends its
// own browser port (u16, network order) before the HTTP/1 stream.
async fn relay(mut stream: TcpStream, ports: Ports, router: Router) -> Result<()> {
    stream.set_nodelay(true)?;
    let index = timeout(DIAL, stream.read_u8()).await?? as usize;
    let port = *ports.get(index).context("Unknown Storybench origin")?;
    let mut hello = *b"SB\0\0\0\0\0\0";
    for (field, port) in hello[2..].as_chunks_mut::<2>().0.iter_mut().zip(ports) {
        *field = port.to_be_bytes();
    }
    if index == UI {
        stream.write_all(&hello).await?;
        let client = ClientOrigin(origin(timeout(DIAL, stream.read_u16()).await??));
        let service = TowerToHyperService::new(router.layer(Extension(client)));
        crate::server::http1()
            .serve_connection(TokioIo::new(stream), service)
            .await?;
        return Ok(());
    }
    let mut local = TcpStream::connect((LOCAL, port)).await?;
    local.set_nodelay(true)?;
    stream.write_all(&hello).await?;
    copy_bidirectional(&mut stream, &mut local).await?;
    Ok(())
}

#[derive(Clone, Copy)]
struct Destination {
    source: Ipv4Addr,
    server: SocketAddrV4,
}

impl Destination {
    async fn connect(self, index: usize) -> Result<(TcpStream, Ports)> {
        timeout(DIAL, async {
            let socket = TcpSocket::new_v4()?;
            socket.bind((self.source, 0).into())?;
            let mut stream = socket.connect(self.server.into()).await?;
            stream.set_nodelay(true)?;
            stream.write_u8(index as u8).await?;
            let mut hello = [0; 8];
            stream.read_exact(&mut hello).await?;
            ensure!(&hello[..2] == b"SB", "Unexpected Storybench response");
            let ports =
                std::array::from_fn(|i| u16::from_be_bytes([hello[2 + i * 2], hello[3 + i * 2]]));
            Ok((stream, ports))
        })
        .await
        .context("Storybench server timed out")?
    }
}

pub async fn client(name: Option<&str>, port: u16, open: bool) -> Result<()> {
    let network = Network::read(CLIENT).await?;
    let (ip, label) = network.select(name)?;
    let destination = Destination {
        source: network.ip,
        server: SocketAddrV4::new(ip, PORT),
    };
    // Report a missing server before opening a browser or printing a URL.
    destination.connect(UI).await.with_context(|| format!("Cannot reach Storybench on {label}. Check 'storybench server' and the grant for TCP {PORT}."))?;
    let (peers, refresh) = network.watch(CLIENT);
    let (ports, mut tasks) = browser(destination, peers, port).await?;
    tasks.spawn(async move {
        refresh.await;
        Ok(())
    });
    let url = origin(ports[UI]);
    println!("Storybench • {url}\nServer • {label}\nPress Ctrl+C to quit");
    if open && storybench_core::open_local(&url).is_err() {
        eprintln!("Open {url} in your browser.");
    }
    tasks
        .join_next()
        .await
        .context("Storybench client stopped")??
}

async fn browser(
    destination: Destination,
    peers: Peers,
    port: u16,
) -> Result<(Ports, JoinSet<Result<()>>)> {
    let sockets = [
        TcpListener::bind((LOCAL, port)).await.with_context(|| {
            format!("Cannot bind Storybench browser port {port}. Choose another --port.")
        })?,
        TcpListener::bind((LOCAL, 0)).await?,
        TcpListener::bind((LOCAL, 0)).await?,
    ];
    let ports = [
        sockets[UI].local_addr()?.port(),
        sockets[DECK].local_addr()?.port(),
        sockets[HTML].local_addr()?.port(),
    ];
    let mut tasks = JoinSet::new();
    for (index, socket) in sockets.into_iter().enumerate() {
        let peers = peers.clone();
        let ip = *destination.server.ip();
        tasks.spawn(async move {
            let mut active = JoinSet::new();
            loop {
                tokio::select! {
                    _ = active.join_next(), if !active.is_empty() => (),
                    accepted = socket.accept() => {
                        let (stream,_) = accepted?;
                        let mut peers = peers.clone();
                        active.spawn(async move {
                            tokio::select! {
                                biased;
                                _ = peers.wait_for(|set| !set.contains(&ip)) => (),
                                _ = proxy::serve(stream,destination,ports,index) => (),
                            }
                        });
                    }
                }
            }
        });
    }
    Ok((ports, tasks))
}

#[cfg(test)]
mod tests;
