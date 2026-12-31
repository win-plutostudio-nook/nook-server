import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { randomUUID, randomInt } from "node:crypto";
import { token, digest, check } from "./store.mjs";
const minute = 60000;
const cookie = (headers, name) =>
  headers.cookie
    ?.split(/;\s*/)
    .find((x) => x.startsWith("__Host-nook-" + name + "="))
    ?.split("=")[1] || "";
function set(res, name, value, maxAge) {
  res.appendHeader(
    "Set-Cookie",
    "__Host-nook-" +
      name +
      "=" +
      value +
      "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" +
      maxAge,
  );
}
export function auth(s, origin) {
  const { run, get, atomic, open, seal, app, audit } = s;
  const challenges = new Map();
  const rpID = new URL(origin).hostname;
  function session(device) {
    return {
      id: device.id,
      name: open(device.label),
      role: device.role,
      temporary: !!device.temporary,
      workspace: s.workspace,
      expires: device.expires,
      todayEnabled: app.config().todayEnabled,
    };
  }
  function issue(res, device, native) {
    const raw = token();
    const ttl = device.temporary ? 8 * 3600 : 90 * 86400;
    device.expires = Date.now() + ttl * 1000;
    run(
      "UPDATE devices SET auth=?,expires=? WHERE id=?",
      digest(raw),
      device.expires,
      device.id,
    );
    if (!native) set(res, "session", raw, ttl);
    audit("login", device.id);
    return { ...session(device), ...(native ? { token: raw } : {}) };
  }
  async function passkeys({ path, body, headers, res }, user) {
    const device = get(
      "SELECT * FROM devices WHERE binding=?",
      digest(cookie(headers, "binding")),
    );
    check(device && !device.temporary, 401, "pair this browser first");
    const registering = ["/passkey/register", "/passkey/registered"].includes(
      path,
    );
    if (registering) check(user?.id === device.id, 403);
    for (const [id, c] of challenges)
      if (c.expires < Date.now()) challenges.delete(id);
    if (path === "/passkey/register" || path === "/passkey/login") {
      check(challenges.size < 100, 429);
      const optionsJSON = registering
        ? await generateRegistrationOptions({
            rpID,
            rpName: "Nook",
            userName: open(device.label),
            userID: Buffer.from(device.id),
            authenticatorSelection: {
              userVerification: "required",
              residentKey: "preferred",
            },
          })
        : await generateAuthenticationOptions({
            rpID,
            userVerification: "required",
            allowCredentials: device.passkey
              ? [{ id: open(device.passkey).id }]
              : [],
          });
      const challengeId = token();
      challenges.set(challengeId, {
        id: device.id,
        challenge: optionsJSON.challenge,
        registering,
        expires: Date.now() + 2 * minute,
      });
      return { optionsJSON, challengeId };
    }
    check(["/passkey/registered", "/passkey/verified"].includes(path));
    const c = challenges.get(body.challengeId);
    challenges.delete(body.challengeId);
    check(c && c.id === device.id && c.registering === registering, 401);
    const expected = {
      response: body.response,
      expectedOrigin: origin,
      expectedRPID: rpID,
      expectedChallenge: c.challenge,
      requireUserVerification: true,
    };
    try {
      if (registering) {
        const { verified, registrationInfo } =
          await verifyRegistrationResponse(expected);
        check(verified, 401);
        const cred = registrationInfo.credential;
        check(
          run(
            "UPDATE devices SET passkey=? WHERE id=? AND auth=?",
            seal({
              ...cred,
              publicKey: Buffer.from(cred.publicKey).toString("base64url"),
            }),
            device.id,
            device.auth,
          ).changes,
          401,
        );
        audit("passkey.register", device.id);
        return { ok: true };
      }
      const cred = open(device.passkey);
      check(cred.id === body.response.id, 401);
      const result = await verifyAuthenticationResponse({
        ...expected,
        credential: {
          ...cred,
          publicKey: Buffer.from(cred.publicKey, "base64url"),
        },
      });
      check(result.verified, 401);
      return atomic(() => {
        check(
          run(
            "UPDATE devices SET passkey=? WHERE id=? AND passkey=?",
            seal({ ...cred, counter: result.authenticationInfo.newCounter }),
            device.id,
            device.passkey,
          ).changes,
          401,
        );
        return issue(res, device, false);
      });
    } catch {
      check(false, 401, "verification failed");
    }
  }
  return async function route(ctx) {
    const { path, method, body, headers, res } = ctx;
    const post = method === "POST";
    const credential =
      headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1] ||
      cookie(headers, "session");
    const device =
      credential &&
      get(
        "SELECT * FROM devices WHERE auth=? AND expires>?",
        digest(credential),
        Date.now(),
      );
    const user = device ? session(device) : null;
    if (post && path === "/pair/start") {
      check(
        typeof body.name === "string" &&
          body.name.trim() &&
          body.name.length <= 64 &&
          !/[\p{Cc}\p{Cf}]/u.test(body.name),
      );
      return atomic(() => {
        run("DELETE FROM requests WHERE expires<=?", Date.now());
        check(get("SELECT count(*) AS n FROM requests").n < 20, 429);
        if (body.invite)
          check(
            typeof body.invite === "string" &&
              run(
                "DELETE FROM invites WHERE hash=? AND expires>?",
                digest(body.invite),
                Date.now(),
              ).changes,
            403,
          );
        const id = randomUUID(),
          secret = token(),
          code = String(randomInt(10000000, 100000000)),
          expires = Date.now() + 2 * minute;
        run(
          "INSERT INTO requests VALUES(?,?,?,?,?,?,NULL)",
          id,
          digest(secret),
          digest(code),
          seal(body.name.trim()),
          body.temporary ? 1 : 0,
          expires,
        );
        audit("pair.request", id);
        return { id, secret, code, expires };
      });
    }
    if (post && path === "/pair/claim") {
      check(typeof body.secret === "string" && typeof body.id === "string");
      const native = body.native === true;
      check(!native || !headers.origin, 403);
      return atomic(() => {
        const r = get(
          "SELECT * FROM requests WHERE id=? AND secret=? AND expires>?",
          body.id,
          digest(body.secret),
          Date.now(),
        );
        check(r, 410, "pairing expired");
        if (!r.role) return { pending: true };
        run("DELETE FROM requests WHERE id=?", r.id);
        const binding = token();
        run(
          "INSERT INTO devices(id,label,role,temporary,lastSeen,binding) VALUES(?,?,?,?,?,?)",
          r.id,
          r.label,
          r.role,
          r.temporary,
          Date.now(),
          native || r.temporary ? null : digest(binding),
        );
        if (!native && !r.temporary) set(res, "binding", binding, 365 * 86400);
        return issue(res, r, native);
      });
    }
    if (post && path.startsWith("/passkey/")) return passkeys(ctx, user);
    check(user, 401, "authentication required");
    if (device.lastSeen < Date.now() - minute)
      run("UPDATE devices SET lastSeen=? WHERE id=?", Date.now(), user.id);
    if (!post && path === "/session") return user;
    if (post && path === "/logout") {
      if (device.passkey)
        run("UPDATE devices SET auth=NULL WHERE id=?", user.id);
      else run("DELETE FROM devices WHERE id=?", user.id);
      set(res, "session", "", 0);
      audit("logout", user.id);
      return { ok: true };
    }
    if (path.startsWith("/admin/") || path === "/pair/invite") {
      check(
        user.role === "admin" && !user.temporary,
        403,
        "administrator required",
      );
      if (!post) {
        if (path === "/admin/devices") return { devices: s.devices() };
        if (path === "/admin/pending") return { requests: s.pending() };
        if (path === "/admin/audit") return { events: s.logs() };
      } else {
        if (path === "/pair/invite") {
          const raw = token(),
            expires = Date.now() + 2 * minute;
          run("DELETE FROM invites WHERE expires<=?", Date.now());
          run("INSERT INTO invites VALUES(?,?)", digest(raw), expires);
          return { url: origin + "/#invite=" + raw, expires };
        }
        if (path === "/admin/approve")
          return s.approve(body.code, body.role ?? "read", user.id, body.id);
        if (path === "/admin/deny") {
          check(typeof body.id === "string");
          run("DELETE FROM requests WHERE id=?", body.id);
          audit("deny", user.id);
          return { ok: true };
        }
        if (path === "/admin/revoke") return s.revoke(body.id, user.id);
        if (path === "/admin/backup") return s.backup(user.id);
      }
    }
    const result = await app.handle({ ...ctx, user });
    check(result !== undefined, 404, "not found");
    return result;
  };
}
