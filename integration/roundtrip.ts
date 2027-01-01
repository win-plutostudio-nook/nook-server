import { store as create } from "../store.mjs";
import { auth } from "../auth.mjs";
import { Engine } from "../../web/src/engine.ts";
import { memoryDisk } from "../../web/src/disk.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { initial, uid, note, type Data } from "../../desktop/src/model";

test("desktop to encrypted storage and Web, then back to desktop", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "nook-roundtrip-"));
  const store = create(root, root, true);
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const dispatch = auth(store, "https://nook.example");
  let token = "";
  const route = async (url: string, body?: object, authToken = token) => {
    const u = new URL(url, "https://nook.example");
    return JSON.parse(
      JSON.stringify(
        await dispatch({
          path: u.pathname,
          query: u.searchParams,
          method: body ? "POST" : "GET",
          body: body ?? {},
          headers: { authorization: "Bearer " + authToken },
        }),
      ),
    );
  };
  // Simulate the Tauri window while exercising the storage queue and backup.
  const db = new Map<string, string>(),
    settings = new Map<string, string>();
  const origin = "https://nook.example";
  let backups = 0;
  Object.assign(globalThis, {
    document: { documentElement: { dataset: {} } },
    isTauri: true,
    localStorage: {
      setItem: (k: string, v: string) => settings.set(k, v),
      removeItem: (k: string) => settings.delete(k),
      getItem: (k: string) => settings.get(k),
    },
    FileReader: class {
      result = "";
      onload!: () => void;
      async readAsDataURL(blob: Blob) {
        this.result =
          "data:," + Buffer.from(await blob.arrayBuffer()).toString("base64");
        this.onload();
      }
    },
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: any) => {
          if (cmd === "load") return db.get(args.id);
          if (cmd === "index") return [...db.keys()];
          if (cmd === "store") {
            for (const c of args.changes)
              if (c.content === null) db.delete(c.id);
              else db.set(c.id, c.content);
            return;
          }
          if (cmd === "save_file") {
            const backup = JSON.parse(
              Buffer.from(args.base64, "base64").toString(),
            );
            assert.ok(backup.data.settings);
            backups++;
            return true;
          }
          if (cmd === "plugin:event|emit") return;
          assert.equal(cmd, "cloud_request");

          const { path, body } = args;

          const reply = (data: any, status = 200) => ({ data, status, origin });

          if (path === "/pair/start") {
            const r = await route(path, body);
            store.approve(r.code, "admin");
            return reply(r);
          }
          if (path === "/pair/claim") {
            const r = await route(path, { ...body, native: true });
            token = r.token;
            return reply(r);
          }
          return reply(await route(path, body));
        },
      },
    },
  });
  const cloud = await import("../../desktop/src/cloud");
  const storage = await import("../../desktop/src/storage");
  await assert.rejects(cloud.connect("http://localhost", "A"));
  await assert.rejects(cloud.connect("https://u:p@nook.example", "A"));
  const pair = await cloud.connect(origin, "A");
  await assert.rejects(cloud.claim("other.example", pair));
  assert.ok(await cloud.claim("nook.example", pair));
  assert.ok(cloud.connected());
  assert.ok(!JSON.stringify([...settings]).includes(pair.secret));
  const local = note("offline"),
    remote = note("remote");
  const chat = {
    id: uid(),
    title: "private",
    updated: 5,
    created: 4,
    msgs: [],
  };
  db.set(
    "ai:chats",
    JSON.stringify([{ id: chat.id, title: chat.title, updated: 5 }]),
  );
  db.set("chat:" + chat.id, JSON.stringify(chat));
  const meeting = {
    id: uid(),
    title: "Synthetic call",
    duration: 7200000,
    mode: "online" as const,
    created: 1,
    updated: 2,
    summary: "Decision",
    lines: Array.from({ length: 1800 }, (_, i) => ({
      id: uid(),
      at: i * 4000,
      speaker: "s1",
      text: "Release " + i,
      translation: "发布 " + i,
      target: "zh",
    })),
    speakers: { s1: "Speaker 1" },
    notes: [{ id: uid(), at: 5000, text: "Check" }],
    actions: [],
  };
  let data: Data = { ...initial(), notes: [local], meetings: [meeting] };
  const apply = (next: Data) => {
    data = next;
    return storage.persist(next);
  };
  await apply(data);
  const preview = await cloud.sync(data, apply);
  assert.equal(preview.preview?.local, 2);
  await cloud.sync(data, apply, { confirm: true });
  assert.equal(backups, 1);
  const req = await route("/pair/start", { name: "Phone" });
  store.approve(req.code, "write");
  const phone = await route("/pair/claim", { ...req, native: true });
  const web = new Engine(phone, memoryDisk(), (path, body) =>
    route(path, body, phone.token),
  );
  await web.start();
  await web.sync();
  assert.equal(web.get("notes", local.id)?.body, local.body);
  assert.deepEqual(web.get("meetings", meeting.id), meeting);
  const legacy = await route("/sync?since=0");
  assert.equal(
    legacy.records.some((r: { kind: string }) => r.kind === "meetings"),
    false,
  );
  const fid = uid(),
    loanId = uid();
  await web.addFile(fid, "YQ==");
  web.put("notes", {
    ...remote,
    files: [{ id: fid, type: "text/plain", name: "one.txt", size: 1 }],
  });
  web.put("loans", {
    id: loanId,
    title: "example",
    currency: "CAD",
    platform: "example",
    body: "",
    created: 1,
    installments: [{ id: uid(), day: "2027-01-03", amount: 3100, paid: 200 }],
  });
  web.put("daily", {
    id: uid(),
    day: "2027-01-02",
    title: "from phone",
    created: 1,
  });
  await web.sync();
  assert.equal(web.waiting, 0, JSON.stringify(web.status));
  await cloud.sync(data, apply, { chats: true });
  assert.equal(data.loans[0].installments[0].paid, 200);
  assert.equal(data.daily[0].title, "from phone");
  assert.equal(
    await storage.getFile(data.notes.find((n) => n.id === remote.id)!.files[0]),
    "YQ==",
  );
  await web.sync();
  assert.equal(web.list("chats").length, 0);
  web.syncChats(true);
  await web.sync();
  assert.equal(
    JSON.parse(web.get("chats", chat.id)!.content as string).title,
    "private",
  );
  const { message, newChat, saveChat } = await import("../../web/src/chat.ts");
  const reply = newChat("hello");
  reply.msgs = [message("user", "hello"), message("assistant", "world")];
  saveChat(web, reply);
  await web.sync();
  await cloud.sync(data, apply, { chats: true });
  assert.equal(
    JSON.parse(db.get("chat:" + reply.id)!).msgs[1].parts[0].text,
    "world",
  );
  await web.stop();
  console.log("Desktop → encrypted store → Web → Desktop roundtrip OK");
});
