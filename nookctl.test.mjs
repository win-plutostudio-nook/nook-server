import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dummy = "synthetic-test-only";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "nookctl-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(
    join(dir, "docker"),
    `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.CALLS, JSON.stringify({ argv, input }) + "\\n");
console.log('{"ok":true}');
process.exitCode = Number(process.env.FAKE_EXIT || 0);
`,
    { mode: 0o700 },
  );

  return (args, input = "", env = {}) => {
    writeFileSync(log, "");
    const result = spawnSync("./nookctl", args, {
      cwd: import.meta.dirname,
      env: {
        PATH: dir + ":" + process.env.PATH,
        HOME: dir,
        CALLS: log,
        ...env,
      },
      encoding: "utf8",
      input,
      timeout: 5000,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    const output = result.stdout + result.stderr;
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    assert.ok(!output.includes(dummy));
    for (const call of calls) assert.ok(!call.argv.join(" ").includes(dummy));
    return { status: result.status, output, calls };
  };
}

test("help stays local even for destructive commands", (t) => {
  const run = fixture(t);
  for (const args of [
    ["help"],
    ["--help"],
    ["config", "--help"],
    ["recover", "--help"],
    ["recover", "--confirm", "--help"],
    ["revoke", "--help"],
    ["restore", "--help"],
  ]) {
    const { status, output, calls } = run(args);
    assert.deepEqual(calls, [], args.join(" "));
    assert.equal(status, 0, output);
    assert.ok(output.trim());
  }
});

test("status, runtime logs and audit target the selected container", (t) => {
  const run = fixture(t);
  const name = "nook-test";
  const invoke = (args) => {
    const result = run(args, "", { NOOK_CONTAINER: name });
    assert.equal(result.status, 0);
    assert.equal(result.calls.length, 1);
    return result.calls[0].argv;
  };
  const status = invoke(["status"]);
  assert.deepEqual(status.slice(0, 3), ["container", "inspect", "--format"]);
  assert.equal(status.at(-1), name);
  assert.ok(!status[3].includes(".Env"));
  assert.deepEqual(invoke(["logs", "-f", "--tail", "3"]), [
    "logs",
    "--tail",
    "3",
    "--follow",
    name,
  ]);
  assert.deepEqual(invoke(["audit"]), [
    "exec",
    name,
    "node",
    "nook.mjs",
    "audit",
  ]);
  assert.equal(run(["status"], "", { FAKE_EXIT: "1" }).status, 1);
});

test("only lifecycle commands use the checkout Compose file", (t) => {
  const run = fixture(t);
  for (const [command, action] of [
    ["init", ["run", "--rm", "nook", "init"]],
    ["serve", ["up", "-d", "nook"]],
  ]) {
    assert.deepEqual(run([command]).calls[0].argv, [
      "compose",
      "-f",
      "./compose.yaml",
      ...action,
    ]);
    assert.deepEqual(run([command, "--help"]).calls, []);
    const other = run([command], "", { NOOK_CONTAINER: "different-nook" });
    assert.notEqual(other.status, 0);
    assert.deepEqual(other.calls, []);
  }
});

test("restore always selects a separate target inside the data mount", (t) => {
  const run = fixture(t);
  const args = ["restore", "/data/latest.nook", "--to", "/data/recovered"];
  assert.deepEqual(run(args).calls[0].argv, [
    "exec",
    "-e",
    "NOOK_HOME=/data/recovered",
    "nook-server",
    "node",
    "nook.mjs",
    "restore",
    "/data/latest.nook",
  ]);
  for (const dest of [
    "/data",
    "/keys",
    "/data/../keys",
    "/data/.",
    "/data/a/b",
  ]) {
    const r = run([...args.slice(0, -1), dest]);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.calls, []);
  }
});

test("bad arguments never reach Docker or reveal input", (t) => {
  const run = fixture(t);
  for (const args of [
    ["config", "set", "time", "25:00"],
    ["config", "set", "todayEnabled", "0"],
    ["config", "set", "todayMaxTokens", "0"],
    ["config", "set", "chatMaxTokens", "01"],
    ["config", "set", "todayMaxTokens", "1.1"],
    ["config", "set", "chatMaxTokens", "9007199254740992"],
    ["config", "set", "todayMaxTokens", "1e5"],
    ["config", "set", "modules", "notes,notes"],
    ["config", "set", "modules", "admin"],
    ["config", "set", "provider", "http://example.test/v1"],
    ["config", "set", "provider", "https://user:" + dummy + "@example.test/v1"],
    ["config", "set", "provider", "https://example.test/v1?secret=" + dummy],
    ["config", "set", "__proto__", "value"],
    ["config", "clear", "provider"],
    ["backup", "--force"],
    ["recover", "--confirm", "extra"],
    ["logs", "--tail", "-1"],
    ["config", "set", "chatKey", "--stdin"],
    ["configure"],
  ]) {
    const r = run(args, args[0] === "configure" ? dummy : "");
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.calls, []);
  }
});

test("devices, explicit approval roles and confirmed recovery reach the container", (t) => {
  const run = fixture(t);
  for (const args of [
    ["devices"],
    ["recover", "--confirm"],
    ...["admin", "write", "read"].map((role) => ["approve", "12345678", role]),
  ]) {
    const { status, output, calls } = run(args);
    assert.equal(status, 0, output);
    assert.deepEqual(
      calls.map((c) => c.argv),
      [["exec", "nook-server", "node", "nook.mjs", ...args]],
    );
  }
});

test("invalid approvals, unconfirmed recovery and literal keys fail locally", (t) => {
  const run = fixture(t);
  for (const args of [
    ["approve", "12345678"],
    ["approve", "12345678", "owner"],
    ["approve", "1234567", "read"],
    ["approve", "1234567x", "admin"],
    ["recover"],
    ["recover", "yes"],
    ["config", "set", "todayKey", dummy],
    ["config", "set", "chatKey", dummy],
  ]) {
    const { status, calls } = run(args);
    assert.deepEqual(calls, []);
    assert.notEqual(status, 0);
  }
});

test("configuration sends typed JSON and secrets only through stdin", (t) => {
  const run = fixture(t);
  const provider = "https://provider.example.test/v1";
  const patch = { chatKey: dummy, todayEnabled: false };
  for (const [args, expected, input] of [
    [["config", "set", "provider", provider], { provider }],
    [["config", "set", "todayEnabled", "true"], { todayEnabled: true }],
    [["config", "set", "todayMaxTokens", "12345"], { todayMaxTokens: 12345 }],
    [["config", "set", "chatMaxTokens", "5000"], { chatMaxTokens: 5000 }],
    [["config", "set", "todayMaxTokens", "default"], { todayMaxTokens: null }],
    [["config", "clear", "chatMaxTokens"], { chatMaxTokens: null }],
    [["config", "set", "todayEnabled", "false"], { todayEnabled: false }],
    [
      ["config", "set", "modules", "notes,tasks"],
      { modules: ["notes", "tasks"] },
    ],
    [["config", "set", "time", "07:00"], { time: "07:00" }],
    [
      ["config", "set", "todayKey", "--stdin"],
      { todayKey: dummy },
      dummy + "\n",
    ],
    [["config", "clear", "chatKey"], { chatKey: "" }],
    [["configure"], patch, JSON.stringify(patch)],
  ]) {
    const { status, output, calls } = run(args, input);
    assert.equal(status, 0, output);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, [
      "exec",
      "-i",
      "nook-server",
      "node",
      "nook.mjs",
      "configure",
    ]);
    assert.deepEqual(JSON.parse(calls[0].input), expected);
  }
});

test("the host CLI handles quotes, input boundaries and help without host Node", (t) => {
  const run = fixture(t);
  const noNode = { PATH: "/usr/bin:/bin" };
  for (const args of [
    ["help"],
    ["update", "--help"],
    ["uninstall", "--help"],
  ]) {
    const r = run(args, "", noNode);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.calls, []);
  }
  for (const value of [dummy + "\n\n", dummy + "\0", "a".repeat(8193), ""]) {
    const r = run(["config", "set", "todayKey", "--stdin"], value);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.calls, []);
  }
  const key = dummy + '\\"!$()';
  const saved = run(["config", "set", "todayKey", "--stdin"], key + "\r\n");
  assert.deepEqual(JSON.parse(saved.calls[0].input), { todayKey: key });
  for (const args of [
    ["update", "main"],
    ["uninstall", "--force"],
    ["uninstall", "--confirm"],
  ]) {
    const result = run(args);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  }
});
