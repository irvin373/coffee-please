// Run pnpm build first. Uses cached local Docker images only (--pull=never, no cloud provider).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertReleaseReadinessVerdict,
  evaluatePreviewIsolation,
  evaluateSmokeSuite,
  evaluateTwoDrinkJourney,
} from "./lib/e8-release-readiness-model.mjs";
import { parseOrderRetentionStatusLine } from "./lib/e8-rollback-restore-model.mjs";

const runId = randomUUID().slice(0, 8);
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const topicPattern =
  /^coffee:(menu|host|order:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/;
const realtimeHostHeader = "realtime-dev.localhost";

const json64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const signHs256 = (payload, secret) => {
  const body = `${json64({ alg: "HS256", typ: "JWT" })}.${json64(payload)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};

const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();

function readJsonBody(request, maxBytes = 32_768) {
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

async function reserveFreePort() {
  const server = createNetServer();
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  assert.ok(port > 0, "Expected an ephemeral port");
  return port;
}

async function waitForHttpReady(url, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(1_500),
      });
      if (response.status >= 200 && response.status < 500) {
        return;
      }
    } catch {
      // Server still booting.
    }
    await delay(300);
  }
  throw new Error(`Timed out waiting for ${label} at ${url}`);
}

async function bootBackendStack({
  tierLabel,
  adminOrigin,
  ownerEmail,
  extraChooserAccounts = [],
}) {
  const networkName = `coffee-e8-${tierLabel}-${runId}`;
  const password = `e8_${tierLabel}_${runId}`;
  const publishableKey = `sb_publishable_e8_${tierLabel}_${runId}`;
  const apiJwtSecret = randomBytes(32).toString("hex");
  const metricsJwtSecret = randomBytes(32).toString("hex");
  const secretKeyBase = randomBytes(48).toString("hex");
  const testAuthSigningKey = randomUUID();

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = `e8-${tierLabel}-${runId}`;
  const privateJwk = {
    ...privateKey.export({ format: "jwk" }),
    alg: "ES256",
    kid,
  };
  const publicJwk = {
    ...publicKey.export({ format: "jwk" }),
    alg: "ES256",
    kid,
    use: "sig",
  };
  const apiJwtJwks = JSON.stringify({ keys: [publicJwk] });

  const nowSeconds = Math.floor(Date.now() / 1000);
  const anonJwt = signHs256(
    { role: "anon", iss: "supabase", iat: nowSeconds, exp: nowSeconds + 3600 },
    apiJwtSecret,
  );

  const chooserAccounts = new Map([
    ["owner", { label: "Owner test account", email: ownerEmail }],
    ["other", { label: "Other test account", email: "other@example.test" }],
    ...extraChooserAccounts.map((item) => [item.id, { label: item.label, email: item.email }]),
  ]);

  const state = {
    networkName,
    networkCreated: false,
    dbContainer: null,
    realtimeContainer: null,
    realtimePort: 0,
    outageEnabled: false,
    activeWsSockets: new Set(),
    gateway: null,
    control: null,
    recordedEvidence: null,
  };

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

  function trackSocket(socket) {
    state.activeWsSockets.add(socket);
    const remove = () => state.activeWsSockets.delete(socket);
    socket.once("close", remove);
    socket.once("error", remove);
  }

  const authRequests = new Map();
  const codes = new Map();
  const tokens = new Map();

  state.gateway = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname.startsWith("/realtime/v1")) {
      if (state.outageEnabled) {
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
          port: state.realtimePort,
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
        return sendJson(response, 400, {
          message: "Expected a Google PKCE request with the fixed local callback",
        });
      }
      const key = randomUUID();
      authRequests.set(key, { challenge, callback });
      const linksHtml = [...chooserAccounts.entries()]
        .map(
          ([id, acct]) =>
            `<a href="/select?key=${key}&amp;identity=${encodeURIComponent(id)}">${acct.label}</a>`,
        )
        .join("\n");
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      return response.end(
        `<!doctype html><html lang="en"><title>Synthetic Google chooser (${tierLabel})</title><h1>Synthetic Google chooser</h1>${linksHtml}</html>`,
      );
    }

    if (request.method === "GET" && url.pathname === "/select") {
      const key = url.searchParams.get("key");
      const login = authRequests.get(key);
      const identity = url.searchParams.get("identity") ?? "";
      const account = chooserAccounts.get(identity);
      if (!login || !account) return sendJson(response, 400, {});
      authRequests.delete(key);
      const code = randomUUID();
      codes.set(code, { challenge: login.challenge, email: account.email });
      response.writeHead(303, { location: `${login.callback}?code=${code}` });
      return response.end();
    }

    if (
      request.method === "POST" &&
      url.pathname === "/auth/v1/token" &&
      url.searchParams.get("grant_type") === "pkce"
    ) {
      try {
        const { auth_code, code_verifier } = await readJsonBody(request);
        const code = codes.get(auth_code);
        const expected =
          typeof code_verifier === "string"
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
          identities: [
            {
              id,
              identity_id: id,
              user_id: id,
              provider: "google",
              identity_data: { email: code.email, email_verified: true },
            },
          ],
        };
        const expiresAt = Math.floor(Date.now() / 1000) + 3600;
        const token = signHs256(
          {
            sub: user.id,
            aud: "authenticated",
            role: "authenticated",
            exp: expiresAt,
            email: user.email,
          },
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

  state.gateway.on("upgrade", (request, clientSocket, head) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith("/realtime/v1") || state.outageEnabled) {
      clientSocket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const targetPath = translateRealtimePath(request.url);
    const upstream = netConnect(state.realtimePort, "127.0.0.1");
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
      upstream.write(
        `${request.method} ${targetPath} HTTP/${request.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`,
      );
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

  try {
    docker(["network", "create", networkName]);
    state.networkCreated = true;

    state.dbContainer = docker([
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network",
      networkName,
      "--network-alias",
      "db",
      "-p",
      "127.0.0.1::5432",
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "-e",
      "POSTGRES_DB=postgres",
      "public.ecr.aws/supabase/postgres:17.11.0.004",
    ]);

    for (let attempt = 0; ; attempt++) {
      try {
        docker(["exec", state.dbContainer, "pg_isready", "-U", "supabase_admin", "-h", "127.0.0.1"]);
        break;
      } catch (error) {
        if (attempt === 44) throw error;
        await delay(1_000);
      }
    }

    const sql = (query) =>
      docker(
        [
          "exec",
          "-i",
          state.dbContainer,
          "psql",
          "-U",
          "supabase_admin",
          "-d",
          "postgres",
          "-q",
          "-v",
          "ON_ERROR_STOP=1",
        ],
        query,
      );
    const sqlValue = (query) =>
      docker([
        "exec",
        "-i",
        state.dbContainer,
        "psql",
        "-U",
        "supabase_admin",
        "-d",
        "postgres",
        "-tAc",
        query,
      ]);

    state.realtimeContainer = docker([
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network",
      networkName,
      "-p",
      "127.0.0.1::4000",
      "-e",
      "APP_NAME=realtime",
      "-e",
      "PORT=4000",
      "-e",
      "DB_HOST=db",
      "-e",
      "DB_PORT=5432",
      "-e",
      "DB_USER=supabase_admin",
      "-e",
      `DB_PASSWORD=${password}`,
      "-e",
      "DB_NAME=postgres",
      "-e",
      "DB_SSL=false",
      "-e",
      "DB_IP_VERSION=ipv4",
      "-e",
      "REALTIME_IP_VERSION=ipv4",
      "-e",
      "DB_ENC_KEY=1234567890123456",
      "-e",
      `API_JWT_SECRET=${apiJwtSecret}`,
      "-e",
      `API_JWT_JWKS=${apiJwtJwks}`,
      "-e",
      `METRICS_JWT_SECRET=${metricsJwtSecret}`,
      "-e",
      `SECRET_KEY_BASE=${secretKeyBase}`,
      "-e",
      "SEED_SELF_HOST=true",
      "-e",
      "SELF_HOST_TENANT_NAME=realtime-dev",
      "-e",
      "SELF_HOST_TENANT_DB_HOST=db",
      "-e",
      "SELF_HOST_TENANT_DB_PORT=5432",
      "-e",
      "ERL_AFLAGS=-proto_dist inet_tcp",
      "-e",
      "ENABLE_ERL_CRASH_DUMP=false",
      "-e",
      "RLIMIT_NOFILE=",
      "public.ecr.aws/supabase/realtime:v2.143.4",
    ]);

    const rtPortMatch = docker(["port", state.realtimeContainer, "4000/tcp"]).match(
      /^127\.0\.0\.1:(\d+)$/,
    );
    assert.ok(rtPortMatch, `Expected disposable Realtime port for ${tierLabel}`);
    state.realtimePort = Number(rtPortMatch[1]);

    await waitForHttpReady(
      `http://127.0.0.1:${state.realtimePort}/healthcheck`,
      `${tierLabel} Realtime`,
      60_000,
    );

    for (let attempt = 0; ; attempt++) {
      const ready = sqlValue(
        "SELECT (to_regclass('realtime.messages') IS NOT NULL AND to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NOT NULL)",
      );
      if (ready === "t") break;
      if (attempt === 59) {
        throw new Error(`Timed out waiting for ${tierLabel} Realtime tenant schema`);
      }
      await delay(1_000);
    }

    const migrations = new URL("../supabase/migrations/", import.meta.url);
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
      sql(readFileSync(new URL(file, migrations), "utf8"));
    }
    sql(`
      CREATE EXTENSION IF NOT EXISTS pg_cron;
      ALTER ROLE coffee_guest_app PASSWORD '${password}';
      ALTER ROLE coffee_admin_app PASSWORD '${password}';
      INSERT INTO public.host_authorization_config VALUES (true, '${ownerEmail}');
    `);

    const dbPort = docker(["port", state.dbContainer, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    assert.ok(dbPort, `Expected disposable PostgreSQL port for ${tierLabel}`);

    state.control = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST") {
        return sendJson(response, 405, { ok: false });
      }
      try {
        const body = await readJsonBody(request);
        if (url.pathname === "/outage") {
          if (typeof body.enabled !== "boolean") return sendJson(response, 400, { ok: false });
          state.outageEnabled = body.enabled;
          if (state.outageEnabled) {
            for (const socket of state.activeWsSockets) {
              socket.destroy();
            }
            state.activeWsSockets.clear();
          }
          return sendJson(response, 200, { ok: true, outageEnabled: state.outageEnabled });
        }
        if (url.pathname === "/clock-offset") {
          if (body.reset === true) {
            sql("UPDATE public.clock_config SET test_clock_override = NULL;");
            return sendJson(response, 200, { ok: true });
          }
          if (
            !Number.isInteger(body.secondsRemaining) ||
            body.secondsRemaining < 1 ||
            body.secondsRemaining > 3600
          ) {
            return sendJson(response, 400, { ok: false });
          }
          sql(
            `UPDATE public.clock_config SET test_clock_override = now() - interval '24 hours' + (${body.secondsRemaining} * interval '1 second');`,
          );
          return sendJson(response, 200, { ok: true });
        }
        if (url.pathname === "/order-expiry-boundary") {
          if (
            typeof body.orderId !== "string" ||
            !uuidPattern.test(body.orderId) ||
            !["before", "exact"].includes(body.boundary)
          ) {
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
          const retainedNames = Number(
            sqlValue(`SELECT count(*) FROM public.pickup_names WHERE order_id = '${orderId}';`),
          );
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
        if (url.pathname === "/db-counts") {
          const orders = Number(sqlValue("SELECT count(*)::int FROM public.orders;"));
          const pickupNames = Number(sqlValue("SELECT count(*)::int FROM public.pickup_names;"));
          const activeQueue = Number(
            sqlValue(
              "SELECT count(*)::int FROM public.order_items WHERE status IN ('received', 'preparing');",
            ),
          );
          return sendJson(response, 200, { ok: true, orders, pickupNames, activeQueue });
        }
        if (url.pathname === "/record-evidence") {
          state.recordedEvidence = body;
          return sendJson(response, 200, { ok: true });
        }
        return sendJson(response, 404, { ok: false });
      } catch {
        return sendJson(response, 500, { ok: false });
      }
    });

    await once(state.gateway.listen(0, "127.0.0.1"), "listening");
    await once(state.control.listen(0, "127.0.0.1"), "listening");

    const retentionStatusSql = readFileSync(
      new URL("../supabase/ops/order-retention-status.sql", import.meta.url),
      "utf8",
    );

    return {
      tierLabel,
      ownerEmail,
      publishableKey,
      privateJwkJson: JSON.stringify(privateJwk),
      guestOrderTokenSecret: `synthetic-e8-${tierLabel}-order-secret-${runId}-safe`,
      supabaseUrl: `http://127.0.0.1:${state.gateway.address().port}`,
      controlUrl: `http://127.0.0.1:${state.control.address().port}`,
      dbUrl: (role) => `postgresql://${role}:${password}@127.0.0.1:${dbPort}/postgres`,
      readRetentionStatus: () => {
        const line = docker(
          [
            "exec",
            "-i",
            state.dbContainer,
            "psql",
            "-U",
            "supabase_admin",
            "-d",
            "postgres",
            "-tA",
            "-F",
            "|",
          ],
          retentionStatusSql,
        );
        return parseOrderRetentionStatusLine(line);
      },
      readDbCounts: () => ({
        orders: Number(sqlValue("SELECT count(*)::int FROM public.orders;")),
        pickupNames: Number(sqlValue("SELECT count(*)::int FROM public.pickup_names;")),
        activeQueue: Number(
          sqlValue(
            "SELECT count(*)::int FROM public.order_items WHERE status IN ('received', 'preparing');",
          ),
        ),
      }),
      getRecordedEvidence: () => state.recordedEvidence,
      async teardown() {
        for (const socket of state.activeWsSockets) {
          socket.destroy();
        }
        state.activeWsSockets.clear();
        for (const srv of [state.gateway, state.control]) {
          if (srv) {
            try {
              srv.closeAllConnections();
              srv.close();
            } catch {
              // Ignore close errors.
            }
          }
        }
        for (const container of [state.realtimeContainer, state.dbContainer]) {
          if (container) {
            try {
              docker(["stop", container]);
            } catch {
              // Ignore stop errors.
            }
          }
        }
        if (state.networkCreated) {
          try {
            docker(["network", "rm", networkName]);
          } catch {
            // Ignore network removal errors.
          }
        }
      },
    };
  } catch (error) {
    for (const container of [state.realtimeContainer, state.dbContainer]) {
      if (container) {
        try {
          docker(["stop", container]);
        } catch {
          // Ignore stop errors.
        }
      }
    }
    if (state.networkCreated) {
      try {
        docker(["network", "rm", networkName]);
      } catch {
        // Ignore network removal errors.
      }
    }
    throw error;
  }
}

function spawnNextServer({ filterPkg, port, env }) {
  const child = spawn("pnpm", ["--filter", filterPkg, "exec", "next", "start", "--port", String(port)], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
  });
  return {
    child,
    getStderrTail: () => stderrTail,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), delay(3_000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    },
  };
}

async function runStackSmokeCheck({ label, guestOrigin, adminOrigin, readRetentionStatus }) {
  const guestHome = await fetch(`${guestOrigin}/`);
  const adminHome = await fetch(`${adminOrigin}/`);

  const guestMenu = await fetch(`${guestOrigin}/api/guest/menu`);
  const guestMenuBody = await guestMenu.json();

  const unauthOps = await fetch(`${adminOrigin}/api/admin/operations`);
  const unauthReporting = await fetch(`${adminOrigin}/api/admin/reporting`);
  const unauthRealtime = await fetch(`${adminOrigin}/api/admin/realtime`, {
    headers: { origin: adminOrigin },
  });

  const crossOriginGuestCheckout = await fetch(
    `${guestOrigin}/api/guest/checkout/${randomUUID()}/prepare`,
    {
      method: "POST",
      headers: {
        origin: "https://evil.example.test",
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  const crossOriginAdminLogin = await fetch(`${adminOrigin}/auth/login`, {
    method: "POST",
    headers: { origin: "https://evil.example.test" },
    redirect: "manual",
  });

  const validAdminLogin = await fetch(`${adminOrigin}/auth/login`, {
    method: "POST",
    headers: { origin: adminOrigin },
    redirect: "manual",
  });
  const redirectLocation = validAdminLogin.headers.get("location") ?? "";
  const redirectUrl = redirectLocation ? new URL(redirectLocation) : null;

  const menuRealtime = await fetch(`${guestOrigin}/api/guest/realtime/menu`, {
    headers: { origin: guestOrigin },
  });
  const menuRealtimeBody = await menuRealtime.json();

  const retentionStatus = readRetentionStatus();

  return {
    label,
    guestHomeStatus: guestHome.status,
    adminHomeStatus: adminHome.status,
    guestMenuStatus: guestMenu.status,
    guestMenuCacheControl: guestMenu.headers.get("cache-control"),
    guestMenuDrinkCount: Array.isArray(guestMenuBody?.drinks) ? guestMenuBody.drinks.length : 0,
    unauthAdminOperationsStatus: unauthOps.status,
    unauthAdminOperationsCacheControl: unauthOps.headers.get("cache-control"),
    unauthAdminReportingStatus: unauthReporting.status,
    unauthAdminReportingCacheControl: unauthReporting.headers.get("cache-control"),
    unauthAdminRealtimeStatus: unauthRealtime.status,
    crossOriginGuestCheckoutStatus: crossOriginGuestCheckout.status,
    crossOriginAdminLoginStatus: crossOriginAdminLogin.status,
    adminLoginRedirectStatus: validAdminLogin.status,
    adminLoginCallbackUrl: redirectUrl?.searchParams.get("redirect_to") ?? "",
    adminLoginPkceMethod: redirectUrl?.searchParams.get("code_challenge_method") ?? "",
    expectedAdminCallbackUrl: `${adminOrigin}/auth/callback`,
    menuRealtimeStatus: menuRealtime.status,
    menuRealtimeCacheControl: menuRealtime.headers.get("cache-control"),
    menuRealtimeTopic: menuRealtimeBody?.topic ?? "",
    retentionOverdueNames: retentionStatus.overdueNames,
    retentionOverdueOrders: retentionStatus.overdueOrders,
  };
}

assert.ok(
  existsSync(new URL("../apps/guest/.next/BUILD_ID", import.meta.url)) &&
    existsSync(new URL("../apps/admin/.next/BUILD_ID", import.meta.url)),
  "Run `pnpm build` before running scripts/verify-e8-release-readiness.mjs",
);

const [devGuestPort, devAdminPort, prodGuestPort, prodAdminPort, misPreviewPort] = await Promise.all([
  reserveFreePort(),
  reserveFreePort(),
  reserveFreePort(),
  reserveFreePort(),
  reserveFreePort(),
]);

const devGuestOrigin = `http://localhost:${devGuestPort}`;
const devAdminOrigin = `http://localhost:${devAdminPort}`;
const prodGuestOrigin = `http://localhost:${prodGuestPort}`;
const prodAdminOrigin = `http://localhost:${prodAdminPort}`;
const misPreviewLocalUrl = `http://localhost:${misPreviewPort}`;

const devOwnerEmail = "dev-owner@example.test";
const prodOwnerEmail = "prod-owner@example.test";

let devStack = null;
let prodStack = null;
const appServers = [];

try {
  [devStack, prodStack] = await Promise.all([
    bootBackendStack({
      tierLabel: "dev",
      adminOrigin: devAdminOrigin,
      ownerEmail: devOwnerEmail,
    }),
    bootBackendStack({
      tierLabel: "prod",
      adminOrigin: prodAdminOrigin,
      ownerEmail: prodOwnerEmail,
      extraChooserAccounts: [
        {
          id: "dev_owner",
          label: "Dev owner test account",
          email: devOwnerEmail,
        },
      ],
    }),
  ]);

  appServers.push(
    spawnNextServer({
      filterPkg: "@coffee-please/guest",
      port: devGuestPort,
      env: {
        COFFEE_PLEASE_DATA_ENV: "development",
        COFFEE_PLEASE_MENU_PREVIEW: "0",
        GUEST_APP_ORIGIN: devGuestOrigin,
        GUEST_DATABASE_URL: devStack.dbUrl("coffee_guest_app"),
        GUEST_ORDER_TOKEN_SECRET: devStack.guestOrderTokenSecret,
        NEXT_PUBLIC_SUPABASE_URL: devStack.supabaseUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: devStack.publishableKey,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: devStack.privateJwkJson,
      },
    }),
    spawnNextServer({
      filterPkg: "@coffee-please/admin",
      port: devAdminPort,
      env: {
        COFFEE_PLEASE_DATA_ENV: "development",
        ADMIN_APP_ORIGIN: devAdminOrigin,
        ADMIN_DATABASE_URL: devStack.dbUrl("coffee_admin_app"),
        ADMIN_AUTHORIZED_HOST_EMAIL: devOwnerEmail,
        NEXT_PUBLIC_SUPABASE_URL: devStack.supabaseUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: devStack.publishableKey,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: devStack.privateJwkJson,
      },
    }),
    spawnNextServer({
      filterPkg: "@coffee-please/guest",
      port: prodGuestPort,
      env: {
        COFFEE_PLEASE_DATA_ENV: "production",
        COFFEE_PLEASE_MENU_PREVIEW: "0",
        GUEST_APP_ORIGIN: prodGuestOrigin,
        GUEST_DATABASE_URL: prodStack.dbUrl("coffee_guest_app"),
        GUEST_ORDER_TOKEN_SECRET: prodStack.guestOrderTokenSecret,
        NEXT_PUBLIC_SUPABASE_URL: prodStack.supabaseUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: prodStack.publishableKey,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: prodStack.privateJwkJson,
      },
    }),
    spawnNextServer({
      filterPkg: "@coffee-please/admin",
      port: prodAdminPort,
      env: {
        COFFEE_PLEASE_DATA_ENV: "production",
        ADMIN_APP_ORIGIN: prodAdminOrigin,
        ADMIN_DATABASE_URL: prodStack.dbUrl("coffee_admin_app"),
        ADMIN_AUTHORIZED_HOST_EMAIL: prodOwnerEmail,
        NEXT_PUBLIC_SUPABASE_URL: prodStack.supabaseUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: prodStack.publishableKey,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: prodStack.privateJwkJson,
      },
    }),
    // Misconfigured Vercel Preview pointing at Production DB/data-env + COFFEE_PLEASE_MENU_PREVIEW=1 -> must fail closed!
    spawnNextServer({
      filterPkg: "@coffee-please/guest",
      port: misPreviewPort,
      env: {
        VERCEL_ENV: "preview",
        COFFEE_PLEASE_DATA_ENV: "production",
        COFFEE_PLEASE_MENU_PREVIEW: "1",
        GUEST_APP_ORIGIN: "https://preview-misconfigured.coffeeplease.test",
        GUEST_DATABASE_URL: prodStack.dbUrl("coffee_guest_app"),
        GUEST_ORDER_TOKEN_SECRET: prodStack.guestOrderTokenSecret,
        NEXT_PUBLIC_SUPABASE_URL: "https://prodref999.supabase.co",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: prodStack.publishableKey,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: prodStack.privateJwkJson,
      },
    }),
  );

  await Promise.all([
    waitForHttpReady(devGuestOrigin, "devGuest"),
    waitForHttpReady(devAdminOrigin, "devAdmin"),
    waitForHttpReady(prodGuestOrigin, "prodGuest"),
    waitForHttpReady(prodAdminOrigin, "prodAdmin"),
    waitForHttpReady(misPreviewLocalUrl, "misconfiguredPreviewGuest"),
  ]);

  // 1. Run smoke checks across both Development and Production stacks.
  const [devSmoke, prodSmoke] = await Promise.all([
    runStackSmokeCheck({
      label: "development",
      guestOrigin: devGuestOrigin,
      adminOrigin: devAdminOrigin,
      readRetentionStatus: devStack.readRetentionStatus,
    }),
    runStackSmokeCheck({
      label: "production",
      guestOrigin: prodGuestOrigin,
      adminOrigin: prodAdminOrigin,
      readRetentionStatus: prodStack.readRetentionStatus,
    }),
  ]);
  assertReleaseReadinessVerdict(
    "smoke",
    evaluateSmokeSuite({ development: devSmoke, production: prodSmoke }),
  );

  // 2. Probe the misconfigured Preview server over HTTP to verify fail-closed 503 & disabled checkout without touching Prod DB.
  const misHomeHtml = await (await fetch(`${misPreviewLocalUrl}/`)).text();
  const misPrepare = await fetch(
    `${misPreviewLocalUrl}/api/guest/checkout/${randomUUID()}/prepare`,
    {
      method: "POST",
      headers: {
        origin: "https://preview-misconfigured.coffeeplease.test",
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  const misMenuRt = await fetch(`${misPreviewLocalUrl}/api/guest/realtime/menu`, {
    headers: { origin: "https://preview-misconfigured.coffeeplease.test" },
  });
  const misconfiguredPreviewEvidence = {
    guestPrepareStatus: misPrepare.status,
    guestMenuRealtimeStatus: misMenuRt.status,
    guestCheckoutEnabledInHtml: misHomeHtml.includes("Servicio abierto"),
    prodOrdersAfterProbe: prodStack.readDbCounts().orders,
  };

  // 3. Run Playwright browser suite exercising two-environment isolation + complete two-drink E1-E7 synthetic journey.
  const pwChild = spawn(
    "pnpm",
    [
      "exec",
      "playwright",
      "test",
      "--config",
      "e2e/playwright.e8.config.ts",
      "e2e/e8-release-readiness.spec.ts",
    ],
    {
      env: {
        ...process.env,
        E8_RELEASE_READINESS: "1",
        E8_DEV_GUEST_URL: devGuestOrigin,
        E8_DEV_ADMIN_URL: devAdminOrigin,
        E8_DEV_SUPABASE_URL: devStack.supabaseUrl,
        E8_DEV_PUBLISHABLE_KEY: devStack.publishableKey,
        E8_DEV_CONTROL_URL: devStack.controlUrl,
        E8_PROD_GUEST_URL: prodGuestOrigin,
        E8_PROD_ADMIN_URL: prodAdminOrigin,
        E8_PROD_SUPABASE_URL: prodStack.supabaseUrl,
        E8_PROD_PUBLISHABLE_KEY: prodStack.publishableKey,
        E8_PROD_CONTROL_URL: prodStack.controlUrl,
      },
      stdio: "inherit",
    },
  );
  const [exitCode, signal] = await once(pwChild, "exit");
  assert.equal(
    exitCode,
    0,
    signal
      ? `Playwright E8 suite interrupted by ${signal}`
      : "Playwright E8 release readiness suite failed",
  );

  // 4. Evaluate recorded Playwright cross-environment isolation and two-drink journey evidence through the pure model.
  const recorded = devStack.getRecordedEvidence();
  assert.ok(recorded?.isolation && recorded?.journey, "Expected recorded E8 browser evidence");

  assertReleaseReadinessVerdict(
    "isolation",
    evaluatePreviewIsolation({
      misconfiguredPreview: misconfiguredPreviewEvidence,
      ...recorded.isolation,
    }),
  );
  assertReleaseReadinessVerdict("journey", evaluateTwoDrinkJourney(recorded.journey));

  console.log(
    "E8 release readiness verified: smoke checks (dev + prod), preview-vs-production isolation, and complete customized two-drink E1-E7 synthetic journey passed.",
  );
} finally {
  await Promise.allSettled(appServers.map((srv) => srv.stop()));
  await Promise.allSettled(
    [devStack, prodStack].filter(Boolean).map((stack) => stack.teardown()),
  );
}
