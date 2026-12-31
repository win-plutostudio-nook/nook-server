import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { auth } from "./auth.mjs";
import { check } from "./store.mjs";

const mime = {
  ".js": "text/javascript",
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
          const type = mime[extname(file)];
          check(type, 404);
          const data = await readFile(join(web, file)).catch(() => null);
          check(data, 404);
          res.setHeader("Content-Type", type);
          res.end(data);
          return;
        }
        check(u.pathname.startsWith("/api/v1/") && method !== "HEAD", 404);
        check(!headers.origin || headers.origin === origin, 403);
        check(
          !headers["sec-fetch-site"] ||
            headers["sec-fetch-site"] === "same-origin",
          403,
        );
        if (method === "POST" && !headers.authorization && headers.cookie)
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
        const body =
          method === "POST"
            ? await bodyOf(req, path === "/sync" ? 32 * 1024 ** 2 : 512 * 1024)
            : {};
        const value = await route({
          method,
          path,
          headers,
          res,
          body,
          query: u.searchParams,
        });
        res.end(JSON.stringify(value));
      } catch (e) {
        const status =
          Number.isInteger(e.status) && e.status >= 400 && e.status < 600
            ? e.status
            : 500;
        res.statusCode = status;
        res.end(
          JSON.stringify({
            error: status === 500 ? "internal error" : e.message,
            ...(status === 409 && e.records ? { records: e.records } : {}),
          }),
        );
      }
    },
  );
}
