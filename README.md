# dsh-mobile-relay-plugin

Reach a DeepSeek Harness instance from the phone app through a public WebSocket relay — the PC dials
out, so the home network needs no public IP, no port forwarding, and no extra software beyond this
plugin.

```
phone ──HTTPS──▶ nginx (your domain, wildcard cert)
                    ├── /        ──▶ relay :18081 ══WSS══▶ 「mobile relay」plugin ──▶ DSH web (127.0.0.1)
                    └── /tunnel  ──▶ relay :8899   (the PC connects out)
```

## What it does

1. Runs a loopback HTTP proxy that authenticates exactly like the desktop browser does: it asks the
   Host for `ctx.connection.authenticatedUrl()`, exchanges that one-time token for the browser
   cookie, and reuses it. Remote streams get their own freshly minted operator peer.
2. Keeps an outbound WebSocket tunnel to the relay. Inbound requests are multiplexed over it, and
   `X-Relay-Host` selects which PC serves a request — so many machines can share one domain.
3. Adds a Settings section (and a `/__relay` page) for editing the relay address, shared token,
   phone access key and host id, with live reconnect.

## Install

```sh
dsh plugin --profile <profile> add dsh-mobile-relay-plugin
```

Restart DSH afterwards. On DSH Desktop, install it from the app's own plugin manager.

## Configure

You need a relay that speaks this protocol (Docker: a single `server.js` on `node:22-alpine`,
published only to loopback and fronted by nginx). Then set:

| Field | Meaning |
| --- | --- |
| `relayUrl` | `wss://your.domain/tunnel` |
| `relayToken` | shared secret of the relay, at least 16 characters |
| `accessKey` | the phone's `?k=` gate; leaving it empty lets anyone who reaches the relay open your DSH |
| `relayHost` | this machine's id inside the relay, e.g. `pc1` / `pc2` |

Edit it in **Settings → 手机中转**, on `https://your.domain/__relay`, or in your profile patch.
Values saved there go to `~/.dsh/mobile-relay.json` and outrank the patch.

## Security

- The plugin never opens an inbound port; only nginx is public.
- Two gates: `relayToken` (PC↔relay) and `accessKey` (phone↔PC). Anyone holding both the domain and
  the key can operate this DSH, including its tools — share the address only with people you trust.
- The shipped config is intentionally empty; nothing is preconfigured.

## License

MIT
