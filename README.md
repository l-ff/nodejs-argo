# nodejs-argo

基于 Node.js、Xray 和 Cloudflare Tunnel 的代理服务。启动时会按系统架构下载所需程序，生成 Xray 配置并创建订阅。

## 功能

- 支持 VLESS、VMess 和 Trojan。
- 支持 Cloudflare 临时隧道及固定隧道。
- 提供 Base64 编码的订阅内容和 WebSocket 转发。
- 可选启动哪吒探针。
- 提供首页文件、健康检查接口和优雅关闭。

## 运行环境

- Node.js 18 或更新版本。
- Linux，支持 x64、ARM64 和 ARM 架构。
- 服务启动时需要访问 GitHub 下载 Xray、cloudflared，以及可选的哪吒探针。

## 安装与启动

```sh
npm install
npm start
```

程序读取进程环境变量，不会自动加载 `.env` 文件。

也可以在启动时设置环境变量：

```sh
PORT=3000 \
DOMAIN=node.example.com \
npm start
```

若不设置 `UUID`，程序会在每次启动时生成随机 UUID。需要固定节点身份时，请显式设置 `UUID`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 服务端口；也可用 `SERVER_PORT` 设置，且 `SERVER_PORT` 优先。 |
| `DOMAIN` | `example.com` | 直连节点使用的服务域名；也可用 `SERVER_DOMAIN` 设置，且 `SERVER_DOMAIN` 优先。请填写实际可访问的域名。 |
| `UUID` | 每次启动随机生成 | VLESS、VMess 和 Trojan 使用的身份标识。 |
| `ARGO_PORT` | `8001` | Xray 与 Cloudflare Tunnel 之间的本地端口。 |
| `ARGO_DOMAIN` | 空 | 固定隧道域名。设置固定隧道时必须同时设置 `ARGO_AUTH`。 |
| `ARGO_AUTH` | 空 | 固定隧道凭据 JSON 或 Cloudflare Tunnel Token。与 `ARGO_DOMAIN` 同时设置。 |
| `CFIP` | `saas.sin.fan` | 订阅中 Cloudflare 节点使用的连接地址。 |
| `CFPORT` | `443` | 订阅中 Cloudflare 节点使用的端口。 |
| `NAME` | 空 | 订阅节点名称前缀。 |
| `SUB_PATH` | `sub` | 订阅接口路径。只能使用单级路径，不能设为 `healthz`。 |
| `FILE_PATH` | `./.npm` | 配置、订阅、下载程序和日志的存放目录。 |
| `STARTUP_TIMEOUT_MS` | `30000` | 等待 Xray 端口就绪的最长时间，单位为毫秒。 |
| `DOWNLOAD_TIMEOUT_MS` | `120000` | 单个程序下载超时时间，单位为毫秒。 |
| `NEZHA_SERVER` | 空 | 哪吒面板地址。 |
| `NEZHA_PORT` | 空 | 哪吒面板端口。端口为 `443`、`8443`、`2096`、`2087`、`2083` 或 `2053` 时自动启用 TLS。 |
| `NEZHA_KEY` | 空 | 哪吒探针密钥。三个哪吒变量都设置后才会下载并启动探针。 |

端口要求：`PORT`、`ARGO_PORT` 和 Xray 回落端口 `3001` 至 `3004` 不能冲突；`PORT` 与 `ARGO_PORT` 也不能相同。

## Cloudflare Tunnel 配置

### 临时隧道

不设置 `ARGO_DOMAIN` 和 `ARGO_AUTH` 时，程序会创建 Quick Tunnel。隧道域名由 Cloudflare 分配，重启后可能变化，订阅会在启动时重新生成。

### 固定隧道凭据

同时设置 `ARGO_DOMAIN` 和 `ARGO_AUTH`。如果 `ARGO_AUTH` 是包含 `TunnelID` 和 `TunnelSecret` 的 JSON，程序会生成本地凭据文件和 ingress 配置：

```sh
export ARGO_DOMAIN=tunnel.example.com
export ARGO_AUTH='{"TunnelID":"隧道ID","TunnelSecret":"隧道密钥"}'
npm start
```

### 固定隧道令牌

如果 `ARGO_AUTH` 是 Cloudflare Tunnel Token，程序会使用令牌启动隧道。请在 Cloudflare Zero Trust 中配置公开主机名，并将本地服务指向 `http://127.0.0.1:ARGO_PORT`；同时将 `ARGO_DOMAIN` 设置为该主机名。

## 服务接口

| 路径 | 用途 |
| --- | --- |
| `/` | 返回 `index.html` 的内容。 |
| `/sub` | 返回 Base64 编码的节点订阅；可通过 `SUB_PATH` 修改路径。服务就绪前返回 HTTP 503。 |
| `/healthz` | 健康检查。服务就绪返回 HTTP 200，其余启动状态返回 HTTP 503。 |
| 其他路径 | HTTP 与 WebSocket 请求转发到 `127.0.0.1:ARGO_PORT`。 |

首页直接返回项目中的 `index.html`，页面内容由该文件决定。

订阅包含一个直连 VLESS 节点，以及经 Cloudflare 连接的 VLESS、VMess 和 Trojan 节点。直连节点使用 `DOMAIN:PORT`；Cloudflare 节点使用 `CFIP:CFPORT`，并以隧道域名作为 TLS SNI 和 WebSocket Host。

## Docker

```sh
docker build -t nodejs-argo .
docker run --rm -p 3000:3000 \
  -e DOMAIN=node.example.com \
  nodejs-argo
```

配置其他服务端口时，请同步调整端口映射。容器默认监听 `3000` 端口。

## 运行文件与日志

运行文件默认写入 `./.tmp`，可通过 `FILE_PATH` 更改。主要日志包括：

- `xray.log`：Xray 日志。
- `cloudflared.log`：Cloudflare Tunnel 日志。
- `boot.log`：临时隧道日志。
- `nezha-agent.log`：哪吒探针日志。

启动失败时，HTTP 服务会继续运行，`/healthz` 返回 HTTP 503，订阅接口暂不可用。可结合终端启动信息和上述日志排查。
