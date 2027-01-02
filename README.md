# Nook Server

A single private workspace for [Desktop](https://github.com/win-plutostudio-nook/nook-desktop) and [Web](https://github.com/win-plutostudio-nook/nook-web). One server process owns SQLite and schedules Today. The server uses Node's built-in SQLite with AES-256-GCM for record bodies and model settings. The server can decrypt them. Record kinds, revisions, traffic and audit metadata are not confidential from the host.

## Install on Linux

**快速安装** 在自己的 Linux 主机上运行以下命令。需要 Git 和本地 Docker Engine（含 BuildKit）。安装器会构建 Server 和配套的 Web，初始化工作区并安装 `nookctl`。宿主机无需安装 Node.js、npm 或 Docker Compose。

Use a dedicated account on a trusted Linux host with Git, a local Docker Engine with BuildKit, Bash 4.3+, GNU coreutils, tar, awk, grep and flock. The account must have permission to use Docker. Use the same account for every step. Docker runs Node.js inside the container.

```sh
git clone https://github.com/win-plutostudio-nook/nook-server.git
cd nook-server
./install.sh
```

Enter your private HTTPS origin, including a nonstandard port if needed, and the exact Tailscale login of the owner. For example, use `https://your-host.your-network.ts.net:7002` without a trailing slash. To supply these values without prompts, set `NOOK_ORIGIN` and `NOOK_LOGIN` before running the installer.

The installer builds the checked-out Server revision and the public [Web](https://github.com/win-plutostudio-nook/nook-web) commit in `web.revision`. It creates one workspace and starts the container on loopback. It checks the Web page and confirms that the session API rejects unauthenticated requests. Repeating the install checks the existing service. If the first start fails on an occupied port, retry with an unused port, for example `NOOK_PORT=18083 ./install.sh`.

The CLI lives in `~/.local/bin`. If this directory is missing from PATH, the installer can add it to your login profile with your approval. In the current shell run `export PATH="$HOME/.local/bin:$PATH"`, or use `~/.local/bin/nookctl` directly.

### Private HTTPS access

安装器只监听本机回环地址，保留现有的反向代理和网络访问规则。首次使用 Tailscale 时，请先确认端口空闲，并限制允许访问的设备。

Use an existing private HTTPS proxy or set up Tailscale Serve separately. For a **new** route using the example HTTPS port and default loopback port, run the following on the server.

```sh
tailscale serve --bg --https=7002 http://127.0.0.1:18082
nookctl status
nookctl help
```

Restrict tailnet grants to the owner's devices. Do not enable Funnel. Open the private HTTPS URL and [pair your first administrator](#pair-and-administer). Tailscale Serve must supply the owner's identity header. Local host processes can impersonate a proxy, so pairing is still required.

For a dedicated non-Tailscale hostname, explicitly set `NOOK_PROXY=https` and omit `NOOK_LOGIN`. Use an authenticated HTTPS proxy, strip incoming identity headers, preserve the original Host including the port, and route the whole origin to loopback. Keep the cookie host exclusive to trusted services. The installer leaves routing, certificates and access rules under your control.

### Updates and removal

```sh
nookctl update
nookctl uninstall --help
```

- **升级** `nookctl update` fetches the official Server `main` branch in a temporary directory. It checks for a fast-forward and builds the corresponding Web revision. An unchanged revision only runs readiness checks. A changed release verifies an encrypted snapshot, briefly stops the service, then switches the container and CLI. The original checkout stays untouched.
- **失败恢复** If readiness fails, the installer removes the failed container before restarting the old one. If it cannot confirm removal, it leaves the old container stopped and prints the IDs. Check Docker before retrying. Recovery uses the original database. It never imports a snapshot automatically.
- **卸载** Run `nookctl uninstall` and answer the prompt. For unattended removal use `nookctl uninstall --confirm`. Removal requires a successful backup of the running service. It removes the managed container and CLI. It keeps the database, both keys, the latest encrypted snapshot, settings, original checkout, Docker image cache and external proxy configuration. Remove any unused proxy route separately.
- **重装** Run `./install.sh` from an up-to-date checkout using the same Linux account. The retained workspace, provider settings and paired devices are reused. Keep both key files separately backed up.

Defaults are `NOOK_CONTAINER=nook-server`, `NOOK_PORT=18082` and `NOOK_ROOT=$HOME/.local/share/nook-server`. Override these before the first installation. The storage path must be absolute, outside the checkout and free of symlinks. Keep the storage directories private (mode `700`). The installer saves one deployment per account under `~/.config/nook-server`. It rejects unknown containers and changes to an established workspace's identity or mounts.

### Migrate an existing Compose installation

原有 Compose 部署请在原来的 Server 仓库执行 `./install.sh --adopt`。安装器会核对容器、用户和挂载，验证备份，保留数据库、密钥、设备授权和访问设置。迁移后使用 `nookctl update`，旧 Web 目录保留在磁盘上。

Run this **only** for the original, running `nook-server` Compose service on port 18082. Use the original account and checkout. Set the original `NOOK_ROOT` if it was customized. The service switches to the bundled Web build and installer-managed container. Stop running Compose commands for this deployment after migration.

```sh
git pull --ff-only
./install.sh --adopt
nookctl status
```

## nookctl

使用 `nookctl help` 查看所有命令，使用 `nookctl config --help` 查看 AI 配置字段和示例。旧版配置更换服务地址会清除两个旧密钥。

Help works offline, including `nookctl help COMMAND` and `nookctl COMMAND --help`. Managed installations use the saved container ID. For other Docker deployments, run `./nookctl` in this checkout, optionally with `NOOK_CONTAINER=my-nook`. The CLI sends administrative commands to Node.js inside the server container.

| Command | Effect |
| --- | --- |
| `nookctl update` | Upgrade the managed Server, Web and CLI. |
| `nookctl uninstall` | Confirm removal of the managed container and CLI. Keep data, keys and settings. |
| `nookctl status` | Show the container state, image, start time and restart count. |
| `nookctl logs` | Show the last 100 lines of Docker logs. Use `nookctl logs --tail 30 -f` to follow new output. |
| `nookctl audit` | Read the latest 100 workspace events, newest first. |
| `nookctl pending` | List pending requests with names, IDs and expiry times. |
| `nookctl approve CODE ROLE` | Approve an eight-digit code with an explicit `admin`, `write` or `read` role. |
| `nookctl deny REQUEST_ID` | Reject a request using the ID from `pending`. |
| `nookctl devices` | List authorized devices, roles and device IDs. |
| `nookctl revoke DEVICE_ID` | Revoke a device using the ID from `devices`. |
| `nookctl config` | Show server AI settings and whether each key is set. |
| `nookctl config set FIELD VALUE` | Change one setting. See the field list below. |
| `nookctl config clear todayMaxTokens` | Restore the API default for Today. Use `chatMaxTokens` for Web chat. |
| `nookctl config clear todayKey` | Remove only the Today key. Use `chatKey` for Web chat. |
| `nookctl configure < FILE.json` | Read a partial JSON object from a file on the host. |
| `nookctl backup` | Create and verify a new encrypted snapshot and replace `/data/latest.nook`. |
| `nookctl restore FILE --to /data/NAME` | Restore an encrypted snapshot to a new directory inside the data mount. |
| `nookctl recover --confirm` | **Revoke all devices, pending requests and invitations.** Workspace records remain. |
| `nookctl init` | Initialize a fresh workspace using Docker Compose. Run once on a new installation. |
| `nookctl serve` | Start the Compose service in the background. |

The `init` and `serve` shortcuts are only for manual Docker Compose deployments. Run them from the trusted server checkout with the Compose variables set as described in [Manual deployment](#manual-deployment). They use the default service and container name. All other administration commands work from any directory. The original `docker exec nook-server node nook.mjs help` and `node nook.mjs` commands remain available.

### Pair and administer

Open the HTTPS origin, request a permanent device and compare its name with the pending list. Approve only the code shown on your own device within two minutes. QR invitations only start the request. Temporary sessions expire after eight hours and cannot be administrators. Personal sessions last 90 days. A passkey can renew a paired browser while the binding cookie is present. Revocation removes it, but cannot erase offline copies on another device.

```sh
nookctl pending
nookctl approve CODE admin
nookctl devices
```

Use `admin` for the first trusted administrator, `write` for editing or `read` for viewing. Desktop and Web administrators can manage devices, pending approvals, backups, audit events and AI settings. If every device is lost, use `nookctl recover --confirm` on the server and pair again using the terminal. Control of the host equals control of this workspace.

### Server AI · 服务器 AI

桌面端和移动网页版可以共用服务器 AI。管理员可按功能选择服务和模型。密钥加密保存在服务器，客户端只看到是否已设置。自定义 HTTPS 地址须通过服务器命令行配置。旧版对话和每日简报的密钥分别保留。聊天工具权限与定时简报的数据范围分开设置。

Desktop and mobile Web can use the same server routes for chat, Today, translation and meeting minutes. Choosing the server leaves local settings intact. Translation and minutes use chat when their routes are omitted. For DeepSeek this translation fallback disables thinking. Today requires its own route and may share a provider with chat.

- **Access.** Under `/api/v1`, only `write` and `admin` devices can read `GET /ai` or use `POST /ai/stream`. The latter accepts `{revision, feature, body}` with the shared adapter's streaming JSON. The server checks the model and request options, chooses the endpoint and credentials, and rejects redirects. Clients send extracted text or inline attachments. The proxy does not provide a Files API. It accepts up to 32 MiB per request and 60 stream requests per minute across the workspace. Streams time out after three minutes.
- **Tools.** Clients intersect device permissions with `ai.modules` and check the revision again before writes. The defaults are `work, life, daily, notes, boards, calendar`. Repayments and meetings require explicit access. These settings govern tool access. Users can still submit text and files directly. Scheduled Today uses the separate top-level `modules` list.
- **Administration.** Start with `ai` from `GET /admin/config` or `nookctl config`. Send the complete `ai` object, including its current `revision`, to `POST /admin/config` or `nookctl configure < FILE.json`. Include `providers`, `routes` and `modules`. Each route specifies `provider` (ID), `model` and `effort`. Reload after HTTP 409. Admins can select presets. Use the CLI to add or change a custom HTTPS endpoint. Keep secrets out of public fields, including URLs and system instructions.
- **Keys.** Only `keySet` is returned. Omit a provider's `key` to retain it for the same ID, base URL and API. Set `key` to an empty string to clear it. Changing the destination drops the saved key. Removing a provider removes its key from the active encrypted configuration. Protect any JSON file containing new keys.

### Legacy settings and Today schedule · 旧版配置与简报定时

Existing workspaces expose separate Chat and Today providers without rewriting the encrypted settings. The old `POST /chat` still returns `{text}`. Until the first full `ai` save, it and scheduled Today use the original OpenAI-compatible `/chat/completions` endpoint. Only the CLI can change the shared URL, which clears both legacy keys. After a full save, use `ai` for provider, key, model and token settings. The scheduling fields below remain editable independently.

首次保存完整的 `ai` 配置后，请通过 `ai` 修改服务、密钥、模型和输出上限。定时、时区、语言和简报范围仍可单独修改。

| Field | Value |
| --- | --- |
| `provider` | Trusted base URL such as `https://api.example.com/v1`, without credentials, query or fragment. |
| `todayModel`, `chatModel` | Separate model IDs for Today and Web chat. |
| `todayMaxTokens`, `chatMaxTokens` | Optional output token limits. A positive integer sends `max_tokens`. The default is `null`, which omits the parameter. |
| `todayKey`, `chatKey` | Separate write-only API keys. `config` returns only `todayKeySet` and `chatKeySet` for these fields. |
| `todayEnabled` | `true` or `false`. Today also needs a configured key. |
| `time`, `timezone` | 24-hour `HH:mm` and an IANA time zone. |
| `language` | `zh` or `en`. |
| `modules` | A comma-separated selection of `daily,tasks,notes,boards,schedule,loans,items`. Use `'[]'` to select none. |

For legacy settings, replace the example URL with your provider's base URL. Each command applies immediately.

```sh
nookctl config
nookctl config set provider https://api.example.com/v1
nookctl config set time 07:00
nookctl config set timezone America/Toronto
nookctl config set language zh
nookctl config set modules daily,tasks,schedule
```

Enter keys in the Desktop or Web administrator panel, or pipe a single key from a protected file on the host. Keep keys out of shell history and process arguments. An empty input is rejected. Use `config clear` to explicitly remove a key.

```sh
nookctl config set todayKey --stdin < /secure/today.key
nookctl config set chatKey --stdin < /secure/chat.key
```

For a batch update, use JSON booleans and arrays. Omitted fields keep their values except for the key reset on a provider change.

```sh
printf '%s\n' '{"todayEnabled":true,"modules":["daily","tasks"]}' | nookctl configure
```

简报和网页对话的输出上限分别设置。留空或清除上限时，Nook 不发送 `max_tokens`，由 API 决定默认值。部分模型的推理和正文共用这个额度。升级前保存的配置也默认留空。

Leave both output limits blank to use the provider's defaults. Some models count reasoning and the visible answer against the same budget. Set a limit only if you want to override that budget. To reset either override, run the corresponding command.

```sh
nookctl config clear todayMaxTokens
nookctl config clear chatMaxTokens
```

Today uses the configured time zone. It includes unfinished daily items for today and tomorrow, excluding forwarded or converted items. Events have no completion state. Events without an end time stay on the schedule through their last day. After an event ends today, only notes with a recognizable later time that day are eligible for follow-up. Reminders use their current outstanding occurrence, including a single rescheduled date. These filters apply on the next generation and leave the saved brief intact.

AI calls are opt-in. The provider receives the selected records for Today, or the messages, attachments and permitted tool results supplied by the client. The scheduler checks the configured time zone every minute. A successful manual refresh satisfies that day's schedule. A failed manual refresh leaves the scheduled attempt available. Each local day allows at most one automatic attempt, including after a restart. Manual requests may incur additional charges.

If generation fails, check `nookctl audit` for the trigger and `nookctl logs` for the failure category. For example, `output_limit` means the provider stopped at a length limit. Nook keeps the previous brief and discards incomplete responses. The logs omit the provider's response body and API keys.

## Manual deployment

For a separately managed Web build, use Docker Compose instead of the installer. Run as a dedicated user. Keep state and keys out of the source checkout. Build Web separately, then mount its dist directory read-only. For a native installation, use Node.js 24+, set `NOOK_HOME`, `NOOK_KEYS`, `NOOK_WEB`, `NOOK_ORIGIN` and the proxy identity settings, then run `npm ci`, `npm test`, `node nook.mjs init` and `node nook.mjs serve`. The host CLI targets Docker deployments.

```sh
export NOOK_ROOT="$HOME/.local/share/nook-server"
export NOOK_ORIGIN=https://your-host.your-network.ts.net:7002
export NOOK_LOGIN=your-tailscale-login
export NOOK_WEB_DIR="$(realpath ../web/dist)"
export NOOK_UID="$(id -u):$(id -g)"
install -d -m 700 "$NOOK_ROOT" "$NOOK_ROOT/data" "$NOOK_ROOT/keys"
docker compose build
docker compose run --rm nook init
docker compose up -d
tailscale serve --bg --https=7002 http://127.0.0.1:18082
```

## Recovery

Keep both key files separately backed up. A startup and hourly check maintains one verified encrypted snapshot at data/latest.nook when missing or over 24 hours old. Copy it off the machine.

For a recovery check on the Docker host, run `nookctl restore /data/latest.nook --to /data/recovered`. Both paths are **container paths**. The source must be a `.nook` file directly under `/data` and the target a new subdirectory there. This creates a separate copy without switching the running service. The restored copy persists on the host under `$NOOK_ROOT/data/recovered`.

To restore on a spare host, run with Node 24 and the original keys, for example
`NOOK_HOME=/secure/new-directory NOOK_KEYS=/secure/keys node nook.mjs restore /secure/latest.nook`.
The target must not exist. Restore authenticates the snapshot, checks database integrity, resets device access and rotates the workspace ID. Verify before switching the service to the recovered directory. Restoring a snapshot may restore previous provider keys. Recheck config before starting.

The protocol uses /api/v1, record revisions, atomic batches, and retained tombstones. The upload limit is 32 MiB per request. Keep adequate memory and disk space for snapshots and initial reads. Never synchronize the database file directly. There is no automatic public registration.

## Interoperability check

After installing dependencies in sibling checkouts named `desktop`, `server` and `web`, run `../desktop/node_modules/.bin/tsx integration/roundtrip.ts` here. This checks the two client sync implementations against the encrypted server store. It uses synthetic records, memory-backed browser storage and simulated Tauri IPC. It never reads a personal database or calls an AI provider.

### Meeting records

Clients that support meeting text add `&meetings=1` to sync reads and replay from cursor 0 on first use. Legacy callers skip meeting revisions, including deletions. Records share the existing encrypted store and conflict protocol. Recording bytes, recognition models and credentials stay off this route. Meetings are excluded from Today. Update the server before enabling meeting sync on desktop.
