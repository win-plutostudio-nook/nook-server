import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { adapter, plain, sse } from "nook-ai-core/ai/providers";
import { effortsOf, presets } from "nook-ai-core/ai/presets";
import { serverProvider } from "nook-ai-core/server";

const features = ["chat", "today", "translation", "minutes"];
const defaults = ["work", "life", "daily", "notes", "boards", "calendar"];
const modules = [...defaults, "repayments", "meetings"];
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const model = (v) => typeof v === "string" && /^[!-~]{1,256}$/.test(v);
function check(ok, message = "Invalid AI configuration", status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

export function checkBase(value) {
  check(
    typeof value === "string" &&
      /^https:\/\/[^/]/i.test(value) &&
      !/[\s\\?#\x00-\x1f]/.test(value) &&
      URL.canParse(value),
  );
  const url = new URL(value);
  check(!url.username && !url.password && url.protocol === "https:");
}

function deepseekBase(base) {
  const official = presets.deepseek.base.global;
  return [official, official + "/v1"].includes(base.replace(/\/+$/, ""));
}

// The legacy view is lazy. Reading settings never writes to the database or
// changes the request protocol used by old clients and scheduled jobs.
export function aiSettings(settings) {
  if (settings.ai) return settings.ai;
  const routes = {};
  const providers = ["chat", "today"].map((feature) => {
    const id = "legacy-" + feature;
    const model = settings[feature + "Model"];
    routes[feature] = { provider: id, model, effort: "" };
    return {
      id,
      name: feature === "chat" ? "Chat" : "Today",
      kind: deepseekBase(settings.provider) ? "deepseek" : "custom",
      api: "chat",
      base: settings.provider,
      models: [model],
      model,
      effort: "",
      system: "",
      search: false,
      maxTokens: settings[feature + "MaxTokens"] ?? 0,
      key: settings[feature + "Key"],
    };
  });
  return {
    providers,
    routes,
    modules: defaults.slice(),
    revision: settings.aiRevision ?? "legacy",
  };
}

export function visibleAI(ai) {
  return {
    ...ai,
    providers: ai.providers.map(({ key, ...p }) => ({ ...p, keySet: !!key })),
  };
}

function current(ai, revision) {
  check(ai.revision === revision, "AI configuration changed", 409);
}

export function replaceAI(input, old, cli) {
  check(object(input));
  current(old, input.revision);
  check(Array.isArray(input.providers) && object(input.routes));
  const allowed =
    input.modules === undefined ? defaults.slice() : input.modules;
  check(
    Array.isArray(allowed) &&
      allowed.every((m) => modules.includes(m)) &&
      new Set(allowed).size === allowed.length,
  );
  const ids = new Set();
  const providers = input.providers.map((p) => {
    check(object(p));
    const {
      id,
      name,
      base,
      api,
      region,
      models,
      model: choice,
      effort,
      maxTokens,
      system,
      search,
    } = p;
    const kind = p.kind ?? "custom";
    check(
      typeof id === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
        !Object.hasOwn(Object.prototype, id) &&
        !ids.has(id),
    );
    ids.add(id);
    check(
      typeof name === "string" &&
        name.trim() &&
        name.length <= 256 &&
        ["chat", "responses", "anthropic"].includes(api) &&
        (region === undefined || ["global", "china"].includes(region)) &&
        Array.isArray(models) &&
        models.every(model) &&
        (choice === "" || model(choice)) &&
        Number.isSafeInteger(maxTokens) &&
        maxTokens >= 0 &&
        typeof system === "string" &&
        typeof search === "boolean",
    );
    checkBase(base);
    const previous = old.providers.find((v) => v.id === id);
    const same = previous?.base === base && previous.api === api;
    if (kind === "custom") {
      check(cli || same, "Custom provider is CLI-only", 403);
    } else {
      check(typeof kind === "string" && Object.hasOwn(presets, kind));
      const preset = presets[kind];
      check(
        (base === preset.base[region ?? "global"] ||
          (kind === "deepseek" && deepseekBase(base))) &&
          api === preset.api,
        "Invalid preset endpoint",
        403,
      );
    }
    const key = p.key === undefined ? (same ? previous.key : "") : p.key;
    check(typeof key === "string" && /^[!-~]{0,8192}$/.test(key));
    const provider = {
      id,
      name,
      kind,
      base,
      api,
      ...(region && { region }),
      models,
      model: choice,
      effort,
      maxTokens,
      system,
      search,
      key,
    };
    check(effortsOf(provider).includes(effort));
    return provider;
  });
  const routes = {};
  for (const [feature, route] of Object.entries(input.routes)) {
    check(features.includes(feature) && object(route));
    const { provider, model: choice, effort } = route;
    const p = providers.find((x) => x.id === provider);
    check(
      p &&
        model(choice) &&
        [p.model, ...p.models].includes(choice) &&
        effortsOf(p).includes(effort),
    );
    routes[feature] = { provider, model: choice, effort };
  }
  return { providers, routes, modules: allowed, revision: randomUUID() };
}

export function configured(ai, feature) {
  const route = ai.routes[feature];
  return ai.providers.find((p) => p.id === route?.provider);
}

function target(ai, feature) {
  check(features.includes(feature), "Invalid feature");
  const key = configured(ai, feature)?.key;
  check(key, "AI key is not configured");
  const provider = serverProvider(visibleAI(ai), feature);
  check(provider, "AI route is not configured");
  return { key, provider, wire: adapter(provider.api, provider.kind) };
}

class ProviderError extends Error {}

export function providerFailure(aiReason) {
  throw Object.assign(new ProviderError("AI provider request failed"), {
    status: 502,
    aiReason,
  });
}

export function rejectionReason(status) {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "billing";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "unavailable" : "request";
}

function requestBody({ provider, wire }, system = "", msgs = []) {
  return wire.body({
    provider,
    model: provider.model,
    effort: provider.effort,
    system,
    tools: [],
    msgs,
    turn: [],
  });
}

// Only client transcript, instructions and local function declarations vary.
// Provider controls (including token limits and storage) come from the adapter.
function validateBody(dest, body) {
  const invalid = "Invalid AI request";
  const expected = requestBody(dest);
  const api = dest.provider.api;
  const field = api === "responses" ? "input" : "messages";
  check(
    object(body) &&
      body.model === dest.provider.model &&
      body.stream === true &&
      Array.isArray(body[field]) &&
      body[field].length,
    invalid,
  );
  const allowed = new Set([...Object.keys(expected), "tools"]);
  check(
    Object.keys(body).every((k) => allowed.has(k)),
    invalid,
  );
  for (const [k, v] of Object.entries(expected)) {
    if ([field, "tools"].includes(k)) continue;
    if (k === "system" || k === "instructions")
      check(typeof body[k] === "string", invalid);
    else check(isDeepStrictEqual(body[k], v), invalid);
  }
  if (body.tools !== undefined) {
    check(
      Array.isArray(body.tools) &&
        body.tools.every(
          (t) =>
            object(t) &&
            (expected.tools?.some((tool) => isDeepStrictEqual(tool, t)) ||
              (api === "anthropic"
                ? t.type === undefined && object(t.input_schema)
                : t.type === "function")),
        ),
      invalid,
    );
  }
  // No remote file references or saved account objects. Walk iteratively to
  // avoid overflowing the stack on malformed nested input.
  const pending = [...body[field]];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    check(
      !(
        "file_id" in item ||
        "file_url" in item ||
        item.type === "item_reference"
      ),
      invalid,
    );
    if ("image_url" in item) {
      const url = item.image_url?.url ?? item.image_url;
      check(typeof url === "string" && url.startsWith("data:"), invalid);
    }
    if (["document", "image"].includes(item.type))
      check(item.source?.type === "base64", invalid);
    for (const child of Object.values(item))
      if (child && typeof child === "object") pending.push(child);
  }
}

export function effectiveAI(ai) {
  const routes = { ...ai.routes };
  if (routes.chat) {
    routes.translation ??=
      configured(ai, "chat")?.kind === "deepseek"
        ? { ...routes.chat, effort: "none" }
        : routes.chat;
    routes.minutes ??= routes.chat;
  }
  return { ...ai, routes };
}

// Do not forward upstream headers, error frames, arbitrary plaintext, or
// echoed credentials. Frame first so neither UTF-8 nor secrets cross chunks.
async function* events({ provider, key, wire }, body, signal) {
  const url = provider.base.replace(/\/+$/, "") + wire.path;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(provider.api === "anthropic"
          ? { "x-api-key": key, "anthropic-version": "2026-10-21" }
          : { Authorization: "Bearer " + key }),
      },
      body: JSON.stringify(body),
    });
  } catch {
    providerFailure(signal.aborted ? "timeout" : "network");
  }
  if (
    !response.ok ||
    !response.body ||
    !/^text\/event-stream(?:;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    await response.body?.cancel().catch(() => {});
    providerFailure(
      response.ok ? "invalid_response" : rejectionReason(response.status),
    );
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "",
    seen = false,
    finished = false;
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, end.index);
        buffer = buffer.slice(end.index + end[0].length);
        const lines = frame.split(/\r?\n/);
        if (lines.some((l) => /^event:\s*error/.test(l)))
          providerFailure("request");
        const data = lines
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        if (data === "[DONE]") {
          if (!seen || provider.api !== "chat")
            providerFailure("invalid_response");
          yield "data: [DONE]\n\n";
          return;
        }
        const value = JSON.parse(data);
        if (
          !object(value) ||
          value.error ||
          value.response?.error ||
          ["response.failed", "error"].includes(value.type)
        )
          providerFailure("request");
        if (
          frame.includes(key) ||
          data.includes(key) ||
          JSON.stringify(value).includes(key) ||
          (provider.api === "chat" &&
            !Array.isArray(value.choices) &&
            !value.usage) ||
          (provider.api !== "chat" && typeof value.type !== "string")
        )
          providerFailure("invalid_response");
        if (
          provider.api === "chat"
            ? value.choices?.[0]?.finish_reason
            : provider.api === "anthropic"
              ? value.type === "message_stop"
              : ["response.completed", "response.incomplete"].includes(
                  value.type,
                )
        )
          finished = true;
        seen = true;
        const event = lines.find((l) => /^event: *[\w.-]+$/.test(l));
        yield (
          (event ? event + "\n" : "") +
          lines.filter((l) => l.startsWith("data:")).join("\n") +
          "\n\n"
        );
      }
      if (buffer.length > 16 * 1024 * 1024) providerFailure("invalid_response");
    }
    if ((buffer + decoder.decode()).trim() || !finished)
      providerFailure("invalid_response");
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    providerFailure(signal.aborted ? "timeout" : "invalid_response");
  }
}

export function streamAI(ai, input, signal) {
  current(ai, input.revision);
  check(
    Object.keys(input).every((k) =>
      ["revision", "feature", "body"].includes(k),
    ),
    "Invalid AI request",
  );
  const dest = target(effectiveAI(ai), input.feature);
  validateBody(dest, input.body);
  return events(dest, input.body, signal);
}

export async function completeAI(ai, feature, messages) {
  const dest = target(ai, feature);
  dest.provider.search = false;
  const system =
    messages.find((m) => m.role === "system")?.content ?? dest.provider.system;
  const msgs = messages
    .filter((m) => m.role !== "system")
    .map(({ role, content }) => ({
      role,
      text: content,
      parts: [{ type: "text", text: content }],
    }));
  const body = requestBody(dest, system, msgs);
  const parts = [];
  const parser = dest.wire.parser(parts, Date.now);
  let invalid = false,
    size = 0;
  const stream = sse((data) => {
    try {
      parser.feed(data);
      const finish = data.choices?.[0]?.finish_reason;
      if (finish && finish !== "stop") invalid = true;
      if (
        data.type === "response.completed" &&
        data.response?.status &&
        data.response.status !== "completed"
      )
        invalid = true;
    } catch {
      invalid = true;
    }
  });
  for await (const chunk of events(dest, body, AbortSignal.timeout(60000))) {
    size += Buffer.byteLength(chunk);
    if (size > 16 * 1024 * 1024) providerFailure("invalid_response");
    stream.push(chunk);
  }
  stream.end();
  const round = parser.finish();
  if (round.stop === "limit") providerFailure("output_limit");
  if (round.stop === "refusal") providerFailure("filtered");
  if (invalid || round.error || round.stop !== "done")
    providerFailure("invalid_response");
  const text = plain({ parts });
  if (!text.trim()) providerFailure("empty");
  if (text.includes(dest.key)) providerFailure("invalid_response");
  return text;
}
