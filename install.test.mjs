import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The installer sees local Git repositories and a Docker double, never a daemon.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "nook-installer-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const source = join(home, "nook-server.git");
  const web = join(home, "nook-web.git");
  const root = join(home, "private data");
  const cli = join(home, ".local/bin/nookctl");
  const log = join(home, "docker.log");
  const env = {
    HOME: home,
    PATH: home + ":/usr/bin:/bin",
    NOOK_ROOT: root,
    NOOK_LOGIN: "fixture@example.invalid",
    NOOK_ORIGIN: "https://fixture.example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  function run(args, overrides = {}, ok = true) {
    writeFileSync(log, "");
    const [exe, ...rest] = args;
    const r = spawnSync(exe, rest, {
      cwd: home,
      env: { ...env, ...overrides },
      encoding: "utf8",
      timeout: 20000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.error) throw r.error;
    assert.equal(r.status === 0, ok, r.stdout + r.stderr);
    return { text: r.stdout + r.stderr, log: readFileSync(log, "utf8") };
  }
  const git = (dir, ...args) => run(["git", "-C", dir, ...args]).text.trim();
  function commit(dir) {
    git(dir, "add", ".");
    git(
      dir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    return git(dir, "rev-parse", "HEAD");
  }
  writeFileSync(
    join(home, ".gitconfig"),
    '[url "file://' +
      home +
      '/"]\n  insteadOf = https://github.com/win-plutostudio-nook/\n',
  );
  for (const dir of [web, source]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    for (const file of ["package.json", "package-lock.json"])
      writeFileSync(join(dir, file), "{}");
  }
  for (const file of [
    "index.html",
    "src/main.ts",
    "public/icon.svg",
    "tsconfig.json",
    "vite.config.ts",
  ]) {
    mkdirSync(join(web, file, ".."), { recursive: true });
    writeFileSync(join(web, file), "fixture");
  }
  writeFileSync(join(source, "web.revision"), commit(web) + "\n");
  for (const file of [
    "Dockerfile",
    "nook.mjs",
    "store.mjs",
    "business.mjs",
    "agenda.mjs",
    "ai.mjs",
    "auth.mjs",
    "http.mjs",
    "install.sh",
    "nookctl",
  ]) {
    cpSync(join(import.meta.dirname, file), join(source, file));
  }
  commit(source);
  writeFileSync(
    join(home, "mv"),
    '#!/bin/sh\nif [ -n "$FAIL_SWAP" ] && [ "$3" = "$HOME/.config/nook-server/current" ]; then exit 1; fi\nexec /bin/mv "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(join(home, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(
    join(home, "docker"),
    [
      "#!/usr/bin/env bash",
      "set -eu",
      'echo "$*" >> "$HOME/docker.log"',
      'cd "$HOME"',
      'case "$1" in',
      "  context) echo unix:///var/run/docker.sock;;",
      "  info) echo local;;",
      '  build) [[ ! -v FAIL_BUILD ]]; printf "sha256:%064d" 1 > "$5";;',
      '  run) echo first > "$NOOK_ROOT/data/nook.sqlite"; for k in data backup; do echo key > "$NOOK_ROOT/keys/$k.key"; done;;',
      '  create) [[ ! -v FAIL_CREATE ]]; echo "$5" | cut -d= -f2 > label; printf "%064d\\n" "${NEXT:-1}" | tee id;;',
      "  container)",
      "    if [[ $2 == ls ]]; then if [[ -f id ]]; then cat id; fi; exit; fi",
      "    [[ ! -v FAIL_INSPECT ]]",
      '    case "$4" in',
      '      *Config.User*) echo "$(id -u):$(id -g) host";;',
      "      *State.Running*) echo true;;",
      '      *Config.Env*) printf "NOOK_ORIGIN=%s\\nNOOK_LOGIN=%s\\n" "$NOOK_ORIGIN" "$NOOK_LOGIN";;',
      "      *compose.service*) echo nook;;",
      '      *compose.project.config_files*) echo "${PROJECT:-$HOME/nook-server.git}/compose.yaml";;',
      '      *Destination*/web*) echo "bind:$HOME/legacy-web:false";;',
      '      *Destination*) if [[ $4 == *"/keys"* ]]; then echo "bind:$NOOK_ROOT/keys:true"; else echo "bind:${MOUNT:-$NOOK_ROOT}/data:true"; fi;;',
      "      *Labels*) cat label;;",
      "      *Name*) echo /nook-server.previous;;",
      "    esac;;",
      "  exec) if [[ $4 == nook.mjs ]]; then [[ ! -v FAIL_BACKUP ]]; else [[ ! -v FAIL_READY ]]; fi;;",
      '  logs) echo "Nook ready on loopback";;',
      "  stop|start) :;;",
      "  rename) if [[ $3 == nook-server ]]; then [[ ! -v FAIL_RENAME ]]; mv previous id; mv prevlabel label; else mv id previous; mv label prevlabel; fi;;",
      '  rm) [[ ! -v FAIL_REMOVE ]]; if [[ -f previous && $(cat previous) == "${!#}" ]]; then rm previous prevlabel; else rm id label; fi;;',
      "  *) exit 2;;",
      "esac",
    ].join("\n"),
    { mode: 0o700 },
  );
  return {
    home,
    root,
    cli,
    run,
    install: [join(source, "install.sh")],
    advance: () => commit(source),
  };
}

test("install, repeat, update, remove and reinstall preserve the workspace", (t) => {
  const { root, cli, run, install, advance } = fixture(t);
  assert.match(run(install).log, /^run .* init$/m);
  assert.doesNotMatch(run(install).log, /^(run|stop|rm|build) /m);
  assert.doesNotMatch(run([cli, "update"]).log, /^(build|stop) /m);
  advance();
  const updated = run([cli, "update"], { NEXT: "2" }).log;
  assert.match(
    updated,
    /backup[\s\S]*stop [0-9]+[\s\S]*start [0-9]+[\s\S]*rm [0-9]+/,
  );
  assert.doesNotMatch(updated, /^run .* init$/m);
  assert.doesNotMatch(run([cli, "uninstall"], {}, false).log, /^(stop|rm) /m);
  run([cli, "uninstall", "--confirm"]);
  assert.equal(existsSync(cli), false);
  assert.equal(readFileSync(join(root, "keys/data.key"), "utf8"), "key\n");
  assert.equal(readFileSync(join(root, "data/nook.sqlite"), "utf8"), "first\n");
  assert.doesNotMatch(run(install).log, /^run .* init$/m);
});

test("identity, settings, mounts and inspect failures block destructive operations", (t) => {
  const { home, cli, run, install } = fixture(t);
  run(install);
  const remove = [cli, "uninstall", "--confirm"];
  for (const mismatch of [
    { NOOK_CONTAINER: "other" },
    { NOOK_ROOT: home },
    { NOOK_LOGIN: "other" },
    { NOOK_ORIGIN: "https://other.invalid" },
    { FAIL_INSPECT: "1" },
    { MOUNT: home },
    { DOCKER_HOST: "tcp://example.invalid" },
  ])
    assert.doesNotMatch(run(remove, mismatch, false).log, /^(stop|rm|exec) /m);
  writeFileSync(join(home, "label"), "unrelated");
  assert.doesNotMatch(run(remove, {}, false).log, /^(stop|rm|exec) /m);
  writeFileSync(join(home, "id"), "9".repeat(64));
  assert.doesNotMatch(run(remove, {}, false).log, /^(stop|rm|exec) /m);
});

test("an incomplete or redirected workspace never gets initialized", (t) => {
  const { home, root, run, install } = fixture(t);
  mkdirSync(join(root, "keys"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "keys/data.key"), "keep");
  assert.doesNotMatch(run(install, {}, false).log, /^(run|build) /m);
  symlinkSync(home, join(root, "data"));
  assert.doesNotMatch(run(install, {}, false).log, /^(run|build) /m);
  assert.equal(readFileSync(join(root, "keys/data.key"), "utf8"), "keep");
});

test("failed builds and backups keep serving, failed switches restart the old container", (t) => {
  const { cli, run, install, advance } = fixture(t);
  run(install);
  advance();
  for (const cause of [
    "FAIL_BUILD",
    "FAIL_BACKUP",
    "FAIL_CREATE",
    "FAIL_READY",
  ]) {
    const { log } = run([cli, "update"], { NEXT: "2", [cause]: "1" }, false);
    if (cause === "FAIL_BUILD" || cause === "FAIL_BACKUP")
      assert.doesNotMatch(log, /^stop /m);
    else assert.match(log, /start 0{63}1/);
    assert.doesNotMatch(log, /^rm (?:-f )?0{63}1/m);
    assert.match(run(install).text, /Already installed/);
  }
});

test("first start can retry another port without replacing data or leaving a CLI link", (t) => {
  const { install, run, cli, root } = fixture(t);
  run(install, { FAIL_READY: "1" }, false);
  writeFileSync(join(root, "data/nook.sqlite"), "keep");
  run(install, { NOOK_PORT: "22442", FAIL_SWAP: "1" }, false);
  assert.equal(existsSync(cli), false);
  const retry = run(install, { NOOK_PORT: "22442" });
  assert.match(retry.log, /PORT=22442/);
  assert.doesNotMatch(retry.log, /^run .* init$/m);
  assert.equal(readFileSync(join(root, "data/nook.sqlite"), "utf8"), "keep");
});

test("a failed container cleanup or rename must never restart a second database writer", (t) => {
  for (const cause of ["FAIL_REMOVE", "FAIL_RENAME"]) {
    const { install, run, cli, advance } = fixture(t);
    run(install);
    advance();
    const r = run(
      [cli, "update"],
      { NEXT: "2", FAIL_READY: "1", [cause]: "1" },
      false,
    );
    assert.doesNotMatch(r.log, /^start 0{63}1/m);
    assert.match(r.text, /0{63}1/);
  }
});

test("adoption needs the original Compose checkout and preserves the old Web mount", (t) => {
  const { install, home, root, run, cli } = fixture(t);
  const adopt = [...install, "--adopt"];
  writeFileSync(join(home, "id"), "3".repeat(64));
  writeFileSync(join(home, "label"), "legacy");
  writeFileSync(join(home, "legacy-web"), "untouched");
  for (const path of ["data/nook.sqlite", "keys/data.key", "keys/backup.key"]) {
    mkdirSync(join(root, path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, path), "original");
  }
  assert.doesNotMatch(run(install, {}, false).log, /^(stop|rm|exec) /m);
  assert.doesNotMatch(
    run(adopt, { PROJECT: "/other" }, false).log,
    /^(stop|rm|exec) /m,
  );
  const result = run(adopt);
  assert.match(result.log, /backup[\s\S]*stop 3{64}/);
  assert.doesNotMatch(result.log, /^run .* init$/m);
  assert.equal(readFileSync(join(home, "legacy-web"), "utf8"), "untouched");
  assert.equal(
    readFileSync(join(root, "data/nook.sqlite"), "utf8"),
    "original",
  );
  assert.match(run([cli, "config"]).log, /exec 0{63}1 node nook.mjs config/);
});
