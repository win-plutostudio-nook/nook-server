import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { business } from "./business.mjs";
import { calendarRows } from "./agenda.mjs";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT); INSERT INTO meta VALUES('workspace','test')",
  );
  const events = [];
  // Opaque test tokens let us verify that SQLite receives only sealed payloads.
  const vault = new Map();
  const deps = {
    db,
    seal(value) {
      if (value.id === "broken") throw new Error("Simulated storage failure");
      const key = "token-" + vault.size;
      vault.set(key, structuredClone(value));
      return key;
    },
    open: (key) => structuredClone(vault.get(key)),
    audit: (...event) => events.push(event),
  };
  const app = business(deps);
  const request = (path, body, role = "write", since = "0") =>
    app.handle({
      path,
      method: body === undefined ? "GET" : "POST",
      body,
      user: { role, id: "device" },
      query: new URLSearchParams({ since }),
    });
  const push = (...changes) => request("/sync", { workspace: "test", changes });
  const pull = (since) => request("/sync", undefined, "read", since);
  const calls = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init, data: JSON.parse(init.body) });
    return Response.json({
      choices: [{ message: { content: "Mock response" } }],
    });
  });
  return {
    ...app,
    db,
    request,
    push,
    pull,
    events,
    calls,
    fetch,
    restart: () => business(deps),
  };
}

const change = (id, kind = "notes", fields = {}, base = 0) => ({
  id,
  kind,
  base,
  value: fields === null ? null : { id, ...fields },
});

test("incremental sync keeps tombstones, reports current conflicts and rolls back batches", async (t) => {
  const { db, push, pull, events } = fixture(t);
  assert.deepEqual(await pull(), { workspace: "test", cursor: 0, records: [] });
  const first = await push(
    change("same", "notes", { body: "private" }),
    change("same", "tasks"),
  );
  assert.deepEqual(
    first.records.map((r) => r.rev),
    [1, 2],
  );
  assert.doesNotMatch(
    JSON.stringify(db.prepare("SELECT * FROM sync_records").all()),
    /private|same/,
  );
  const tomb = await push(change("same", "notes", null, 1));
  assert.deepEqual(tomb.records, [
    { kind: "notes", id: "same", rev: 3, value: null },
  ]);
  assert.deepEqual((await pull(2)).records, tomb.records);
  await assert.rejects(
    push(change("other"), change("same"), change("same", "tasks")),
    {
      status: 409,
      message: "conflict",
      records: [...tomb.records, first.records[1]],
    },
  );
  await assert.rejects(push(change("missing", "notes", {}, 99)), {
    status: 409,
    records: [],
  });
  await assert.rejects(push(change("new"), change("broken")), /Simulated/);
  assert.deepEqual(await pull(3), {
    workspace: "test",
    cursor: 3,
    records: [],
  });
  assert.equal(events.length, 2);
  assert.equal((await push(change("same", "notes", {}, 3))).cursor, 4);
});

test("rejects cross-workspace writes, duplicate keys, settings and malformed values", async (t) => {
  const { request, pull, push } = fixture(t);
  await assert.rejects(request("/sync", { changes: [], workspace: "other" }), {
    status: 409,
  });
  for (const bad of [
    change("x", "settings"),
    change("x", "files", { content: "a=ab" }),
    change("../x"),
    change("x", "notes", { id: "y" }),
    change("x", "tasks", {}, -1),
    change("x", "chats"),
    change("same"),
  ])
    await assert.rejects(push(change("same"), bad), { status: 400 });
  await assert.rejects(pull("-1"), { status: 400 });
  assert.equal((await pull()).cursor, 0);
  assert.equal(
    (
      await push(
        change("x", "files", { content: "YQ==" }),
        change("x", "chats", { content: "[]" }),
      )
    ).cursor,
    2,
  );
});

test("roles protect reads, all writes, AI spending and provider settings", async (t) => {
  const { request, handle, calls } = fixture(t);
  assert.equal(await handle({ path: "/elsewhere" }), undefined);
  await assert.rejects(handle({ path: "/sync" }), { status: 401 });
  await assert.rejects(request("/today", undefined, "invalid"), {
    status: 403,
  });
  for (const path of ["/today", "/chat", "/sync", "/admin/config"]) {
    await assert.rejects(request(path, {}, "read"), { status: 403 });
  }
  await assert.rejects(request("/admin/config"), { status: 403 });
  await assert.rejects(request("/admin/config", { chatKey: "test" }), {
    status: 403,
  });
  await assert.rejects(
    request("/admin/config", { provider: "https://example.invalid" }, "admin"),
    { status: 403 },
  );
  assert.equal(calls.length, 0);
});

test("partial config, secret isolation and provider changes", async (t) => {
  const { db, request, config, configure, events } = fixture(t);
  for (const patch of [
    { time: "24:00" },
    { timezone: "No/Such" },
    { modules: ["files"] },
    { language: "bad" },
    { todayEnabled: 1 },
    { chatKey: "bad\nkey" },
    { provider: "https://user:pass@example.invalid" },
    { provider: "http://example.invalid" },
    { todayKeySet: true },
  ])
    assert.throws(() => configure(patch, true), { status: 400 });
  await request(
    "/admin/config",
    { todayKey: "private-key", chatKey: "private-chat" },
    "admin",
  );
  const visible = configure({ time: "20:02" });
  assert.equal(visible.todayKeySet, true);
  assert.equal(visible.chatKeySet, true);
  assert.deepEqual(await request("/admin/config", undefined, "admin"), visible);
  assert.doesNotMatch(
    JSON.stringify([
      visible,
      events,
      db.prepare("SELECT * FROM ai_state").all(),
    ]),
    /private/,
  );
  configure({ provider: "https://example.invalid/api/" }, true);
  assert.equal(config().todayKeySet, false);
  assert.equal(config().chatKeySet, false);
});

test("chat forwards only permitted messages with its own key and hides upstream failures", async (t) => {
  const { request, configure, calls, fetch } = fixture(t);
  configure(
    {
      provider: "https://example.invalid/v1/",
      chatModel: "custom",
      chatKey: "chat-only",
      todayKey: "today-only",
    },
    true,
  );
  const chat = (role) =>
    request("/chat", {
      messages: [{ role, content: "hi", tools: ["ignored"] }],
    });
  await assert.rejects(chat("system"), { status: 400 });
  assert.deepEqual(await chat("user"), { text: "Mock response" });
  const [call] = calls;
  assert.equal(call.url, "https://example.invalid/v1/chat/completions");
  assert.equal(call.redirect, "error");
  assert.equal(call.headers.Authorization, "Bearer chat-only");
  assert.equal(call.data.model, "custom");
  assert.deepEqual(call.data.messages, [{ role: "user", content: "hi" }]);
  fetch.mock.mockImplementation(
    async () => new Response("private diagnostic", { status: 500 }),
  );
  await assert.rejects(chat("user"), {
    status: 502,
    message: "AI provider request failed",
  });
});

test("Toronto wall time, opt-in modules, durable daily claim, manual refresh and failed retry protection", async (t) => {
  const { request, configure, calls, fetch, push, tick, restart, db } =
    fixture(t);
  const now = t.mock.method(Date, "now", () => Date.parse("2026-07-01T10:59Z"));
  await push(
    change("a", "tasks", { title: "include", files: ["private"] }),
    change("b", "tasks", { deleted: 123, title: "private" }),
    change("c", "notes", { body: "private" }),
  );
  assert.deepEqual(await request("/today"), { text: "", at: 0 });
  configure({
    modules: ["tasks"],
    todayKey: "today-only",
    language: "zh",
    todayEnabled: true,
  });
  await tick();
  assert.equal(calls.length, 0);
  now.mock.mockImplementation(() => Date.parse("2026-07-01T11:00Z"));
  await Promise.all([tick(), tick()]);
  await restart().tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /include/);
  assert.match(calls[0].body, /Chinese/);
  assert.doesNotMatch(calls[0].body, /private/);
  assert.equal(calls[0].headers.Authorization, "Bearer today-only");
  const saved = await request("/today", {});
  assert.equal(calls.length, 2);
  assert.doesNotMatch(
    JSON.stringify(db.prepare("SELECT * FROM ai_state").all()),
    /Mock response/,
  );
  now.mock.mockImplementation(() => Date.parse("2026-07-02T11:05Z"));
  fetch.mock.mockImplementation(async () => {
    throw new Error("private");
  });
  await assert.rejects(tick(), { status: 502 });
  await restart().tick();
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(await request("/today", undefined, "read"), saved);
});

test("manual runs are single-flight and the repeated DST hour does not re-trigger Today", async (t) => {
  const { request, configure, tick, calls, restart } = fixture(t);
  const now = t.mock.method(Date, "now", () => Date.parse("2026-11-01T05:30Z"));
  configure({ time: "01:30", todayKey: "today-only" });
  await tick();
  assert.equal(calls.length, 0);
  configure({ todayEnabled: true });
  const manual = request("/today", {});
  await assert.rejects(request("/today", {}), { status: 409 });
  await manual;
  now.mock.mockImplementation(() => Date.parse("2026-11-01T06:30Z"));
  await restart().tick();
  assert.equal(calls.length, 1);
});

test("chat downloads require opt-in and still advance the shared cursor", async (t) => {
  const { push, pull, handle } = fixture(t);
  await push(change("x", "chats", { content: "{}" }));
  assert.deepEqual(await pull(), { workspace: "test", cursor: 1, records: [] });
  const page = await handle({
    path: "/sync",
    method: "GET",
    query: new URLSearchParams("since=0&chats=1"),
    user: { role: "read" },
  });
  assert.equal(page.records.length, 1);
});

test("Shanghai manual failure before 02:15 leaves the scheduled run available across restart", async (t) => {
  const { configure, request, events, fetch, tick, restart } = fixture(t);
  const clock = t.mock.method(Date, "now", () =>
    Date.parse("2026-12-31T18:06:22Z"),
  );
  configure({
    todayKey: "private-key",
    todayModel: "deepseek-flash",
    timezone: "Asia/Shanghai",
    time: "02:15",
    todayEnabled: true,
  });
  fetch.mock.mockImplementationOnce(async () =>
    Response.json({
      choices: [
        {
          finish_reason: "length",
          message: { content: "", reasoning_content: "private reasoning" },
        },
      ],
      usage: {
        completion_tokens: 2048,
        completion_tokens_details: { reasoning_tokens: 2048 },
      },
    }),
  );
  await assert.rejects(request("/today", {}), {
    status: 502,
    aiReason: "output_limit",
  });
  assert.deepEqual(await request("/today"), { at: 0, text: "" });
  clock.mock.mockImplementation(() => Date.parse("2026-12-31T18:14:59Z"));
  await tick();
  assert.equal(fetch.mock.callCount(), 1);
  clock.mock.mockImplementation(() => Date.parse("2026-12-31T18:15:49Z"));
  const fresh = restart();
  await Promise.all([fresh.tick(), fresh.tick()]);
  assert.equal((await request("/today")).text, "Mock response");
  await restart().tick();
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(
    events.map(([event]) => event),
    ["today.manual", "today.failed", "today.scheduled"],
  );
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("Today and chat use API defaults, independent positive caps and explicit resets", async (t) => {
  const { configure, request, calls, restart } = fixture(t);
  const base = configure({
    todayKey: "brief-key",
    chatKey: "chat-key",
    todayEnabled: true,
  });
  assert.equal(base.todayMaxTokens, null);
  assert.equal(base.chatMaxTokens, null);
  const both = async () => {
    await request("/today", {});
    await request("/chat", { messages: [{ role: "user", content: "hi" }] });
    return calls.slice(-2).map((c) => c.data);
  };
  for (const call of await both()) {
    for (const k of [
      "max_tokens",
      "max_completion_tokens",
      "thinking",
      "reasoning_effort",
    ])
      assert.ok(!(k in call));
  }
  for (const bad of [
    -1,
    0,
    1.1,
    "100",
    "",
    true,
    Number.MAX_SAFE_INTEGER + 1,
    {},
    [],
  ]) {
    for (const key of ["chatMaxTokens", "todayMaxTokens"]) {
      assert.throws(() => configure({ [key]: bad }), { status: 400 });
    }
  }
  await request(
    "/admin/config",
    { todayMaxTokens: 7123, chatMaxTokens: 13000 },
    "admin",
  );
  assert.equal(restart().config().todayMaxTokens, 7123);
  assert.deepEqual(
    (await both()).map((c) => c.max_tokens),
    [7123, 13000],
  );
  await request("/admin/config", { todayMaxTokens: null }, "admin");
  const [today, chat] = await both();
  assert.ok(!("max_tokens" in today));
  assert.equal(chat.max_tokens, 13000);
  configure({ chatMaxTokens: null });
  const reset = restart().config();
  assert.notEqual(reset.ai.revision, base.ai.revision);
  assert.deepEqual(reset, {
    ...base,
    ai: { ...base.ai, revision: reset.ai.revision },
  });
  assert.ok((await both()).every((c) => !("max_tokens" in c)));
});

test("provider errors use only safe reasons and never replace a good brief with a partial one", async (t) => {
  const { request, configure, fetch, events, tick } = fixture(t);
  configure({ todayKey: "private-key", todayEnabled: true, time: "00:00" });
  const saved = await request("/today", {});
  const response = (body, reason) => async () =>
    Response.json({
      choices: [{ finish_reason: reason, message: { content: body } }],
    });
  for (const [failure, aiReason] of [
    [response("private partial", "length"), "output_limit"],
    [response(null, "content_filter"), "filtered"],
    [response("  ", "stop"), "empty"],
    [response("private-key", "stop"), "invalid_response"],
    [async () => new Response("private data"), "invalid_response"],
    [async () => new Response("x".repeat(1024 * 1024 + 1)), "invalid_response"],
    [
      async () => {
        throw new Error("private hostname");
      },
      "network",
    ],
    [
      async () => {
        throw new DOMException("private url", "TimeoutError");
      },
      "timeout",
    ],
    ...[
      [401, "auth"],
      [403, "auth"],
      [402, "billing"],
      [408, "timeout"],
      [429, "rate_limit"],
      [400, "request"],
      [504, "timeout"],
      [503, "unavailable"],
    ].map(([status, code]) => [
      async () => new Response("private error", { status }),
      code,
    ]),
  ]) {
    fetch.mock.mockImplementationOnce(failure);
    await assert.rejects(request("/today", {}), {
      status: 502,
      aiReason,
      message: "AI provider request failed",
    });
    assert.deepEqual(await request("/today"), saved);
  }
  const count = fetch.mock.callCount();
  await tick();
  assert.equal(fetch.mock.callCount(), count);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("Today distinguishes event times, later plans, outstanding reminders and active daily lists in the configured zone", async (t) => {
  const { request, configure, calls, push } = fixture(t);
  const clock = t.mock.method(Date, "now", () =>
    Date.parse("2027-01-01T02:54Z"),
  );
  configure({
    todayKey: "mock-key",
    todayEnabled: true,
    timezone: "Asia/Shanghai",
  });
  const day = "2027-01-01";
  const entries = [
    { title: "Old event", day: "2026-12-30", body: "15:00 Old plan" },
    {
      title: "Ended",
      time: "08:00",
      endTime: "09:00",
      body: "08:00 Past plan，预计 11:30 左右去取书。明天 13:00 不属于今天。其他笔记。下午三点配送；下午3点半还书；16:30-17:00 取件；2027-01-02 18:00 next day；Call at 2 PM",
    },
    {
      title: "At boundary",
      time: "09:00",
      endTime: "10:54",
      body: "10:54 expired",
    },
    { title: "Ongoing", time: "08:00", endTime: "11:00" },
    { title: "No end", time: "06:00" },
    { title: "All day" },
    {
      title: "Overnight",
      day: "2026-12-31",
      time: "23:00",
      endDay: "2027-01-01",
      endTime: "12:00",
    },
    {
      title: "Monthly",
      day: "2026-09-01",
      time: "14:00",
      repeat: { unit: "month", interval: 1 },
    },
    {
      title: "Series finished",
      day: "2026-12-01",
      repeat: { unit: "day", interval: 1, until: "2026-12-31" },
    },
    { title: "Still due", kind: "reminder", day: "2026-12-12" },
    {
      title: "First reminder",
      kind: "reminder",
      day: "2026-12-01",
      next: "2026-12-27",
      once: {
        title: "Rescheduled",
        day: "2027-01-02",
        body: "",
        time: "09:00",
        minutesBefore: [],
      },
    },
    { title: "Completed", kind: "reminder", completed: 1 },
  ];
  const daily = [
    { title: "Current" },
    { title: "Tomorrow", day: "2027-01-02" },
    { title: "Skip yesterday", day: "2026-12-31" },
    { title: "Skip later", day: "2027-01-03" },
    { title: "Skip done", done: 1 },
    { title: "Skip moved", forwarded: "new" },
    { title: "Skip converted", converted: "work" },
  ];
  await push(
    ...entries.map((row, i) =>
      change(String(i), "schedule", { day, kind: "event", ...row }),
    ),
    ...daily.map((row, i) => change(String(i), "daily", { day, ...row })),
    change("overdue", "tasks", {
      title: "Late task",
      due: Date.now() - 86400000,
      stage: "todo",
    }),
  );
  await request("/today", {});
  const [system, user] = calls[0].data.messages;
  const rows = JSON.parse(user.content);
  const text = JSON.stringify(rows);
  assert.doesNotMatch(
    text,
    /Old event|Old plan|Ended|At boundary|Past plan|expired|不属于今天|其他笔记|Series finished|First reminder|Completed/,
  );
  assert.match(text, /11:30 左右去取书/);
  assert.match(text, /下午三点配送/);
  assert.match(text, /下午3点半还书/);
  assert.match(text, /16:30-17:00 取件/);
  assert.match(text, /Call at 2 PM/);
  assert.doesNotMatch(text, /next day/);
  for (const title of [
    "Ongoing",
    "No end",
    "All day",
    "Overnight",
    "Monthly",
    "Still due",
    "Rescheduled",
  ])
    assert.ok(
      rows.some((row) => row.title === title),
      title,
    );
  assert.equal(rows.find((row) => row.title === "Monthly")?.day, "2027-01-01");
  assert.equal(rows.find((row) => row.title === "Overnight")?.endTime, "12:00");
  assert.equal(
    rows.find((row) => row.title === "Rescheduled")?.day,
    "2027-01-02",
  );
  assert.equal(rows.find((r) => r.title === "Ongoing").kind, "event");
  assert.equal(rows.find((r) => r.title === "Still due").kind, "reminder");
  assert.match(system.content, /never ask/i);
  assert.match(text, /Late task/);
  assert.match(text, /Current/);
  assert.match(text, /Tomorrow/);
  assert.doesNotMatch(text, /Skip/);
  clock.mock.mockImplementation(() => Date.parse("2027-01-01T15:59Z"));
  await request("/today", {});
  const late = calls[1].data.messages[1].content;
  assert.match(late, /No end/);
  assert.doesNotMatch(late, /去取书|配送|还书|取件|Call at|Ongoing|Overnight/);
  clock.mock.mockImplementation(() => Date.parse("2027-01-01T16:00Z"));
  await request("/today", {});
  assert.doesNotMatch(
    calls[2].data.messages[1].content,
    /No end|All day|Current/,
  );
});

test("brief recurrence keeps monthly anchors, inclusive ends and the duration across midnight", () => {
  const event = {
    kind: "event",
    day: "2024-01-31",
    time: "22:00",
    endDay: "2024-02-01",
    endTime: "02:15",
    repeat: { unit: "month", interval: 1, until: "2028-03-31" },
  };
  const slots = (day, time) => [...calendarRows(event, { day, time })];
  assert.deepEqual(
    slots("2028-03-01", "01:00").map((s) => [s.day, s.endDay]),
    [["2028-02-29", "2028-03-01"]],
  );
  assert.deepEqual(
    slots("2028-03-31", "12:00").map((s) => [s.day, s.endDay]),
    [["2028-03-31", "2028-04-01"]],
  );
  assert.deepEqual(slots("2028-04-01", "02:15"), []);
  const now = { day: "2027-03-14", time: "10:54" };
  const weekly = {
    kind: "event",
    day: "2027-03-07",
    time: "11:00",
    repeat: { unit: "week", interval: 1 },
  };
  assert.deepEqual(
    [...calendarRows(weekly, now)].map((s) => s.day),
    ["2027-03-14"],
  );
  assert.deepEqual(
    [...calendarRows({ ...weekly, repeat: { unit: "day", interval: 0 } }, now)],
    [],
  );
  const reminder = {
    kind: "reminder",
    day: "2026-12-31",
    next: "2027-03-15",
    history: [{ title: "old" }],
  };
  const [next] = [...calendarRows(reminder, now)];
  assert.equal(next.day, reminder.next);
  assert.ok(!("history" in next));
});

test("meeting text is opt-in on pull, including tombstones, and excludes audio", async (t) => {
  const { push, pull, handle } = fixture(t);
  const m = {
    created: 1,
    updated: 2,
    title: "Review",
    mode: "online",
    duration: 3000,
    summary: "",
    speakers: { a: "A" },
    notes: [],
    actions: [],
    lines: [{ id: "1", speaker: "a", at: 2, text: "Hello" }],
  };
  const read = () =>
    handle({
      path: "/sync",
      method: "GET",
      query: new URLSearchParams("since=0&meetings=1"),
      user: { id: "web", role: "read" },
    });
  await assert.rejects(
    push(change("m", "meetings", { ...m, audio: "private" })),
  );
  await assert.rejects(
    push(change("m", "meetings", { ...m, eventId: { audio: "private" } })),
  );
  await assert.rejects(
    push(
      change("m", "meetings", {
        ...m,
        lines: [{ ...m.lines[0], audio: "private" }],
      }),
    ),
  );
  await push(change("m", "meetings", m));
  assert.deepEqual((await pull()).records, []);
  assert.deepEqual((await read()).records[0].value, { id: "m", ...m });
  await push(change("m", "meetings", null, 1));
  assert.equal((await read()).records[0].value, null);
  assert.deepEqual((await pull()).records, []);
});

test("AI migration keeps separate keys by provider ID, checks revision and restricts custom destinations", async (t) => {
  const { configure, config, request, restart, db } = fixture(t);
  const legacy = configure(
    {
      provider: "https://example.invalid/v1",
      chatKey: "private-chat",
      todayKey: "private-today",
      chatMaxTokens: 4096,
    },
    true,
  );
  const ai = legacy.ai;
  assert.equal(ai.providers[0].maxTokens, 4096);
  assert.deepEqual(ai.modules, [
    "work",
    "life",
    "daily",
    "notes",
    "boards",
    "calendar",
  ]);
  const runtime = await request("/ai");
  assert.deepEqual(runtime.routes.minutes, runtime.routes.chat);
  assert.deepEqual(runtime.routes.translation, runtime.routes.chat);
  for (const path of ["/ai", "/ai/stream"])
    await assert.rejects(
      request(path, path === "/ai" ? undefined : {}, "read"),
      { status: 403 },
    );
  await assert.rejects(request("/ai", {}), { status: 405 });
  await assert.rejects(request("/ai/stream"), { status: 405 });
  const [chat, today] = ai.providers;
  for (const providers of [
    [{ ...chat, base: "https://other.invalid" }, today],
    [{ ...chat, api: "anthropic" }, today],
    [
      {
        ...chat,
        kind: "deepseek",
        base: "https://api.deepseek.com.attacker.invalid",
      },
      today,
    ],
  ])
    assert.throws(() => configure({ ai: { ...ai, providers } }), {
      status: 403,
    });
  for (const patch of [
    { providers: [chat, chat] },
    { modules: ["meetings", "meetings"] },
    { modules: ["files"] },
    { routes: { chat: { provider: chat.id, model: "other", effort: "" } } },
    { providers: [{ ...chat, key: "bad\nkey" }, today] },
    { providers: [{ ...chat, base: "https://example.invalid?secret" }, today] },
  ])
    assert.throws(() => configure({ ai: { ...ai, ...patch } }, true), {
      status: 400,
    });
  assert.deepEqual(config(), legacy);
  const saved = await request(
    "/admin/config",
    { ai: { ...ai, providers: [today, chat], modules: ["meetings"] } },
    "admin",
  );
  assert.deepEqual(restart().config(), saved);
  assert.ok(saved.todayKeySet && saved.chatKeySet);
  assert.equal(saved.ai.providers[0].keySet, true);
  assert.notEqual(saved.ai.revision, ai.revision);
  assert.doesNotMatch(
    JSON.stringify([
      saved,
      runtime,
      db.prepare("SELECT * FROM ai_state").all(),
    ]),
    /private-/,
  );
  assert.throws(() => configure({ ai }), { status: 409 });
  const changed = configure(
    {
      ai: {
        ...saved.ai,
        providers: [
          { ...today, key: "" },
          { ...chat, base: "https://other.invalid" },
        ],
      },
    },
    true,
  );
  assert.equal(changed.chatKeySet, false);
  assert.equal(changed.todayKeySet, false);
  assert.deepEqual(configure({ time: "12:00" }).ai, changed.ai);
});

const eventResponse = (...events) =>
  new Response(
    events.map((x) => "data: " + JSON.stringify(x) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
test("new Today and old chat clients use configured core adapters and do not save truncated briefs", async (t) => {
  const { request, configure, fetch, config, push } = fixture(t);
  const ai = config().ai;
  const [chat, today] = ai.providers;
  const preset = (p, kind, api, base, key) => ({ ...p, kind, api, base, key });
  configure({
    todayEnabled: true,
    modules: ["notes"],
    ai: {
      ...ai,
      providers: [
        preset(
          chat,
          "openai",
          "responses",
          "https://api.openai.com/v1",
          "private-chat",
        ),
        preset(
          today,
          "anthropic",
          "anthropic",
          "https://api.anthropic.com",
          "private-today",
        ),
      ],
    },
  });
  await push(
    change("n", "notes", { title: "Allowed" }),
    change("t", "tasks", { title: "Excluded" }),
  );
  const todayEvents = [
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "计划" },
    },
  ];
  fetch.mock.mockImplementationOnce(() =>
    eventResponse(...todayEvents, { type: "message_stop" }),
  );
  const brief = await request("/today", {});
  assert.equal(brief.text, "计划");
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(init.headers["x-api-key"], "private-today");
  assert.equal(init.redirect, "error");
  assert.match(init.body, /Allowed/);
  assert.doesNotMatch(init.body, /Excluded/);
  fetch.mock.mockImplementationOnce(() => eventResponse(...todayEvents));
  await assert.rejects(request("/today", {}), {
    status: 502,
    aiReason: "invalid_response",
  });
  assert.deepEqual(await request("/today"), brief);
  fetch.mock.mockImplementationOnce(() =>
    eventResponse(
      { type: "response.output_text.delta", item_id: "i", delta: "reply" },
      { type: "response.completed" },
    ),
  );
  assert.deepEqual(
    await request("/chat", { messages: [{ role: "user", content: "hello" }] }),
    { text: "reply" },
  );
  const [endpoint, call] = fetch.mock.calls[2].arguments;
  assert.equal(endpoint, "https://api.openai.com/v1/responses");
  assert.equal(call.headers.Authorization, "Bearer private-chat");
  assert.equal(JSON.parse(call.body).store, false);
});

test("legacy DeepSeek recognition only matches exact HTTPS bases and respects explicit routing", async (t) => {
  const { configure, request } = fixture(t);
  for (const base of [
    "https://api.deepseek.com",
    "https://api.deepseek.com/v1/",
    "https://api.deepseek.com.evil.invalid",
    "https://api.deepseek.com/v2",
    "https://api.deepseek.com:8443",
  ]) {
    const { ai } = configure({ provider: base, chatKey: "private-chat" }, true);
    const expected = [
      "https://api.deepseek.com",
      "https://api.deepseek.com/v1/",
    ].includes(base);
    assert.equal(ai.providers[0].kind, expected ? "deepseek" : "custom");
    assert.equal(
      (await request("/ai")).routes.translation.effort,
      expected ? "none" : "",
    );
  }
  const { ai } = configure(
    { provider: "https://api.deepseek.com", chatKey: "private-chat" },
    true,
  );
  ai.routes.translation = { ...ai.routes.chat, effort: "high" };
  configure({ ai });
  assert.equal((await request("/ai")).routes.translation.effort, "high");
});

test("stream delivers complete events before EOF and rejects subsequent error frames", async (t) => {
  const { configure, request, fetch } = fixture(t);
  const { ai } = configure({ chatKey: "private-chat" });
  const first = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n';
  let controller;
  fetch.mock.mockImplementationOnce(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            controller = c;
            const chunk = Buffer.from(first);
            c.enqueue(chunk.subarray(0, chunk.length - 9));
            c.enqueue(chunk.subarray(chunk.length - 9));
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
  );
  const stream = await request("/ai/stream", {
    revision: ai.revision,
    feature: "chat",
    body: {
      model: ai.routes.chat.model,
      messages: [{ role: "user", content: "hello" }],
      stream: true,
      stream_options: { include_usage: true },
    },
  });
  assert.equal((await stream.next()).value, first);
  controller.enqueue(
    Buffer.from('event: error\ndata: {"error":{"message":"private-chat"}}\n\n'),
  );
  controller.close();
  await assert.rejects(stream.next(), {
    status: 502,
    message: "AI provider request failed",
    aiReason: "request",
  });
});
