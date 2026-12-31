#!/usr/bin/env node
import {
  readFileSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { store, check } from "./store.mjs";
import { http } from "./http.mjs";
process.umask(0o077);
const [cmd, arg, role] = process.argv.slice(2);
const {
  NOOK_HOME: dir = "./data",
  NOOK_KEYS: keys = "./keys",
  NOOK_WEB: web,
  NOOK_LOGIN: login,
  NOOK_ORIGIN: origin,
  NOOK_PROXY: proxy,
  PORT = "18082",
} = process.env;
function main() {
  if (!cmd || cmd === "help")
    return "init | serve | pending | approve CODE <admin|read|write> | deny ID | devices | revoke ID | recover --confirm | audit | config | configure < JSON | backup | restore FILE (new data directory only)";
  if (cmd === "restore")
    check(
      arg &&
        existsSync(join(keys, "data.key")) &&
        existsSync(join(keys, "backup.key")),
    );
  if (cmd === "restore") {
    check(!existsSync(dir), 409, "use a new directory");
    const stage = mkdtempSync(resolve(dir) + ".restore-");
    try {
      const restored = store(stage, keys, true);
      try {
        restored.restore(arg);
        check(
          restored.get("PRAGMA integrity_check").integrity_check === "ok",
          500,
        );
      } finally {
        restored.db.close();
      }
      renameSync(stage, dir);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return { ok: true };
  }
  const s = store(dir, keys, cmd === "init");
  switch (cmd) {
    case "init":
      return { workspace: s.workspace };
    case "pending":
      return s.pending();
    case "approve":
      return s.approve(arg, role);
    case "deny":
      check(arg);
      s.run("DELETE FROM requests WHERE id=?", arg);
      s.audit("deny");
      return { ok: true };
    case "devices":
      return s.devices();
    case "revoke":
      return s.revoke(arg);
    case "audit":
      return s.logs();
    case "config":
      return s.app.config();
    case "configure": {
      const result = s.app.configure(JSON.parse(readFileSync(0, "utf8")), true);
      s.audit("config.updated");
      return result;
    }
    case "recover":
      check(arg === "--confirm");
      s.recover();
      return { ok: true };
    case "backup":
      return s.backup();

    case "serve": {
      const server = http(s, { origin, login, web, proxy });
      server.listen(Number(PORT), "127.0.0.1", () => {
        const tick = () =>
          s.app
            .tick()
            .catch((error) =>
              console.error(
                "Today generation failed",
                error?.aiReason ?? "internal",
              ),
            );
        setInterval(tick, 60000);
        tick();
        const maintain = () => {
          try {
            const latest = statSync(join(dir, "latest.nook"), {
              throwIfNoEntry: false,
            });
            if (!latest || Date.now() - latest.mtimeMs >= 86400000)
              s.backup("server");
          } catch {
            console.error("Backup failed");
          }
        };
        maintain();
        setInterval(maintain, 3600000);
        console.log("Nook ready on loopback");
      });
      return;
    }
    default:
      throw new Error("unknown command");
  }
}
try {
  const result = main();
  if (result) console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(
    e.status
      ? e.message
      : "Command failed. Check data directory, keys, arguments and permissions.",
  );
  process.exitCode = 1;
}
