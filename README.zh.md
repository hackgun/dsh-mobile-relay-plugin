# dsh-mobile-relay-plugin

[English](README.md) | 中文

从任何地方用手机访问一台 DeepSeek Harness，**电脑上不开放任何入站端口**。电脑主动外连到你自建的中转，手机用 HTTPS 访问那台中转。

```
手机（浏览器或 APK）──HTTPS──▶ 你的域名（nginx + 证书）
                                 ├── /        ──▶ 中转 :18081 ══WSS 隧道══▶ 本插件 ──▶ DSH Web
                                 └── /tunnel  ──▶ 中转 :8899   （电脑主动外连）
```

本仓库包含**全部三部分**：插件（根目录）、中转服务端（[`relay/`](https://github.com/hackgun/dsh-mobile-relay-plugin/tree/master/relay)）、nginx 示例（[`relay/nginx.conf.example`](https://github.com/hackgun/dsh-mobile-relay-plugin/blob/master/relay/nginx.conf.example)）。

手机**不需要装 App**：任何浏览器都能用，用「添加到主屏幕」就能得到全屏图标。

### 可选的 Android 外壳

现成安装包：[`DSH-mobile-1.0.0.apk`](https://dsh.hackgun.cc/market/DSH-mobile-1.0.0.apk)（34 KB，`minSdk 26`）。
它**不含任何地址和访问口令**——首次打开会让你填服务器地址，粘贴一次
`https://你的域名/?k=<accessKey>` 即可记住。功能与浏览器一致，另有一个浮标菜单可在多台电脑间切换。
仅限侧载；包是自签名的，部分国产手机会提示「未查询到 ICP 核准信息」，确认继续即可。

## 1. 起一个中转（一个 Docker 容器）

```sh
git clone https://github.com/hackgun/dsh-mobile-relay-plugin
cd dsh-mobile-relay-plugin
docker build -t dsh-mobile-relay ./relay
docker run -d --name dsh-relay --restart unless-stopped \
  -p 127.0.0.1:8899:8899 -p 127.0.0.1:18081:18081 \
  -e RELAY_TOKEN='<随机串，至少 16 个字符>' \
  dsh-mobile-relay
```

两个端口都只发布到 **回环地址**，公网唯一入口是 nginx。没有数据库，不落盘。

## 2. 用 nginx + 证书暴露出去

把 [`relay/nginx.conf.example`](https://github.com/hackgun/dsh-mobile-relay-plugin/blob/master/relay/nginx.conf.example) 拷到 `/etc/nginx/conf.d/`，改域名和证书路径，然后：

```sh
nginx -t && nginx -s reload
```

给这台机器解析一条 `A` 记录并签发证书（任意 ACME 客户端，或用通配符证书）。`http://` 只用于跳转到 `https://`。

## 3. 在电脑上装插件并配置

```sh
dsh plugin --profile <profile> add dsh-mobile-relay-plugin
```

重启 DSH，打开 **设置 → 手机中转**（0.2.1+ 的设置入口在账号菜单里）：

| 字段 | 填什么 |
| --- | --- |
| `relayUrl` | `wss://你的域名/tunnel` |
| `relayToken` | 与容器 `RELAY_TOKEN` 相同 |
| `accessKey` | 自定的手机口令；留空则任何能访问中转的人都能进来 |
| `relayHost` | `pc1`（短标识；每台电脑各用一个） |

这三个（四个）值也可以在中转域名下的 `https://你的域名/__relay` 页面改，或写进 profile 的 patch；页面保存的结果落在 `~/.dsh/mobile-relay.json`，优先级高于 patch。保存后立刻重连，**不用重启 DSH**。

确认隧道：

```sh
docker logs --tail 5 dsh-relay      # 期望：插件已连接 host=pc1（当前 1 台：pc1）
```

## 4. 手机上打开

```
https://你的域名/?k=<accessKey>
```

首次访问会把口令换成 Cookie 并从地址栏移除，之后用浏览器菜单 →「添加到主屏幕」得到全屏图标。

## 一个域名挂多台电脑

每台电脑装同一个插件，`relayUrl` / `relayToken` 相同，`relayHost` 各不同。然后按设备选主机：

```
https://你的域名/?h=pc2&k=<accessKey>
```

`?h=` 只对当次请求生效，并通过 `dsh_host` Cookie 记住；不带 `?h=` 时会落到中转的 `RELAY_DEFAULT_HOST`（建议设成主力那台）。若指定的主机离线，会返回 `503 主机 pc2 的中转插件未连接。`

## 鉴权是怎么做的

插件**不读、也不伪造**磁盘上的凭据。它向 Host 要 `ctx.connection.authenticatedUrl()`（官方启动令牌 URL），交换一次浏览器 Cookie——和桌面浏览器完全同款。Remote 流多路复用（`/api/remote.mux`）需要 API 操作员身份，所以每条 mux 连接都会现签一个 peer；被取代的旧 socket 永远不会再排一次重连。

## 安全边界

- 电脑不开放任何入站端口，公网只有 nginx。
- 两道门：`relayToken`（电脑↔中转）与 `accessKey`（手机↔电脑）。**同时拿到域名和口令的人可以操作这台 DSH，包括执行工具**，只分享给可信的人。
- 每个主机标识在中转里只保留一条隧道，后连的替换先连的。
- 换 `accessKey` 只需在插件里保存新值，旧 Cookie 立即失效。

## 排错

| 现象 | 检查 |
| --- | --- |
| `503 电脑端的中转插件未连接` | `docker logs dsh-relay`；插件是否启用、`relayUrl` 是否正确 |
| 403 文本页 | `?k=` 口令错误或缺失 |
| 插件日志出现 401 | 换发启动令牌失败，重启 DSH |
| 设置页显示 `HTTP 404` | 插件的 Host 半个没启用——到插件页启用 |
| 隧道连上又掉 | nginx 的 `proxy_read_timeout` / `proxy_send_timeout` 太小，或中间有代理切断 WebSocket |
| 某台电脑消失后出现一次 502 | 隧道刚断，中转会在数秒内把该主机移出路由表 |

## 许可证

MIT
