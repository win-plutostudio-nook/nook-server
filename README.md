# Nook Server

A single private workspace for [Desktop](https://github.com/win-plutostudio-nook/nook-desktop) and [Web](https://github.com/win-plutostudio-nook/nook-web). One server process owns SQLite and schedules Today. Node 24+, Linux and an HTTPS reverse proxy are required. The server uses Node's built-in SQLite with AES-256-GCM for record bodies and model settings. The server can decrypt them. Record kinds, revisions, traffic and audit metadata are not confidential from the host.

## Start on Linux

Run as a dedicated user. Keep state and keys out of the source checkout. Build Web separately, then mount its dist directory read-only. To run without Docker, export the same variables and use npm ci, npm test, node nook.mjs init and node nook.mjs serve.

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

Use a trusted dedicated host. Serve must replace incoming Tailscale identity headers. Match NOOK_LOGIN exactly, restrict tailnet grants to the owner's devices, and do not use Funnel. Port 18082 binds only to loopback. Local host processes can impersonate the proxy, so the pairing step remains mandatory. For a dedicated non-Tailscale hostname, an operator can explicitly set NOOK_PROXY=https and omit NOOK_LOGIN. The proxy must enforce HTTPS, restrict access, strip identity headers, preserve the original Host including port, and send /api/v1 to loopback. Never share a cookie host with untrusted services. Serve Web and the API on the same origin.

## nookctl

在运行 Nook Server 的 Linux 主机上执行 `nookctl help` 查看命令，执行 `nookctl config --help` 查看 AI 配置。用 `nookctl logs` 查看运行日志，用 `nookctl audit` 查看配对、同步和备份记录。更换 Provider 会清除两个旧密钥。

Install the standalone command from this checkout on the Docker host. It needs Node.js 24+ and permission to run Docker. The command uses the existing container and requires no service restart. Repeat the install command after updating the checkout.

```sh
install -Dm755 ./nookctl "$HOME/.local/bin/nookctl"
export PATH="$HOME/.local/bin:$PATH"
nookctl help
nookctl status
nookctl config --help
```

Keep `$HOME/.local/bin` on your login PATH. You can also run `./nookctl` directly from the repository. Commands target `nook-server` by default. For a different container, use `NOOK_CONTAINER=my-nook nookctl status`. Help works without Docker, including `nookctl help COMMAND` and `nookctl COMMAND --help`.

| Command | Effect |
| --- | --- |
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
| `nookctl config clear todayKey` | Remove only the Today key. Use `chatKey` for Web chat. |
| `nookctl configure < FILE.json` | Read a partial JSON object from a file on the host. |
| `nookctl backup` | Create and verify a new encrypted snapshot and replace `/data/latest.nook`. |
| `nookctl restore FILE --to /data/NAME` | Restore an encrypted snapshot to a new directory inside the data mount. |
| `nookctl recover --confirm` | **Revoke all devices, pending requests and invitations.** Workspace records remain. |
| `nookctl init` | Initialize a fresh workspace using Docker Compose. Run once on a new installation. |
| `nookctl serve` | Start the Compose service in the background. |

Only `init` and `serve` run through Docker Compose. Run them from the trusted server checkout with the Compose variables set as described in [Start on Linux](#start-on-linux). They use the default service and container name. All other administration commands work from any directory. The original `docker exec nook-server node nook.mjs help` and `node nook.mjs` commands remain available.

### Pair and administer

Open the HTTPS origin, request a permanent device and compare its name with the pending list. Approve only the code shown on your own device within two minutes. QR invitations only start the request. Temporary sessions expire after eight hours and cannot be administrators. Personal sessions last 90 days. A passkey can renew a paired browser while the binding cookie is present. Revocation removes it, but cannot erase offline copies on another device.

```sh
nookctl pending
nookctl approve CODE admin
nookctl devices
```

Use `admin` for the first trusted administrator, `write` for editing or `read` for viewing. Desktop and Web administrators can manage devices, pending approvals, backups, audit events and AI settings. If every device is lost, use `nookctl recover --confirm` on the server and pair again using the terminal. Control of the host equals control of this workspace.

### Server Today and Web chat

Both features share one OpenAI-compatible HTTPS base URL. Only the server CLI can change it. The server appends `/chat/completions`. **Changing the provider clears both previous keys.** Check the destination before entering replacement keys. Desktop AI chat has its own local settings.

| Field | Value |
| --- | --- |
| `provider` | Trusted base URL such as `https://api.example.com/v1`, without credentials, query or fragment. |
| `todayModel`, `chatModel` | Separate model IDs for Today and Web chat. |
| `todayKey`, `chatKey` | Separate write-only API keys. `config` returns only `todayKeySet` and `chatKeySet` for these fields. |
| `todayEnabled` | `true` or `false`. Today also needs its own key. |
| `time`, `timezone` | 24-hour `HH:mm` and an IANA time zone. |
| `language` | `zh` or `en`. |
| `modules` | A comma-separated selection of `daily,tasks,notes,boards,schedule,loans,items`. Use `'[]'` to select none. |

Replace the example URL with your provider's base URL. Each command applies immediately.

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

AI calls are opt-in. Today sends selected records and Web chat sends supplied messages to the configured provider. The scheduler tries once per local day. Manual requests may incur additional charges.

## Recovery and updates

Keep both key files separately backed up. A startup and hourly check maintains one verified encrypted snapshot at data/latest.nook when missing or over 24 hours old. Copy it off the machine.

For a recovery check on the Docker host, run `nookctl restore /data/latest.nook --to /data/recovered`. Both paths are **container paths**. The source must be a `.nook` file directly under `/data` and the target a new subdirectory there. This creates a separate copy without switching the running service. The restored copy persists on the host under `$NOOK_ROOT/data/recovered`.

To restore on a spare host, run with Node 24 and the original keys, for example
`NOOK_HOME=/secure/new-directory NOOK_KEYS=/secure/keys node nook.mjs restore /secure/latest.nook`.
The target must not exist. Restore authenticates the snapshot, checks database integrity, resets device access and rotates the workspace ID. Verify before switching the service to the recovered directory. Restoring a snapshot may restore previous provider keys. Recheck config before starting.

The protocol uses /api/v1, record revisions, atomic batches, and retained tombstones. The upload limit is 32 MiB per request. Keep adequate memory and disk space for snapshots and initial reads. Never synchronize the database file directly. There is no automatic public registration.

## Interoperability check

After installing dependencies in sibling checkouts named `desktop`, `server` and `web`, run `../desktop/node_modules/.bin/tsx integration/roundtrip.ts` here. This checks the two client sync implementations against the encrypted server store. It uses synthetic records, memory-backed browser storage and simulated Tauri IPC. It never reads a personal database or calls an AI provider.
