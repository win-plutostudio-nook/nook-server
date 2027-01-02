// Run from desktop with node --import tsx ../server/integration/ai.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { http } from "../http.mjs";
import { store } from "../store.mjs";
import { Engine } from "../../web/src/engine";
import { memoryDisk } from "../../web/src/disk";
import { api } from "../../web/src/api";
import { runAI } from "../../web/src/ai";
import { message, newChat, saveChat } from "../../web/src/chat";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
test("all three apps pin the same package and install identical AI logic", () => {
  const digest = new Set<string>(),
    dependencies = new Set<string>();
  for (const folder of ["desktop", "web", "server"]) {
    const root = new URL("../../" + folder + "/", import.meta.url);
    const lock = JSON.parse(
      readFileSync(new URL("package-lock.json", root), "utf8"),
    );
    const { integrity, resolved } = lock.packages["node_modules/nook-ai-core"];
    assert.match(integrity, /^sha512-/);
    dependencies.add(resolved + "#" + integrity);
    digest.add(
      createHash("sha256")
        .update(
          readFileSync(
            new URL("node_modules/nook-ai-core/dist/ai/run.js", root),
          ),
        )
        .digest("hex"),
    );
  }
  assert.equal(digest.size, 1);
  assert.equal(dependencies.size, 1);
});
test("mobile tool loop via cookie-paired HTTP relay writes a single encrypted event", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nook-ai-integration-"));
  const db = store(dir, dir, true);
  const origin = "https://nook.example.test:7002";
  const server = http(db, { origin, login: "owner" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let engine: Engine | undefined;
  t.after(async () => {
    await engine?.stop();
    server.close();
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  let cookie = "";
  let rounds = 0;
  const key = "test-provider-credential";
  const event = {
    kind: "schedule",
    type: "event",
    day: "2027-01-04",
    time: "21:00",
    title: "SportsX 例会",
    body: "时间待定",
    action: "create",
  };
  db.app.configure(
    {
      provider: "https://api.deepseek.com",
      chatModel: "deepseek-flash",
      chatKey: key,
    },
    true,
  );
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("/api/v1/")) {
      return await new Promise<Response>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: url,
            method: init.method,
            headers: {
              ...init.headers,
              host: new URL(origin).host,
              origin,
              "tailscale-user-login": "owner",
              ...(cookie ? { cookie } : {}),
            },
          },
          (res) => {
            if (res.headers["set-cookie"])
              cookie = res.headers["set-cookie"]
                .map((c) => c.split(";")[0])
                .join("; ");
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => (text += chunk));
            res.on("end", () => {
              assert.ok(!text.includes(key));
              resolve(new Response(text, { status: res.statusCode }));
            });
          },
        );
        req.on("error", reject);
        req.end(init.body);
      });
    }
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    const body = JSON.parse(String(init.body));
    assert.equal(body.tools.length, 11);
    assert.match(body.messages[0].content, /Today is/);
    const fn =
      rounds === 0
        ? {
            name: "get_calendar_availability",
            arguments: JSON.stringify({ day: event.day }),
          }
        : rounds === 1
          ? {
              name: "mutate_nook",
              arguments: JSON.stringify({ actions: [event] }),
            }
          : null;
    if (rounds === 2) assert.ok(JSON.parse(body.messages.at(-1).content).saved);
    const delta = fn
      ? {
          tool_calls: [
            { id: "call-" + rounds, index: 0, type: "function", function: fn },
          ],
        }
      : { content: "已保存" };
    rounds++;
    const data = JSON.stringify({
      choices: [{ delta, finish_reason: fn ? "tool_calls" : "stop" }],
    });
    return new Response("data: " + data + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const pair = await api<{ code: string }>("/pair/start", { name: "Test" });
  db.approve(pair.code, "write");
  await api("/pair/claim", pair);
  engine = new Engine(await api("/session"), memoryDisk(), api);
  await engine.start();
  const chat = newChat("本月四号例会");
  chat.msgs.push(
    message("user", "四号晚上 SportsX 例会，时间待定，先放晚上九点"),
  );
  saveChat(engine, chat);
  const reply = await runAI(engine, chat, {
    signal: new AbortController().signal,
    onUpdate() {},
    confirm: async (plan) => ({ selected: plan.rows.map((r) => r.id) }),
  });
  assert.equal(reply.parts.at(-1)?.text, "已保存");
  assert.equal(rounds, 3);
  await engine.sync();
  const { records } = await api<{ records: any[] }>("/sync?since=0");
  assert.equal(records.length, 1);
  const { value } = records[0];
  assert.equal(records[0].kind, "schedule");
  for (const [k, v] of Object.entries(event))
    if (!["action", "kind", "type"].includes(k)) assert.equal(value[k], v);
  assert.equal(value.kind, "event");
});
