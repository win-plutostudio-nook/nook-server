import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { store } from "./store.mjs";
import { http } from "./http.mjs";

test("private proxy, first approval, web and desktop credentials, conflict, backup and revocation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nook-test-"));
  const s = store(dir, dir, true);
  const origin = "https://nook.example.test:7002";
  const server = http(s, { origin, login: "owner" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function call(path, body, headers = {}, expected = 200) {
    const reqHeaders = {
      host: new URL(origin).host,
      origin,
      "tailscale-user-login": "owner",
      "x-nook": "1",
      "content-type": "application/json",
      ...headers,
    };
    if (!reqHeaders.origin) delete reqHeaders.origin;
    const data = await new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: server.address().port,
          path: "/api/v1" + path,
          method: body ? "POST" : "GET",
          headers: reqHeaders,
        },
        (res) => {
          let buf = "";
          res.on("data", (chunk) => (buf += chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: JSON.parse(buf),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    assert.equal(data.status, expected, path + " " + data.body.error);
    return data;
  }
  await call("/session", undefined, {}, 401);
  await call(
    "/pair/start",
    { name: "test" },
    { "tailscale-user-login": "guest" },
    403,
  );
  await call(
    "/pair/start",
    { name: "test" },
    { origin: "https://other.example.test" },
    403,
  );
  await call(
    "/pair/start",
    { name: "test" },
    { host: "other.example.test" },
    403,
  );
  const { body: admin } = await call("/pair/start", { name: "admin" });
  assert.equal((await call("/pair/claim", admin)).body.pending, true);
  assert.equal(JSON.stringify(s.pending()).includes(admin.code), false);
  s.approve(admin.code);
  const session = await call("/pair/claim", admin);
  assert.equal(session.body.token, undefined);
  const cookies = session.headers["set-cookie"];
  assert.ok(
    cookies.every(
      (c) =>
        c.includes("HttpOnly") &&
        c.includes("Secure") &&
        c.includes("SameSite=Strict"),
    ),
  );
  const h = { cookie: cookies.map((c) => c.split(";")[0]).join("; ") };
  await call("/pair/claim", admin, {}, 410);
  await call("/admin/backup", {}, { ...h, origin: "" }, 403);
  const { body: invite } = await call("/pair/invite", {}, h);
  const start = { name: "desktop", invite: invite.url.split("=")[1] };
  const { body: desktop } = await call("/pair/start", start);
  await call("/pair/start", start, {}, 403);
  await call("/admin/approve", { ...desktop, role: "write" }, h);
  const { body: device } = await call(
    "/pair/claim",
    { ...desktop, native: true },
    { origin: "" },
  );
  const native = { authorization: "Bearer " + device.token, origin: "" };
  await call("/admin/config", undefined, native, 403);
  const patch = {
    workspace: s.workspace,
    changes: [
      {
        kind: "notes",
        id: "item",
        base: 0,
        value: { id: "item", body: "secret-note" },
      },
    ],
  };
  await call("/sync", patch, native);
  const conflict = await call("/sync", patch, h, 409);
  assert.equal(conflict.body.records[0].rev, 1);
  const config = await call(
    "/admin/config",
    { todayKey: "private-test-value" },
    h,
  );
  assert.equal(config.body.todayKey, undefined);
  await call("/admin/backup", {}, h);
  const backup = join(dir, "latest.nook");
  assert.ok(!readFileSync(backup).includes("secret-note"));
  const copy = store(join(dir, "restored"), dir, true);
  try {
    copy.restore(backup);
    assert.notEqual(
      copy.get("SELECT v FROM meta WHERE k='workspace'").v,
      s.workspace,
    );
    assert.equal(copy.devices().length, 0);
    assert.ok(copy.app.config().todayKeySet);
    assert.equal(
      copy.open(copy.get("SELECT payload FROM sync_records").payload).value
        .body,
      "secret-note",
    );
  } finally {
    copy.db.close();
  }
  await call("/admin/revoke", { id: device.id }, h);
  await call("/sync", undefined, native, 401);
  const { body: temp } = await call("/pair/start", {
    name: "temp",
    temporary: true,
  });
  await call("/admin/approve", { ...temp, role: "admin" }, h, 400);
  await call("/admin/approve", { ...temp, role: "read" }, h);
  const { body: guest } = await call(
    "/pair/claim",
    { ...temp, native: true },
    { origin: "" },
  );
  assert.ok(guest.expires <= Date.now() + 8 * 3600000);
  await call(
    "/sync",
    patch,
    { authorization: "Bearer " + guest.token, origin: "" },
    403,
  );
  await call("/logout", {}, h);
  await call("/session", undefined, h, 401);
});
