import { DatabaseSync } from "node:sqlite";
import {
  randomBytes,
  randomUUID,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { business } from "./business.mjs";

export const token = () => randomBytes(32).toString("base64url");
export const digest = (s) => createHash("sha256").update(s).digest("hex");
export function check(condition, status = 400, message = "invalid request") {
  if (!condition) throw Object.assign(new Error(message), { status });
}
function key(path, create) {
  if (create && !existsSync(path))
    writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
  const bytes = readFileSync(path);
  check(bytes.length === 32, 500, "invalid key");
  return bytes;
}
function encrypt(k, buf) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", k, iv);
  const body = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
function decrypt(k, buf) {
  const c = createDecipheriv("aes-256-gcm", k, buf.subarray(0, 12));
  c.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([c.update(buf.subarray(28)), c.final()]);
}

export function store(dir, keys, create = false) {
  const file = join(dir, "nook.sqlite");
  if (create) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(keys, { recursive: true, mode: 0o700 });
    check(!existsSync(file), 409, "already initialized");
  } else check(existsSync(file), 400, "run init first");
  const dataKey = key(join(keys, "data.key"), create),
    backupKey = key(join(keys, "backup.key"), create);
  const seal = (value) =>
    encrypt(dataKey, Buffer.from(JSON.stringify(value))).toString("base64");
  const open = (value) =>
    JSON.parse(decrypt(dataKey, Buffer.from(value, "base64")).toString());
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT);
 CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, label TEXT, role TEXT, temporary INTEGER, expires INTEGER,lastSeen INTEGER, auth TEXT UNIQUE, binding TEXT UNIQUE, passkey TEXT);
 CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, secret TEXT UNIQUE, code TEXT UNIQUE, label TEXT, temporary INTEGER, expires INTEGER,role TEXT);
 CREATE TABLE IF NOT EXISTS events(at INTEGER,event TEXT,device TEXT);
 CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY,expires INTEGER);`);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  function atomic(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const audit = (event, device = "cli") =>
    run("INSERT INTO events VALUES(?,?,?)", Date.now(), event, device);
  if (create)
    atomic(() => {
      run("INSERT INTO meta VALUES('workspace',?)", randomUUID());
      run("INSERT INTO meta VALUES('check',?)", seal("nook"));
      run("INSERT INTO meta VALUES('backupKey',?)", digest(backupKey));
      audit("init");
    });
  check(open(get("SELECT v FROM meta WHERE k='check'").v) === "nook", 500);
  check(
    get("SELECT v FROM meta WHERE k='backupKey'").v === digest(backupKey),
    500,
    "invalid backup key",
  );
  const workspace = get("SELECT v FROM meta WHERE k='workspace'").v;
  const app = business({ db, seal, open, audit });
  const devices = () =>
    all(
      "SELECT id,label,role,temporary,expires,lastSeen FROM devices WHERE expires>? OR passkey IS NOT NULL",
      Date.now(),
    ).map(({ label, ...d }) => ({
      ...d,
      name: open(label),
      temporary: !!d.temporary,
    }));
  const pending = () =>
    all(
      "SELECT id,label,temporary,expires FROM requests WHERE expires>? AND role IS NULL",
      Date.now(),
    ).map(({ label, ...r }) => ({
      ...r,
      name: open(label),
      temporary: !!r.temporary,
    }));
  const logs = () => all("SELECT * FROM events ORDER BY rowid DESC LIMIT 100");
  function approve(code, role, actor = "cli", id) {
    if (actor === "cli" && !role)
      role = devices().some((d) => d.role === "admin") ? "read" : "admin";
    check(["admin", "write", "read"].includes(role) && /^\d{8}$/.test(code));
    return atomic(() => {
      const r = get(
        "SELECT * FROM requests WHERE code=? AND expires>? AND role IS NULL",
        digest(String(code)),
        Date.now(),
      );
      check(
        r && (actor === "cli" || r.id === id),
        400,
        "invalid or expired code",
      );
      check(
        !r.temporary || role !== "admin",
        400,
        "temporary devices cannot administer",
      );
      run("UPDATE requests SET role=? WHERE id=?", role, r.id);
      audit("approve:" + r.id + ":" + role, actor);
      return { ok: true };
    });
  }
  function revoke(id, actor = "cli") {
    check(typeof id === "string" && id !== actor);
    return atomic(() => {
      check(run("DELETE FROM devices WHERE id=?", id).changes, 404);
      audit("revoke:" + id, actor);
      return { ok: true };
    });
  }
  function recover() {
    atomic(() => {
      db.exec("DELETE FROM devices; DELETE FROM requests; DELETE FROM invites");
      audit("recover");
    });
  }
  function backup(actor = "cli") {
    const dest = join(dir, "latest.nook"),
      tmp = dest + "." + randomUUID();
    try {
      const bytes = atomic(() => {
        const tables = all(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        ).map(({ name }) => {
          check(/^\w+$/.test(name));
          return [name, all('SELECT * FROM "' + name + '"')];
        });
        return Buffer.from(JSON.stringify({ version: 1, tables }));
      });
      writeFileSync(tmp, encrypt(backupKey, bytes), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      check(decrypt(backupKey, readFileSync(tmp)).equals(bytes), 500);
      renameSync(tmp, dest);
      audit("backup", actor);
      return { ok: true };
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  // Restore into a freshly initialized spare directory using the original key files.
  function restore(path) {
    const { version, tables } = JSON.parse(
      decrypt(backupKey, readFileSync(path)).toString(),
    );
    check(create && version === 1);
    atomic(() => {
      for (const [name, rows] of tables) {
        check(/^\w+$/.test(name));
        if (["devices", "requests", "invites"].includes(name)) continue;
        db.exec('DELETE FROM "' + name + '"');
        for (const row of rows) {
          const cols = Object.keys(row);
          check(cols.every((x) => /^\w+$/.test(x)));
          run(
            'INSERT INTO "' +
              name +
              '" (' +
              cols.map((x) => '"' + x + '"').join(",") +
              ") VALUES (" +
              cols.map(() => "?").join(",") +
              ")",
            ...Object.values(row),
          );
        }
      }
      check(open(get("SELECT v FROM meta WHERE k='check'").v) === "nook");
      run("UPDATE meta SET v=? WHERE k='workspace'", randomUUID());
      audit("restore");
    });
  }
  return {
    db,
    run,
    get,
    all,
    open,
    seal,
    app,
    audit,
    atomic,
    workspace,
    devices,
    pending,
    logs,
    approve,
    revoke,
    recover,
    backup,
    restore,
  };
}
