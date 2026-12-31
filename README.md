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

## Pair and administer

Open the HTTPS origin, request a permanent device and compare its name with the pending list. Approve only the code shown on your own device within two minutes. QR invitations only start the request. Temporary sessions expire after eight hours and cannot be administrators. Personal sessions last 90 days. A passkey can renew a paired browser while the binding cookie is present. Revocation removes it, but cannot erase offline copies on another device.

```sh
docker exec nook-server node nook.mjs pending
docker exec nook-server node nook.mjs approve CODE admin
docker exec nook-server node nook.mjs devices
docker exec nook-server node nook.mjs revoke DEVICE_ID
docker exec nook-server node nook.mjs deny REQUEST_ID
docker exec nook-server node nook.mjs audit
docker exec nook-server node nook.mjs config
docker exec -i nook-server node nook.mjs configure < /secure/config.json
docker exec nook-server node nook.mjs backup
```

The CLI also accepts write or read in place of admin. Without a role the first grant creates an administrator and subsequent grants are read-only. Device access, pending approvals, backups, audit events and AI settings are available in the Web administrator view. If every device is lost, use `node nook.mjs recover --confirm` in the container to revoke all devices and pending requests. Pair again using the terminal. Control of the host equals control of this workspace.

AI calls are opt-in. The CLI accepts partial JSON with provider (a trusted HTTPS OpenAI-compatible base URL ending in /v1), todayModel, chatModel, todayKey, chatKey, language (zh/en), time (HH:mm), timezone, modules and todayEnabled. Changing provider clears old keys. Keys are write-only. Configuring AI sends selected records or user messages to the chosen provider. The scheduler tries once per local day. Manual requests may incur additional charges.

## Recovery and updates

Keep both key files separately backed up. A startup and hourly check maintains one verified encrypted snapshot at data/latest.nook when missing or over 24 hours old. Copy it off the machine. To restore on a spare host, run with Node 24 and the original keys, for example
`NOOK_HOME=/secure/new-directory NOOK_KEYS=/secure/keys node nook.mjs restore /secure/latest.nook`.
The target must not exist. Restore authenticates the snapshot, checks database integrity, resets device access and rotates the workspace ID. Verify before switching the service to the recovered directory. Restoring a snapshot may restore previous provider keys. Recheck config before starting.

The protocol uses /api/v1, record revisions, atomic batches, and retained tombstones. The upload limit is 32 MiB per request. Keep adequate memory and disk space for snapshots and initial reads. Never synchronize the database file directly. There is no automatic public registration.

## Interoperability check

After installing dependencies in sibling checkouts named `desktop`, `server` and `web`, run `../desktop/node_modules/.bin/tsx integration/roundtrip.ts` here. This checks the two client sync implementations against the encrypted server store. It uses synthetic records, memory-backed browser storage and simulated Tauri IPC. It never reads a personal database or calls an AI provider.
