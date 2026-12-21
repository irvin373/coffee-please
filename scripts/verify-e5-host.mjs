// Run pnpm build first. No live OAuth provider, shared database, or image pull.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const adminOrigin = "http://localhost:3101";
const ownerEmail = "owner@example.test";
const password = "e5_disposable_only";
const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input, encoding: "utf8", timeout: 30_000,
  }).trim();

const authRequests = new Map();
const codes = new Map();
const tokens = new Map();
const testSigningKey = randomUUID();
const json64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(user, expiresAt) {
  const body = `${json64({ alg: "HS256", typ: "JWT" })}.${json64({
    sub: user.id, aud: "authenticated", role: "authenticated", exp: expiresAt, email: user.email,
  })}`;
  return `${body}.${createHmac("sha256", testSigningKey).update(body).digest("base64url")}`;
}

const auth = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const send = (status, data) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(data));
  };
  if (request.method === "GET" && url.pathname === "/auth/v1/authorize") {
    const challenge = url.searchParams.get("code_challenge");
    const callback = url.searchParams.get("redirect_to");
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      url.searchParams.get("provider") !== "google" ||
      url.searchParams.get("code_challenge_method")?.toLowerCase() !== "s256" ||
      callback !== `${adminOrigin}/auth/callback`) {
      return send(400, { message: "Expected a Google PKCE request with the fixed local callback" });
    }
    const key = randomUUID();
    authRequests.set(key, { challenge, callback });
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return response.end(`<!doctype html><html lang="en"><title>Synthetic Google chooser</title>
      <h1>Synthetic Google chooser</h1>
      <a href="/select?key=${key}&amp;identity=other">Other test account</a>
      <a href="/select?key=${key}&amp;identity=owner">Owner test account</a></html>`);
  }
  if (request.method === "GET" && url.pathname === "/select") {
    const key = url.searchParams.get("key");
    const login = authRequests.get(key);
    const account = url.searchParams.get("identity");
    if (!login || !["other", "owner"].includes(account)) return send(400, {});
    authRequests.delete(key);
    const code = randomUUID();
    codes.set(code, { challenge: login.challenge, email: account === "owner" ? ownerEmail : "other@example.test" });
    response.writeHead(303, { location: `${login.callback}?code=${code}` });
    return response.end();
  }
  if (request.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) return send(400, {});
      }
      const { auth_code, code_verifier } = JSON.parse(body);
      const code = codes.get(auth_code);
      const expected = typeof code_verifier === "string"
        ? createHash("sha256").update(code_verifier).digest("base64url") : "";
      if (!code || code.challenge !== expected) return send(400, { message: "Invalid synthetic authorization code" });
      codes.delete(auth_code);
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      const user = {
        id, role: "authenticated", aud: "authenticated", email: code.email, is_anonymous: false,
        email_confirmed_at: timestamp, created_at: timestamp,
        app_metadata: { provider: "google", providers: ["google"] }, user_metadata: {},
        identities: [{ id, identity_id: id, user_id: id, provider: "google", identity_data: { email: code.email, email_verified: true } }],
      };
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const token = jwt(user, expiresAt);
      tokens.set(token, user);
      return send(200, { access_token: token, refresh_token: randomUUID(), expires_in: 3600, expires_at: expiresAt, token_type: "bearer", user });
    } catch {
      return send(400, {});
    }
  }
  const token = request.headers.authorization?.replace(/^Bearer /i, "");
  if (request.method === "GET" && url.pathname === "/auth/v1/user") {
    const user = token && tokens.get(token);
    return user ? send(200, user) : send(401, { message: "No synthetic session" });
  }
  if (request.method === "POST" && url.pathname === "/auth/v1/logout") {
    if (token) tokens.delete(token);
    response.writeHead(204);
    return response.end();
  }
  return send(404, {});
});

const container = docker([
  "run", "--pull=never", "--rm", "-d", "-p", "127.0.0.1::5432",
  "-e", `POSTGRES_PASSWORD=${password}`, "postgres:17-alpine",
]);

try {
  for (let attempt = 0; ; attempt++) {
    try {
      docker(["exec", container, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"]);
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(1_000);
    }
  }
  const sql = (query) =>
    docker(["exec", "-i", container, "psql", "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1"], query);
  const migrations = new URL("../supabase/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    sql(readFileSync(new URL(file, migrations), "utf8"));
  }
  sql(`
    ALTER ROLE coffee_guest_app PASSWORD '${password}';
    ALTER ROLE coffee_admin_app PASSWORD '${password}';
    INSERT INTO public.host_authorization_config VALUES (true, '${ownerEmail}');
  `);
  const port = docker(["port", container, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port, "Expected disposable PostgreSQL on a loopback-only port");
  await once(auth.listen(0, "127.0.0.1"), "listening");
  const dbUrl = (role) => `postgresql://${role}:${password}@127.0.0.1:${port}/postgres`;
  const child = spawn("pnpm", ["exec", "playwright", "test", "e2e/e5-host.spec.ts"], {
    env: {
      ...process.env,
      ADMIN_APP_ORIGIN: adminOrigin,
      ADMIN_DATABASE_URL: dbUrl("coffee_admin_app"),
      ADMIN_AUTHORIZED_HOST_EMAIL: ownerEmail,
      GUEST_APP_ORIGIN: "http://localhost:3100",
      GUEST_DATABASE_URL: dbUrl("coffee_guest_app"),
      GUEST_ORDER_TOKEN_SECRET: "synthetic-e5-guest-token-no-production-use",
      NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${auth.address().port}`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_e5_disposable_only",
      E5_SYNTHETIC_HOST: "1",
    },
    stdio: "inherit",
  });
  const [exitCode, signal] = await once(child, "exit");
  assert.equal(exitCode, 0, signal ? `Playwright interrupted by ${signal}` : "Host browser checks failed");
} finally {
  auth.closeAllConnections();
  auth.close();
  docker(["stop", container]);
}
