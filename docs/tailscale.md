# Share a Storybench library over Tailscale

The usual desktop launcher and `storybench serve` stay on loopback and work
offline. To share a library, run `storybench server` on the computer that
holds it and `storybench client` on another trusted desktop. The client
opens the same web UI in its own browser.

**Every tagged client has the same access as the server desktop.** This
includes editing and deleting files, running agents and using configured
tools. Existing tool settings, including Allow all, stay in effect. There
is no Storybench account, access key or pairing step.

## Set up the devices

1. Install Storybench and Tailscale on both computers. Join the same tailnet.
   Both need a Tailscale IPv4 address on the operating system and the
   `tailscale` CLI on PATH. Check `tailscale status --json` in the same
   terminal you will use for Storybench.
2. In [Access controls](https://login.tailscale.com/admin/acls), merge the two
   `tagOwners` entries and append the single grant from
   [storybench-tailnet.hujson](storybench-tailnet.hujson). Keep existing
   owners, grants, ACLs and tests. The grant allows `tag:sb-client` to
   reach `tag:sb-server` on TCP 4717. It leaves any wider grants in place.
   See [Tailscale grants](https://tailscale.com/docs/reference/syntax/grants).
3. In [Machines](https://login.tailscale.com/admin/machines), edit the ACL
   tags of the library computer to add `tag:sb-server`. Add `tag:sb-client`
   to each trusted client. Preserve any other tags. A machine can have both.
   [Tailscale tags](https://tailscale.com/docs/features/tags) replace the
   device's user identity, which can affect its existing network access.
   Use devices intended to have a shared machine identity.

No Serve, Funnel, public URL, router port forwarding or LAN listener is
needed. The two roles come from the local Tailscale daemon. Both processes
refresh the tags every ten seconds and close affected connections when a
tag disappears or the daemon status becomes unavailable.

## Start the server

Quit any Storybench instance already serving that library. Run the native
executable in a terminal on the library computer.

```sh
storybench server
```

This uses the normal library location. Use `--root DIRECTORY` to choose
another library and `--open` to open the server's own browser. The server
keeps its local UI at `http://127.0.0.1:4716` by default. Its `--port`
option changes the local UI port only. One Tailscale listener on TCP 4717
carries the UI and both previews.

## Connect a desktop

```sh
storybench client
```

With one online tagged server, the client connects automatically. With
several, it lists the names to choose from. Run `storybench client NAME`
with the short machine name, full Tailscale DNS name or Tailscale IPv4
address. The client always looks up the selection in
[Tailscale status](https://tailscale.com/docs/reference/tailscale-cli#status).
It stays on that device for the session.

The browser opens at `http://127.0.0.1:4718` by default. Use `--no-open`
to print the URL without opening it or `--port 0` to pick a free local port.
Deck and HTML previews each use their own loopback port. Leave the client
running while using the browser. Ctrl+C stops it. Ctrl+C on the server
ends sharing for everyone.

You can keep a local library open on 4716 alongside the client on 4718.
If you choose the same port for both on one desktop, the launcher reports
the port as busy even when the library paths on both computers are identical.
The client identifies itself as `storybench-next-client` at `/api/identity`.

## Where work happens

- Library queries, indexing, agents, workers and plugins run on the server.
  Media plays on demand with byte ranges. Connecting does not copy the library.
- Use browser uploads or drag and drop to send files from the client.
  **Import from disk** uses the server's native picker and moves originals
  on the server. Opening a library folder also acts on the server.
- Sign in to native provider clients on the server desktop. You can sign in
  to Canva from either browser. Sign-in returns to the browser's own
  Storybench port, so the defaults work together. For a Canva developer app,
  use the redirect URL shown in MCP setup on the desktop where you start
  sign-in. On the default client this is `http://127.0.0.1:4718/oauth/callback`.
  The library's Canva connection stays on the server.
- Tagged clients can use **Connect agents → MCP setup → OpenCode API keys**
  to save, replace or remove optional keys under the server's desktop account.
  All libraries running under that account use the same set. The key list
  shows provider IDs and base URLs. The server stores the keys encrypted at
  rest and uses them for provider requests from its own OpenCode launches.
  [Manage OpenCode API keys](agents.md#manage-opencode-api-keys)

If discovery fails, check that the server appears under `Peer` with its
server tag, and each computer shows its own tag under `Self` in
`tailscale status --json`. Allow a refresh after changing tags. For a
connection failure, check that the server is running and the tailnet grant
and host firewall allow TCP 4717 on the Tailscale address. Restart the
affected command if the machine's Tailscale IPv4 address changes.
