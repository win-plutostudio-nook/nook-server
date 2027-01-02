import { once } from "node:events";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, extname } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { auth } from "./auth.mjs";
import { check } from "./store.mjs";

const mime = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".css": "text/css",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};
const brotli = promisify(brotliCompress);
const compress = {
  br: (data) =>
    brotli(data, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    }),
  gzip: promisify(gzip),
};

function encoding(header, compressible) {
  const weights = new Map();
  for (const item of (header ?? "").toLowerCase().split(",")) {
    const [name, q = "1"] = item.trim().split(/\s*;\s*q\s*=\s*/);
    weights.set(name, Number(q) <= 1 ? Number(q) : 0);
  }
  let best = "identity";
  let weight = weights.get(best) ?? (weights.get("*") === 0 ? 0 : 0.001);
  if (compressible) {
    for (const name of ["gzip", "br"]) {
      const q = weights.get(name) ?? weights.get("*") ?? 0;
      if (q > 0 && q >= weight) {
        best = name;
        weight = q;
      }
    }
  }
  check(weight > 0, 406);
  return best;
}

// Only called after the host and owner checks. Keep static variants separate
// from the API and invalidate on a live replacement of the mounted Web build.
function staticFiles(web) {
  const variants = new Map();
  const budget = 8 * 1024 ** 2;
  let bytes = 0;
  return async (file, { headers, method }, res) => {
    const ext = extname(file);
    check(mime[ext], 404);
    const path = join(web, file);
    const info = await stat(path, { bigint: true }).catch(() => null);
    check(info?.isFile(), 404);
    const tag = `W/"${info.ino}-${info.ctimeNs}-${info.size}"`;
    const text = [
      ".html",
      ".js",
      ".mjs",
      ".css",
      ".json",
      ".webmanifest",
      ".svg",
    ].includes(ext);
    const format = encoding(
      headers["accept-encoding"],
      text && info.size <= budget,
    );
    const immutable =
      /^\/assets\/[\w.-]+-[\w-]{8,}\.\w+$/.test(file) ||
      /^\/fonts\/[\w-]+\.[0-9a-f]{8}\.woff2$/.test(file);
    const cacheHeaders = {
      "Cache-Control": immutable
        ? "private, max-age=31536000, immutable"
        : "private, no-cache",
      ETag: tag,
      ...(text && { Vary: "Accept-Encoding" }),
    };
    const matches = headers["if-none-match"]
      ?.split(",")
      .some(
        (v) =>
          v.trim() === "*" || v.trim().replace(/^W\//, "") === tag.slice(2),
      );
    if (matches) {
      res.writeHead(304, cacheHeaders);
      return res.end();
    }
    let data;
    if (format === "identity") {
      data = await readFile(path).catch(() => null);
      check(data, 404);
    } else {
      const key = format + tag;
      if (!variants.has(key)) {
        const size = Number(info.size);
        while (
          variants.size &&
          (bytes + size > budget || variants.size >= 128)
        ) {
          const oldest = variants.keys().next().value;
          bytes -= variants.get(oldest).size;
          variants.delete(oldest);
        }
        const result = readFile(path).then(compress[format]);
        variants.set(key, { size, result });
        bytes += size;
      }
      const entry = variants.get(key);
      try {
        data = await entry.result;
      } catch (error) {
        if (variants.get(key) === entry) {
          variants.delete(key);
          bytes -= entry.size;
        }
        throw error;
      }
      res.setHeader("Content-Encoding", format);
    }
    res.writeHead(200, {
      ...cacheHeaders,
      "Content-Type": mime[ext],
      "Content-Length": data.length,
    });
    res.end(method === "HEAD" ? undefined : data);
  };
}
async function bodyOf(req, max) {
  check(
    req.headers["content-type"]?.split(";")[0].toLowerCase() ===
      "application/json" && req.headers["x-nook"] === "1",
    415,
  );
  check(!(Number(req.headers["content-length"]) > max), 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= max, 413);
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    check(false);
  }
  check(body && typeof body === "object" && !Array.isArray(body));
  return body;
}
export function http(s, { origin, login, web, proxy }) {
  const url = new URL(origin);
  check(
    url.protocol === "https:" && url.origin === origin && url.hostname,
    400,
    "HTTPS origin required",
  );
  check(
    login || (proxy === "https" && !url.hostname.endsWith(".ts.net")),
    400,
    "set NOOK_LOGIN or configure a trusted HTTPS proxy",
  );
  const route = auth(s, origin);
  const serveFile = staticFiles(web);
  const limits = new Map();
  function limit(key, max) {
    const now = Date.now();
    const value = limits.get(key);
    if (!value || value.until <= now)
      limits.set(key, { n: 1, until: now + 60000 });
    else check(++value.n <= max, 429, "slow down");
  }
  return createServer(
    { requestTimeout: 60000, headersTimeout: 10000 },
    async (req, res) => {
      const { method, headers } = req;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self'",
      );
      res.setHeader("Content-Type", "application/json;charset=utf-8");
      try {
        check(headers.host === url.host, 403);
        if (login)
          check(
            headers["tailscale-user-login"] === login,
            403,
            "access denied",
          );
        check(method === "GET" || method === "HEAD" || method === "POST", 405);
        check(req.url.startsWith("/") && !req.url.startsWith("//"));
        const u = new URL(req.url, origin);
        check(u.origin === origin);
        if (!u.pathname.startsWith("/api/")) {
          check(
            web &&
              method !== "POST" &&
              /^\/[a-zA-Z0-9_./-]*$/.test(u.pathname) &&
              !u.pathname.includes(".."),
            404,
          );
          const file = extname(u.pathname) ? u.pathname : "/index.html";
          await serveFile(file, req, res);
          return;
        }
        check(u.pathname.startsWith("/api/v1/") && method !== "HEAD", 404);
        check(!headers.origin || headers.origin === origin, 403);
        check(
          !headers["sec-fetch-site"] ||
            headers["sec-fetch-site"] === "same-origin",
          403,
        );
        if (
          method === "POST" &&
          headers.cookie &&
          !/^Bearer [a-zA-Z0-9_-]{43}$/.test(headers.authorization ?? "")
        )
          check(headers.origin === origin, 403);
        const path = u.pathname.slice("/api/v1".length);
        if (path === "/pair/start" || path === "/admin/approve")
          limit(path, 10);
        if (path === "/pair/claim") limit(path, 240);
        if (path.startsWith("/passkey/")) limit("passkey", 40);
        if (
          method === "POST" &&
          ["/chat", "/today", "/admin/backup"].includes(path)
        )
          limit(path, 10);
        const streaming = path === "/ai/stream";
        if (streaming) limit(path, 60);
        const body =
          method === "POST"
            ? await bodyOf(
                req,
                path === "/sync" || streaming ? 32 * 1024 ** 2 : 512 * 1024,
              )
            : {};
        const disconnect = streaming ? new AbortController() : undefined;
        if (streaming) res.once("close", () => disconnect.abort());
        const signal = streaming
          ? AbortSignal.any([disconnect.signal, AbortSignal.timeout(180000)])
          : undefined;
        const value = await route({
          signal,
          method,
          path,
          headers,
          res,
          body,
          query: u.searchParams,
        });
        if (streaming) {
          for await (const frame of value) {
            if (!res.headersSent)
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Accel-Buffering": "no",
              });
            if (!res.write(frame)) await once(res, "drain", { signal });
          }
          return res.end();
        }
        res.end(JSON.stringify(value));
      } catch (e) {
        // A partial provider response must fail as a stream, never as a
        // successful completion or an appended JSON error.
        if (res.headersSent || res.destroyed) return res.destroy();
        const status =
          Number.isInteger(e.status) && e.status >= 400 && e.status < 600
            ? e.status
            : 500;
        res.statusCode = status;
        const provider = status === 502 && e.aiReason;
        if (provider) console.error("AI provider request failed", provider);
        res.end(
          JSON.stringify({
            error: status === 500 ? "internal error" : e.message,
            ...(provider ? { aiReason: provider } : {}),
            ...(status === 409 && e.records ? { records: e.records } : {}),
          }),
        );
      }
    },
  );
}
