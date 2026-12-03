# dsh-mobile-relay-plugin

English | [中文](README.zh.md)

Reach a DeepSeek Harness instance from a phone, from anywhere, **without opening any inbound port
on the PC**. The PC dials out to a relay you host; the phone talks HTTPS to that relay.

```
phone (browser or APK)  ──HTTPS──▶  your domain (nginx, TLS)
                                       ├── /        ──▶ relay :18081 ══WSS tunnel══▶ this plugin ──▶ DSH web
                                       └── /tunnel  ──▶ relay :8899   (the PC connects out)
```

This repository contains **all three pieces**: the plugin (root), the relay server
([`relay/`](https://github.com/hackgun/dsh-mobile-relay-plugin/tree/master/relay)), and the nginx example ([`relay/nginx.conf.example`](https://github.com/hackgun/dsh-mobile-relay-plugin/blob/master/relay/nginx.conf.example)).

The phone does **not** need an app: any browser works, and "add to home screen" gives you a
full-screen icon.

### Optional Android shell

A prebuilt WebView wrapper is available at
[`DSH-mobile-1.0.0.apk`](https://dsh.hackgun.cc/market/DSH-mobile-1.0.0.apk) (34 KB, `minSdk 26`).
It ships **no address and no access key** — on first launch it asks for the server address, so paste
`https://your.domain/?k=<accessKey>` once and it is remembered. Everything the browser route does,
plus a floating menu for switching between several PCs. Sideload only; the build is self-signed, so
some Chinese OEM installers show a filing/ICP notice you can confirm through.

## 1. Run the relay (one Docker container)

```sh
git clone https://github.com/hackgun/dsh-mobile-relay-plugin
cd dsh-mobile-relay-plugin
docker build -t dsh-mobile-relay ./relay
docker run -d --name dsh-relay --restart unless-stopped \
  -p 127.0.0.1:8899:8899 -p 127.0.0.1:18081:18081 \
  -e RELAY_TOKEN='<a random string, at least 16 characters>' \
  dsh-mobile-relay
```

Both ports are published to **loopback only**; nginx is the single public entry point. No database,
no state on disk.

## 2. Put it behind nginx with TLS

Copy [`relay/nginx.conf.example`](relay/nginx.conf.example) to `/etc/nginx/conf.d/`, replace the
domain and certificate paths, then:

```sh
nginx -t && nginx -s reload
```

Point an `A` record at the server and get a certificate for it (any ACME client, or a wildcard
certificate). `http://` is only used to redirect to `https://`.

## 3. Install and configure the plugin on the PC

```sh
dsh plugin --profile <profile> add dsh-mobile-relay-plugin
```

Restart DSH, then open **Settings → 手机中转** (on 0.2.1+ settings live in the account menu):

| Field | Value |
| --- | --- |
| `relayUrl` | `wss://your.domain/tunnel` |
| `relayToken` | the same string you passed as `RELAY_TOKEN` |
| `accessKey` | a phone passphrase of your choice; leaving it empty lets anyone who reaches the relay in |
| `relayHost` | `pc1` (a short id; give each PC its own) |

Values are also editable at `https://your.domain/__relay` and in your profile patch; whatever you
save goes to `~/.dsh/mobile-relay.json` and outranks the patch. Saving reconnects immediately — no
DSH restart.

Check the tunnel:

```sh
docker logs --tail 5 dsh-relay      # expect: 插件已连接 host=pc1（当前 1 台：pc1）
```

## 4. Open it on the phone

```
https://your.domain/?k=<accessKey>
```

The first visit exchanges the passphrase for a cookie and strips it from the address bar. Then use
the browser menu → **Add to Home Screen** for an icon that opens full screen.

## Several PCs behind one domain

Every PC runs the same plugin with a different `relayHost` and the same `relayUrl`/`relayToken`.
Then pick a host per device:

```
https://your.domain/?h=pc2&k=<accessKey>
```

`?h=` wins for that request and pins the device with a `dsh_host` cookie; without it, requests go to
the relay's `RELAY_DEFAULT_HOST` (set it to your main PC's id). A request for a PC that is offline
gets `503 主机 pc2 的中转插件未连接。`

## How authentication works

The plugin does not read or forge DSH credentials from disk. It asks the Host for
`ctx.connection.authenticatedUrl()` — the official launch-token URL — and exchanges that once for the
browser cookie, exactly like the desktop browser does. The Remote stream multiplexer
(`/api/remote.mux`) needs an API operator peer instead, so the plugin mints a fresh one for every mux
connection; a superseded socket can never schedule another connect.

## Security

- The PC opens no inbound port; only nginx is public.
- Two gates: `relayToken` (PC↔relay) and `accessKey` (phone↔PC). Anyone with the domain **and** the
  key can operate the DSH, including its tools. Share the address only with people you trust.
- The relay holds exactly one tunnel per host id; a newer connection replaces the older one.
- Rotate `accessKey` by saving a new value in the plugin; the old cookie stops matching immediately.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `503 电脑端的中转插件未连接` | `docker logs dsh-relay`; is the plugin enabled and `relayUrl` correct? |
| `403` text page | wrong or missing `?k=` |
| `401` from the plugin's own log | it could not exchange the launch token; restart DSH |
| Settings page shows `HTTP 404` | the plugin's Host half is not active — enable it in Plugins |
| Tunnel connects then drops | nginx `proxy_read_timeout`/`proxy_send_timeout` too low, or a proxy in between cutting WebSockets |
| `502` right after a PC disappears | the tunnel died; the relay removes the host within seconds |

## License

MIT
