// Run pnpm build first. Uses cached local Docker images only (no pull, no cloud provider).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const guestOrigin = "http://localhost:3100";
const adminOrigin = "http://localhost:3101";
const ownerEmail = "owner@example.test";
const publishableKey = "sb_publishable_e6_disposable_only";
const realtimeHostHeader = "realtime-dev.localhost";
const runId = randomUUID().slice(0, 8);
const networkName = `coffee-e6-${runId}`;
const password = `e6_disposable_${runId}`;
const apiJwtSecret = randomBytes(32).toString("hex");
const metricsJwtSecret = randomBytes(32).toString("hex");
const secretKeyBase = randomBytes(48).toString("hex");
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const topicPattern = /^coffee:(menu|host|order:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/;

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const privateJwk = {
  ...privateKey.export({ format: "jwk" }),
  alg: "ES256",
  kid: "e6-local-disposable",
};
const publicJwk = {
  ...publicKey.export({ format: "jwk" }),
  alg: "ES256",
  kid: "e6-local-disposable",
  use: "sig",
};
const apiJwtJwks = JSON.stringify({ keys: [publicJwk] });

const json64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const signHs256 = (payload, secret) => {
  const body = `${json64({ alg: "HS256", typ: "JWT" })}.${json64(payload)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};

const nowSeconds = Math.floor(Date.now() / 1000);
const anonJwt = signHs256(
  { role: "anon", iss: "supabase", iat: nowSeconds, exp: nowSeconds + 3600 },
  apiJwtSecret,
);

const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    timeout: 45_000,
  }).trim();

function readJsonBody(request, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error("Payload too large"));
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(data));
}

function translateRealtimePath(rawUrl) {
  const parsed = new URL(rawUrl ?? "/", "http://127.0.0.1");
  const stripped = parsed.pathname.replace(/^\/realtime\/v1(?=\/|$)/, "") || "/";
  const rewrittenPath = stripped.startsWith("/websocket") ? `/socket${stripped}` : stripped;
  const params = new URLSearchParams(parsed.searchParams);
  if (params.get("apikey") === publishableKey) {
    params.set("apikey", anonJwt);
  }
  const qs = params.toString();
  return qs ? `${rewrittenPath}?${qs}` : rewrittenPath;
}

const authRequests = new Map();
const codes = new Map();
const tokens = new Map();
const testAuthSigningKey = randomUUID();
const activeWsSockets = new Set();
let outageEnabled = false;
let realtimePort = 0;

function trackSocket(socket) {
  activeWsSockets.add(socket);
  const remove = () => activeWsSockets.delete(socket);
  socket.once("close", remove);
  socket.once("error", remove);
}

const gateway = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (url.pathname.startsWith("/realtime/v1")) {
    if (outageEnabled) {
      return sendJson(response, 503, { error: "Simulated realtime outage" });
    }
    const targetPath = translateRealtimePath(request.url);
    const headers = { ...request.headers, host: realtimeHostHeader };
    if (headers.apikey === publishableKey) {
      headers.apikey = anonJwt;
    }
    if (headers["x-api-key"] === publishableKey) {
      headers["x-api-key"] = anonJwt;
    }
    const proxyReq = httpRequest(
      {
        hostname: "127.0.0.1",
        port: realtimePort,
        path: targetPath,
        method: request.method,
        headers,
      },
      (proxyRes) => {
        response.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(response);
      },
    );
    proxyReq.on("error", () => {
      if (!response.headersSent) {
        sendJson(response, 502, { error: "Realtime proxy error" });
      } else {
        response.end();
      }
    });
    request.pipe(proxyReq);
    return;
  }

  if (request.method === "GET" && url.pathname === "/auth/v1/authorize") {
    const challenge = url.searchParams.get("code_challenge");
    const callback = url.searchParams.get("redirect_to");
    if (
      !challenge ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      url.searchParams.get("provider") !== "google" ||
      url.searchParams.get("code_challenge_method")?.toLowerCase() !== "s256" ||
      callback !== `${adminOrigin}/auth/callback`
    ) {
      return sendJson(response, 400, { message: "Expected a Google PKCE request with the fixed local callback" });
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
    if (!login || !["other", "owner"].includes(account)) return sendJson(response, 400, {});
    authRequests.delete(key);
    const code = randomUUID();
    codes.set(code, { challenge: login.challenge, email: account === "owner" ? ownerEmail : "other@example.test" });
    response.writeHead(303, { location: `${login.callback}?code=${code}` });
    return response.end();
  }

  if (request.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
    try {
      const { auth_code, code_verifier } = await readJsonBody(request);
      const code = codes.get(auth_code);
      const expected = typeof code_verifier === "string"
        ? createHash("sha256").update(code_verifier).digest("base64url")
        : "";
      if (!code || code.challenge !== expected) {
        return sendJson(response, 400, { message: "Invalid synthetic authorization code" });
      }
      codes.delete(auth_code);
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      const user = {
        id,
        role: "authenticated",
        aud: "authenticated",
        email: code.email,
        is_anonymous: false,
        email_confirmed_at: timestamp,
        created_at: timestamp,
        app_metadata: { provider: "google", providers: ["google"] },
        user_metadata: {},
        identities: [{ id, identity_id: id, user_id: id, provider: "google", identity_data: { email: code.email, email_verified: true } }],
      };
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const token = signHs256(
        { sub: user.id, aud: "authenticated", role: "authenticated", exp: expiresAt, email: user.email },
        testAuthSigningKey,
      );
      tokens.set(token, user);
      return sendJson(response, 200, {
        access_token: token,
        refresh_token: randomUUID(),
        expires_in: 3600,
        expires_at: expiresAt,
        token_type: "bearer",
        user,
      });
    } catch {
      return sendJson(response, 400, {});
    }
  }

  const token = request.headers.authorization?.replace(/^Bearer /i, "");
  if (request.method === "GET" && url.pathname === "/auth/v1/user") {
    const user = token && tokens.get(token);
    return user ? sendJson(response, 200, user) : sendJson(response, 401, { message: "No synthetic session" });
  }
  if (request.method === "POST" && url.pathname === "/auth/v1/logout") {
    if (token) tokens.delete(token);
    response.writeHead(204);
    return response.end();
  }
  return sendJson(response, 404, {});
});

gateway.on("upgrade", (request, clientSocket, head) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (!url.pathname.startsWith("/realtime/v1") || outageEnabled) {
    clientSocket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    clientSocket.destroy();
    return;
  }

  const targetPath = translateRealtimePath(request.url);
  const upstream = netConnect(realtimePort, "127.0.0.1");
  trackSocket(clientSocket);
  trackSocket(upstream);

  const rawHeaders = [];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i];
    const value = request.rawHeaders[i + 1];
    const lower = key.toLowerCase();
    if (lower === "host") {
      rawHeaders.push(`Host: ${realtimeHostHeader}`);
    } else if ((lower === "apikey" || lower === "x-api-key") && value === publishableKey) {
      rawHeaders.push(`${key}: ${anonJwt}`);
    } else {
      rawHeaders.push(`${key}: ${value}`);
    }
  }

  upstream.once("connect", () => {
    upstream.write(`${request.method} ${targetPath} HTTP/${request.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`);
    if (head && head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  const tearDown = () => {
    clientSocket.destroy();
    upstream.destroy();
  };
  upstream.once("error", tearDown);
  clientSocket.once("error", tearDown);
  upstream.once("close", () => clientSocket.destroy());
  clientSocket.once("close", () => upstream.destroy());
});

let dbContainer;
let realtimeContainer;
let networkCreated = false;
let control;

async function waitForHealthcheck(port) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthcheck`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Realtime still booting.
    }
    await delay(1_000);
  }
  throw new Error("Timed out waiting for disposable Supabase Realtime /healthcheck");
}

try {
  docker(["network", "create", networkName]);
  networkCreated = true;

  dbContainer = docker([
    "run", "--pull=never", "--rm", "-d",
    "--network", networkName,
    "--network-alias", "db",
    "-p", "127.0.0.1::5432",
    "-e", `POSTGRES_PASSWORD=${password}`,
    "-e", "POSTGRES_DB=postgres",
    "public.ecr.aws/supabase/postgres:17.11.0.004",
  ]);

  for (let attempt = 0; ; attempt++) {
    try {
      docker(["exec", dbContainer, "pg_isready", "-U", "supabase_admin", "-h", "127.0.0.1"]);
      break;
    } catch (error) {
      if (attempt === 44) throw error;
      await delay(1_000);
    }
  }

  const sql = (query) =>
    docker(["exec", "-i", dbContainer, "psql", "-U", "supabase_admin", "-d", "postgres", "-q", "-v", "ON_ERROR_STOP=1"], query);
  const sqlValue = (query) =>
    docker(["exec", "-i", dbContainer, "psql", "-U", "supabase_admin", "-d", "postgres", "-tAc", query]);

  realtimeContainer = docker([
    "run", "--pull=never", "--rm", "-d",
    "--network", networkName,
    "-p", "127.0.0.1::4000",
    "-e", "APP_NAME=realtime",
    "-e", "PORT=4000",
    "-e", "DB_HOST=db",
    "-e", "DB_PORT=5432",
    "-e", "DB_USER=supabase_admin",
    "-e", `DB_PASSWORD=${password}`,
    "-e", "DB_NAME=postgres",
    "-e", "DB_SSL=false",
    "-e", "DB_IP_VERSION=ipv4",
    "-e", "REALTIME_IP_VERSION=ipv4",
    "-e", "DB_ENC_KEY=1234567890123456",
    "-e", `API_JWT_SECRET=${apiJwtSecret}`,
    "-e", `API_JWT_JWKS=${apiJwtJwks}`,
    "-e", `METRICS_JWT_SECRET=${metricsJwtSecret}`,
    "-e", `SECRET_KEY_BASE=${secretKeyBase}`,
    "-e", "SEED_SELF_HOST=true",
    "-e", "SELF_HOST_TENANT_NAME=realtime-dev",
    "-e", "SELF_HOST_TENANT_DB_HOST=db",
    "-e", "SELF_HOST_TENANT_DB_PORT=5432",
    "-e", "ERL_AFLAGS=-proto_dist inet_tcp",
    "-e", "ENABLE_ERL_CRASH_DUMP=false",
    "-e", "RLIMIT_NOFILE=",
    "public.ecr.aws/supabase/realtime:v2.143.4",
  ]);

  const rtPortMatch = docker(["port", realtimeContainer, "4000/tcp"]).match(/^127\.0\.0\.1:(\d+)$/);
  assert.ok(rtPortMatch, "Expected disposable Supabase Realtime on a loopback-only port");
  realtimePort = Number(rtPortMatch[1]);

  await waitForHealthcheck(realtimePort);

  for (let attempt = 0; ; attempt++) {
    const ready = sqlValue(
      "SELECT (to_regclass('realtime.messages') IS NOT NULL AND to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NOT NULL)",
    );
    if (ready === "t") {
      break;
    }
    if (attempt === 59) {
      throw new Error("Timed out waiting for Realtime tenant schema (realtime.messages / realtime.send)");
    }
    await delay(1_000);
  }

  const migrations = new URL("../supabase/migrations/", import.meta.url);
  const hostedPermissions = process.argv.includes("--hosted-permissions");
  const migrationSql = (query) =>
    docker(["exec", "-i", dbContainer, "psql", "-U", "postgres", "-d", "postgres", "-1", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], query);
  if (hostedPermissions) {
    // Model hosted ownership and grant options, using native Supabase policy delegation.
    sql(`
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
      ALTER TABLE realtime.messages OWNER TO supabase_realtime_admin;
      ALTER FUNCTION realtime.send(jsonb,text,text,boolean) OWNER TO supabase_realtime_admin;
      ALTER FUNCTION realtime.topic() OWNER TO supabase_realtime_admin;
      GRANT USAGE ON SCHEMA realtime TO postgres WITH GRANT OPTION;
      GRANT SELECT, INSERT ON realtime.messages TO postgres WITH GRANT OPTION;
      GRANT SELECT, INSERT ON realtime.messages TO anon, authenticated;
      GRANT EXECUTE ON FUNCTION realtime.send(jsonb,text,text,boolean), realtime.topic() TO PUBLIC;
    `);
    assert.equal(sqlValue(`
      SELECT NOT r.rolsuper AND r.rolcreaterole
        AND NOT pg_has_role('postgres', 'supabase_realtime_admin', 'USAGE')
        AND current_setting('supautils.policy_grants')::jsonb -> 'postgres' ? 'realtime.messages'
      FROM pg_roles r WHERE r.rolname = 'postgres'
    `), "t");
    assert.throws(() => migrationSql("ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;"),
      /must be owner of table messages/);
  }
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    (hostedPermissions ? migrationSql : sql)(readFileSync(new URL(file, migrations), "utf8"));
    if (hostedPermissions) {
      assert.equal(sqlValue("SELECT NOT has_schema_privilege('coffee_owner', 'public', 'CREATE')"), "t",
        `Temporary schema CREATE must not survive ${file}`);
      console.log(`Applied ${file} in a separate non-superuser transaction`);
    }
  }
  if (hostedPermissions) {
    assert.equal(sqlValue(`
      SELECT bool_and(pg_get_userbyid(relowner) = 'coffee_owner' AND relrowsecurity AND relforcerowsecurity)
      FROM pg_class WHERE relnamespace = 'public'::regnamespace
        AND relname IN ('orders', 'pickup_names', 'order_access', 'order_items')
    `), "t");
    assert.equal(sqlValue(`
      SELECT pg_get_userbyid(proowner) = 'coffee_owner' AND prosecdef
      FROM pg_proc WHERE oid = 'public.cleanup_order_retention()'::regprocedure
    `), "t");
    assert.throws(() => migrationSql(`
      SET LOCAL ROLE authenticated;
      INSERT INTO realtime.messages (topic, extension, event, private)
      VALUES ('coffee:menu', 'broadcast', 'changed', true);
    `), /violates row-level security/);
    assert.equal(sqlValue(`
      SELECT count(*) = 0 FROM realtime.messages WHERE event = 'hosted-permission-probe'
    `), "t");
    migrationSql(`
      SET LOCAL ROLE authenticated;
      SELECT realtime.send('{}', 'hosted-permission-probe', 'coffee:menu', true);
    `);
    assert.equal(sqlValue(`
      SELECT count(*) = 0 FROM realtime.messages WHERE event = 'hosted-permission-probe'
    `), "t", "Hosted executable realtime.send must not let authenticated clients publish");
    assert.equal(sqlValue(`
      SELECT NOT pg_has_role('coffee_guest_app', 'coffee_owner', 'MEMBER')
        AND NOT pg_has_role('coffee_admin_app', 'coffee_owner', 'MEMBER')
        AND NOT pg_has_role('coffee_realtime', 'coffee_owner', 'MEMBER')
    `), "t");
  }
  sql(`
    ALTER ROLE coffee_guest_app PASSWORD '${password}';
    ALTER ROLE coffee_admin_app PASSWORD '${password}';
    INSERT INTO public.host_authorization_config VALUES (true, '${ownerEmail}');
  `);

  const dbPort = docker(["port", dbContainer, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(dbPort, "Expected disposable PostgreSQL on a loopback-only port");

  control = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false });
    }
    try {
      const body = await readJsonBody(request);
      if (url.pathname === "/outage") {
        if (typeof body.enabled !== "boolean") return sendJson(response, 400, { ok: false });
        outageEnabled = body.enabled;
        if (outageEnabled) {
          for (const socket of activeWsSockets) {
            socket.destroy();
          }
          activeWsSockets.clear();
        }
        return sendJson(response, 200, { ok: true, outageEnabled });
      }
      if (url.pathname === "/revoke-order") {
        if (typeof body.orderId !== "string" || !uuidPattern.test(body.orderId)) {
          return sendJson(response, 400, { ok: false });
        }
        const safeId = body.orderId.toLowerCase();
        sql(`UPDATE public.order_access SET revoked_at = public.effective_now() WHERE order_id = '${safeId}' AND revoked_at IS NULL;`);
        return sendJson(response, 200, { ok: true });
      }
      if (url.pathname === "/clock-offset") {
        if (body.reset === true) {
          sql("UPDATE public.clock_config SET test_clock_override = NULL;");
          return sendJson(response, 200, { ok: true });
        }
        if (!Number.isInteger(body.secondsRemaining) || body.secondsRemaining < 1 || body.secondsRemaining > 3600) {
          return sendJson(response, 400, { ok: false });
        }
        sql(
          `UPDATE public.clock_config SET test_clock_override = now() - interval '24 hours' + (${body.secondsRemaining} * interval '1 second');`,
        );
        return sendJson(response, 200, { ok: true });
      }
      if (url.pathname === "/order-expiry-boundary") {
        if (typeof body.orderId !== "string" || !uuidPattern.test(body.orderId) ||
            !["before", "exact"].includes(body.boundary)) {
          return sendJson(response, 400, { ok: false });
        }
        const offset = body.boundary === "before" ? "1 millisecond" : "0 seconds";
        const orderId = body.orderId.toLowerCase();
        const updated = sqlValue(`
          WITH clock AS (
            UPDATE public.clock_config c
            SET test_clock_override = a.expires_at - interval '${offset}'
            FROM public.order_access a
            WHERE c.singleton AND a.order_id = '${orderId}'
            RETURNING c.singleton
          )
          SELECT count(*) FROM clock;
        `);
        if (updated !== "1") return sendJson(response, 404, { ok: false });
        const retainedNames = Number(sqlValue(`
          SELECT count(*) FROM public.pickup_names WHERE order_id = '${orderId}';
        `));
        return sendJson(response, 200, { ok: true, retainedNames });
      }
      if (url.pathname === "/count-topic-messages") {
        if (typeof body.topic !== "string" || !topicPattern.test(body.topic)) {
          return sendJson(response, 400, { ok: false });
        }
        const count = Number(
          sqlValue(`SELECT count(*)::int FROM realtime.messages WHERE topic = '${body.topic}'`),
        );
        return sendJson(response, 200, { ok: true, count });
      }
      return sendJson(response, 404, { ok: false });
    } catch {
      return sendJson(response, 500, { ok: false });
    }
  });

  await once(gateway.listen(0, "127.0.0.1"), "listening");
  await once(control.listen(0, "127.0.0.1"), "listening");

  const dbUrl = (role) => `postgresql://${role}:${password}@127.0.0.1:${dbPort}/postgres`;
  const child = spawn("pnpm", ["exec", "playwright", "test", "e2e/e6-live-pickup.spec.ts"], {
    env: {
      ...process.env,
      ADMIN_APP_ORIGIN: adminOrigin,
      ADMIN_DATABASE_URL: dbUrl("coffee_admin_app"),
      ADMIN_AUTHORIZED_HOST_EMAIL: ownerEmail,
      GUEST_APP_ORIGIN: guestOrigin,
      GUEST_DATABASE_URL: dbUrl("coffee_guest_app"),
      GUEST_ORDER_TOKEN_SECRET: `synthetic-e6-guest-token-${runId}-no-production-use`,
      NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${gateway.address().port}`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: publishableKey,
      REALTIME_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(privateJwk),
      E6_LIVE_PICKUP: "1",
      E6_CONTROL_URL: `http://127.0.0.1:${control.address().port}`,
    },
    stdio: "inherit",
  });
  const [exitCode, signal] = await once(child, "exit");
  assert.equal(exitCode, 0, signal ? `Playwright interrupted by ${signal}` : "Live pickup browser checks failed");
} finally {
  for (const socket of activeWsSockets) {
    socket.destroy();
  }
  activeWsSockets.clear();
  try {
    gateway.closeAllConnections();
    gateway.close();
  } catch {
    // Ignore close errors during teardown.
  }
  if (control) {
    try {
      control.closeAllConnections();
      control.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
  if (realtimeContainer) {
    try {
      docker(["stop", realtimeContainer]);
    } catch {
      // Ignore stop errors during teardown.
    }
  }
  if (dbContainer) {
    try {
      docker(["stop", dbContainer]);
    } catch {
      // Ignore stop errors during teardown.
    }
  }
  if (networkCreated) {
    try {
      docker(["network", "rm", networkName]);
    } catch {
      // Ignore network removal errors during teardown.
    }
  }
}
