import { serverProvider } from "nook-ai-core/server";
import { adapter, sse } from "nook-ai-core/ai/providers";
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
              body: res.headers["content-type"]?.startsWith("text/event-stream")
                ? buf
                : JSON.parse(buf),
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
  assert.throws(() => s.approve(admin.code), /choose a device role/);
  assert.equal((await call("/pair/claim", admin)).body.pending, true);
  s.approve(admin.code, "admin");
  const session = await call("/pair/claim", admin);
  assert.equal(session.body.role, "admin");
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
  // Simulate an existing workspace whose encrypted config predates token limits.
  s.run(
    "INSERT INTO ai_state (k,v) VALUES (?,?)",
    "config",
    s.seal({ todayModel: "legacy-model" }),
  );
  const { body: legacy } = await call("/admin/config", undefined, h);
  assert.equal(legacy.todayModel, "legacy-model");
  assert.equal(legacy.todayMaxTokens, null);
  assert.equal(legacy.chatMaxTokens, null);
  const config = await call(
    "/admin/config",
    {
      todayKey: "private-test-value",
      todayEnabled: true,
      todayMaxTokens: 1234,
    },
    h,
  );
  assert.equal(config.body.todayKey, undefined);
  const failures = t.mock.method(console, "error", () => {});
  const provider = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [
        {
          finish_reason: "length",
          message: { content: "private partial response" },
        },
      ],
    }),
  );
  const failure = await call("/today", {}, native, 502);
  assert.deepEqual(failure.body, {
    error: "AI provider request failed",
    aiReason: "output_limit",
  });
  assert.equal(
    JSON.parse(provider.mock.calls[0].arguments[1].body).max_tokens,
    1234,
  );
  assert.deepEqual(failures.mock.calls[0].arguments, [
    "AI provider request failed",
    "output_limit",
  ]);
  await call("/admin/config", { todayMaxTokens: null }, h);
  await call("/today", {}, h, 502);
  assert.ok(
    !("max_tokens" in JSON.parse(provider.mock.calls[1].arguments[1].body)),
  );
  await call("/ai", undefined, {}, 401);
  await call("/ai/stream", {}, h, 409);
  s.app.configure(
    {
      provider: "https://api.deepseek.com/v1/",
      todayKey: "private-test-value",
      chatModel: "deepseek-flash",
    },
    true,
  );
  const { body: adminView } = await call("/admin/config", undefined, h);
  const ai = adminView.ai;
  ai.providers[0].key = "chat-credential";
  const saved = await call("/admin/config", { ai }, h);
  const { body: runtime } = await call("/ai", undefined, native);
  assert.doesNotMatch(
    JSON.stringify([saved.body, runtime]),
    /private-test-value|chat-credential/,
  );
  const translation = serverProvider(runtime, "translation");
  assert.equal(translation.kind, "deepseek");
  assert.equal(translation.effort, "none");
  const wire = adapter(translation.api, translation.kind);
  function makeRequest(p, tools = [], turn = []) {
    return wire.body({
      provider: p,
      model: p.model,
      effort: p.effort,
      system: "test",
      tools,
      msgs: [{ role: "user", text: "hello", parts: [] }],
      turn,
    });
  }
  const payload = {
    revision: runtime.revision,
    feature: "translation",
    body: makeRequest(translation),
  };
  assert.deepEqual(payload.body.thinking, { type: "disabled" });
  assert.equal(payload.body.reasoning_effort, undefined);
  await call("/ai/stream", payload, {}, 401);
  await call("/ai/stream", payload, { ...h, origin: "" }, 403);
  await call("/ai/stream", { ...payload, revision: ai.revision }, native, 409);
  for (const patch of [
    { model: "other" },
    { stream: false },
    { thinking: { type: "enabled" } },
    { path: "/files" },
    { messages: [{ file_id: "saved" }] },
    { tools: [{ type: "mcp" }] },
  ])
    await call(
      "/ai/stream",
      { ...payload, body: { ...payload.body, ...patch } },
      native,
      400,
    );
  assert.equal(provider.mock.calls.length, 2);
  const streamHeaders = {
    "Content-Type": "text/event-stream",
    "Set-Cookie": "private-cookie",
  };
  const frame =
    'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  provider.mock.mockImplementationOnce(
    () => new Response(frame, { headers: streamHeaders }),
  );
  const success = await call("/ai/stream", payload, native);
  assert.equal(success.body, frame);
  assert.equal(success.headers["cache-control"], "no-store");
  assert.equal(success.headers["set-cookie"], undefined);
  const [upstream, options] = provider.mock.calls[2].arguments;
  assert.equal(upstream, "https://api.deepseek.com/v1/chat/completions");
  assert.equal(options.headers.Authorization, "Bearer chat-credential");
  assert.equal(options.redirect, "error");
  assert.deepEqual(JSON.parse(options.body), payload.body);
  const chat = serverProvider(runtime, "chat");
  const tools = [
    {
      name: "search_nook",
      description: "Test",
      schema: { type: "object", properties: {} },
    },
  ];
  const delta = {
    reasoning_content: "lookup",
    tool_calls: [
      {
        index: 0,
        id: "call-1",
        type: "function",
        function: { name: "search_nook", arguments: "{}" },
      },
    ],
  };
  const toolFrame =
    "data: " +
    JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) +
    "\n\ndata: [DONE]\n\n";
  provider.mock.mockImplementationOnce(
    () => new Response(toolFrame, { headers: streamHeaders }),
  );
  const streamed = await call(
    "/ai/stream",
    { ...payload, feature: "chat", body: makeRequest(chat, tools) },
    native,
  );
  const parser = wire.parser([], Date.now);
  const events = sse((value) => parser.feed(value));
  events.push(streamed.body);
  events.end();
  const round = parser.finish();
  assert.equal(round.calls[0].name, "search_nook");
  const turn = [
    ...round.items,
    ...wire.results([{ id: round.calls[0].id, output: "found" }]),
  ];
  provider.mock.mockImplementationOnce(
    () => new Response(frame, { headers: streamHeaders }),
  );
  await call(
    "/ai/stream",
    { ...payload, feature: "chat", body: makeRequest(chat, tools, turn) },
    native,
  );
  const sent = JSON.parse(provider.mock.calls.at(-1).arguments[1].body);
  assert.equal(sent.messages.at(-2).reasoning_content, "lookup");
  assert.deepEqual(sent.messages.at(-1), {
    role: "tool",
    tool_call_id: "call-1",
    content: "found",
  });
  for (const upstream of [
    () =>
      new Response("chat-credential", {
        status: 307,
        headers: { Location: "https://other.invalid" },
      }),
    () =>
      new Response('data: {"error":{"message":"private information"}}\n\n', {
        headers: streamHeaders,
      }),
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const part of [
              'data: {"choices":[{"delta":{"content":"chat-',
              'credential"}}]}\n\n',
            ])
              c.enqueue(Buffer.from(part));
            c.close();
          },
        }),
        { headers: streamHeaders },
      ),
    () => {
      throw Error("chat-credential");
    },
  ]) {
    provider.mock.mockImplementationOnce(upstream);
    const result = await call("/ai/stream", payload, h, 502);
    assert.doesNotMatch(
      JSON.stringify([result, failures.mock.calls.map((x) => x.arguments)]),
      /chat-credential|private information|other.invalid/,
    );
  }
  assert.ok(
    !s
      .get("SELECT v FROM ai_state WHERE k='config'")
      .v.includes("chat-credential"),
  );
  failures.mock.restore();
  provider.mock.restore();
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

test("private Web cache negotiates encodings, revalidates live files and never serves API or guest content from cache", async (t) => {
  const { mkdirSync, writeFileSync, renameSync } = await import("node:fs");
  const { brotliDecompressSync, gunzipSync } = await import("node:zlib");
  const dir = mkdtempSync(join(tmpdir(), "nook-cache-"));
  const web = join(dir, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  const path = "/assets/index-CBl-sA-5.js";
  const content = Buffer.from("console.log('sample');\n".repeat(500));
  const worker = "/assets/pdf.worker.min-B5Yc7dP4.mjs";
  for (const file of [path, worker, "/index.html", "/sw.js", "/icon.png"])
    writeFileSync(join(web, file), content);
  const s = store(dir, dir, true);
  const host = "nook.example.test";
  const server = http(s, { origin: "https://" + host, login: "owner", web });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function get(path, headers = {}, method = "GET") {
    return new Promise((resolve, reject) => {
      request(
        {
          hostname: "127.0.0.1",
          port: server.address().port,
          method,
          path,
          headers: {
            host,
            "tailscale-user-login": "owner",
            "accept-encoding": "gzip, br",
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              h: res.headers,
              data: Buffer.concat(chunks),
            }),
          );
          res.on("error", reject);
        },
      )
        .on("error", reject)
        .end();
    });
  }
  // A single missing module prevents the entire offline shell from installing.
  const module = await get(worker);
  assert.equal(module.status, 200);
  assert.equal(module.h["content-type"], "text/javascript");
  assert.deepEqual(brotliDecompressSync(module.data), content);
  assert.match(module.h["cache-control"], /immutable/);
  const js = await get(path);
  assert.equal(js.status, 200);
  assert.equal(js.h["content-encoding"], "br");
  assert.equal(js.h.vary, "Accept-Encoding");
  assert.match(js.h["cache-control"], /^private, max-age=31536000, immutable$/);
  assert.deepEqual(brotliDecompressSync(js.data), content);
  assert.ok(js.data.length < content.length);
  const head = await get(path, {}, "HEAD");
  assert.equal(head.data.length, 0);
  assert.equal(Number(head.h["content-length"]), js.data.length);
  const gz = await get(path, { "accept-encoding": "br;q=0, gzip;q=0.9" });
  assert.deepEqual(gunzipSync(gz.data), content);
  assert.deepEqual(
    (await get(path, { "accept-encoding": "br;q=0, gzip;q=0" })).data,
    content,
  );
  assert.equal((await get(path, { "accept-encoding": "*;q=0" })).status, 406);
  assert.equal((await get("/icon.png")).h["content-encoding"], undefined);
  const cond = { "if-none-match": js.h.etag };
  assert.equal((await get(path, cond)).status, 304);
  for (const [url, headers, code] of [
    [path, { ...cond, "tailscale-user-login": "guest" }, 403],
    [path, { ...cond, host: "other.test" }, 403],
    ["/api/v1/session", cond, 401],
    ["/missing.js", cond, 404],
  ]) {
    const denied = await get(url, headers);
    assert.equal(denied.status, code);
    assert.equal(denied.h["cache-control"], "no-store");
    assert.equal(denied.h["content-encoding"], undefined);
    assert.equal(denied.h.etag, undefined);
  }
  for (const url of ["/", "/sw.js"]) {
    const old = await get(url);
    assert.equal(old.h["cache-control"], "private, no-cache");
    const match = { "if-none-match": old.h.etag };
    assert.equal((await get(url, match)).status, 304);
    const next = Buffer.alloc(content.length, "x");
    writeFileSync(join(web, "next"), next);
    renameSync(join(web, "next"), join(web, url === "/" ? "index.html" : url));
    const fresh = await get(url, match);
    assert.equal(fresh.status, 200);
    assert.deepEqual(brotliDecompressSync(fresh.data), next);
  }
});
