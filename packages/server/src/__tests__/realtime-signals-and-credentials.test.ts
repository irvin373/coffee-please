import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  cancelGuestOrderItem,
  issueGuestOrderRealtimeCredential,
  issueHostRealtimeCredential,
  issueMenuRealtimeCredential,
  readRealtimeSigningConfig,
  setDrinkAvailability,
  setServiceAcceptingOrders,
  submitGuestOrder,
  transitionHostOrderItem,
  type HostAuthSession,
} from "../index.js";
import {
  createDisposablePostgresDatabase,
  generateDisposableRealtimeKeyPair,
  type DisposablePostgresDatabase,
} from "../testing.js";

const SYNTHETIC_GUEST_CONFIG = {
  orderTokenSecret: "synthetic-e6-guest-token-secret-0123456789abcdef",
} as const;

const SYNTHETIC_HOST_CONFIG = {
  authorizedHostEmail: "owner.host@sundaycafe.test",
} as const;

const VALID_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "owner.host@sundaycafe.test",
  emailVerified: true,
  provider: "google",
  subject: "00000000-0000-4000-8000-000000000999",
};

const WRONG_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "other@sundaycafe.test",
  emailVerified: true,
  provider: "google",
  subject: "00000000-0000-4000-8000-000000000888",
};

interface RealtimeMessageRow {
  topic: string;
  event: string;
  private: boolean;
  extension: string;
  payload: Record<string, unknown>;
}

function decodeAndVerifyEs256(token: string, publicJwk: JsonWebKey) {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const [headerPart, payloadPart, sigPart] = parts as [string, string, string];
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as Record<string, unknown>;
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>;
  const sig = Buffer.from(sigPart, "base64url");
  expect(sig.byteLength).toBe(64);
  expect(header.alg).toBe("ES256");
  expect(header.typ).toBe("JWT");

  const ok = verify(
    "sha256",
    Buffer.from(`${headerPart}.${payloadPart}`),
    { key: createPublicKey({ key: publicJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
    sig,
  );
  expect(ok).toBe(true);
  return { header, payload };
}

describe("E6 realtime broadcast policies, signals, and scoped ES256 credentials", () => {
  let disposableDb: DisposablePostgresDatabase | null = null;

  afterEach(async () => {
    if (disposableDb) {
      await disposableDb.close();
      disposableDb = null;
    }
  });

  it("configures non-bypass coffee_realtime role and denies browser publishing and unauthorized reads", async () => {
    const t0 = new Date("2026-12-21T16:00:00.000Z");
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: t0,
    });

    const roleRows = await disposableDb.ownerQuery<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
       FROM pg_roles
       WHERE rolname = 'coffee_realtime'`,
    );
    expect(roleRows.rows).toEqual([
      { rolname: "coffee_realtime", rolsuper: false, rolbypassrls: false, rolcanlogin: false },
    ]);

    for (const role of ["anon", "authenticated", "coffee_realtime", "coffee_guest_app", "coffee_admin_app"] as const) {
      await expect(
        disposableDb.queryAsRole(
          role,
          `INSERT INTO realtime.messages (topic, extension, payload, event, private)
           VALUES ('coffee:menu', 'broadcast', '{}'::jsonb, 'changed', true)`,
        ),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        disposableDb.queryAsRole(
          role,
          `UPDATE realtime.messages SET event = 'changed'`,
        ),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        disposableDb.queryAsRole(
          role,
          `DELETE FROM realtime.messages`,
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    await setServiceAcceptingOrders(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      acceptingOrders: true,
    });
    const placed = await submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      submissionKey: "sub_e6_policy_check_0001",
      pickupName: "Elena",
      items: [{ recipeKey: "latte", customization: { sweetness: "none", ice: "none", extraShot: false } }],
    });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;

    const orderTopic = `coffee:order:${placed.order.id}`;
    const validExp = Math.floor(t0.getTime() / 1000) + 120;
    const expiredExp = Math.floor(t0.getTime() / 1000);

    // Clear trigger-emitted messages so this assertion isolates the private = false probe rows
    // (matching Supabase realtime.authorize default probe inserts).
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    await disposableDb.ownerQuery(
      `INSERT INTO realtime.messages (topic, extension, payload, event, private)
       VALUES
         ('coffee:menu', 'broadcast', '{}'::jsonb, 'changed', false),
         ('coffee:host', 'broadcast', '{}'::jsonb, 'changed', false),
         ($1, 'broadcast', '{}'::jsonb, 'changed', false),
         ('coffee:menu', 'presence', '{}'::jsonb, 'sync', false)`,
      [orderTopic],
    );

    const readTopic = (topic: string, claims: Record<string, unknown>) =>
      disposableDb!.queryAsRole<{ topic: string; extension: string }>(
        "coffee_realtime" as never,
        `SELECT topic, extension FROM realtime.messages`,
        [],
        {
          "realtime.topic": topic,
          "request.jwt.claims": JSON.stringify(claims),
        },
      );

    // Authorized probe reads succeed even when probe row has private = false
    const menuProbe = await readTopic("coffee:menu", {
      role: "coffee_realtime",
      coffee_topic: "coffee:menu",
      coffee_scope: "receive",
      exp: validExp,
    });
    expect(menuProbe.rows).toEqual([{ topic: "coffee:menu", extension: "broadcast" }]);

    const hostProbe = await readTopic("coffee:host", {
      role: "coffee_realtime",
      coffee_topic: "coffee:host",
      coffee_scope: "receive",
      exp: validExp,
    });
    expect(hostProbe.rows).toEqual([{ topic: "coffee:host", extension: "broadcast" }]);

    const orderProbe = await readTopic(orderTopic, {
      role: "coffee_realtime",
      coffee_topic: orderTopic,
      coffee_scope: "receive",
      exp: validExp,
    });
    expect(orderProbe.rows).toEqual([{ topic: orderTopic, extension: "broadcast" }]);

    // Topic mismatch, wrong scope, expired token, and wrong role are denied
    expect((await readTopic("coffee:host", {
      role: "coffee_realtime",
      coffee_topic: "coffee:menu",
      coffee_scope: "receive",
      exp: validExp,
    })).rows).toEqual([]);

    expect((await readTopic(orderTopic, {
      role: "coffee_realtime",
      coffee_topic: "coffee:order:00000000-0000-4000-8000-000000000000",
      coffee_scope: "receive",
      exp: validExp,
    })).rows).toEqual([]);

    expect((await readTopic("coffee:menu", {
      role: "coffee_realtime",
      coffee_topic: "coffee:menu",
      coffee_scope: "send",
      exp: validExp,
    })).rows).toEqual([]);

    expect((await readTopic("coffee:menu", {
      role: "coffee_realtime",
      coffee_topic: "coffee:menu",
      coffee_scope: "receive",
      exp: expiredExp,
    })).rows).toEqual([]);

    // Omitted, null, string, boolean, and out-of-range exp claims must fail closed on all topics
    for (const topic of ["coffee:menu", "coffee:host", orderTopic]) {
      for (const badExp of [undefined, null, "9999999999", true, 1e30]) {
        const claims: Record<string, unknown> = {
          role: "coffee_realtime",
          coffee_topic: topic,
          coffee_scope: "receive",
        };
        if (badExp !== undefined) {
          claims.exp = badExp;
        }
        expect((await readTopic(topic, claims)).rows).toEqual([]);
      }
    }

    // Calling realtime.send directly is denied for all browser/app/realtime roles
    for (const deniedRole of ["coffee_realtime", "coffee_guest_app", "coffee_admin_app", "anon", "authenticated"] as const) {
      await expect(
        disposableDb.queryAsRole(
          deniedRole as never,
          `SELECT realtime.send('{}'::jsonb, 'changed', 'coffee:menu', true)`,
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    expect((await readTopic("coffee:menu", {
      role: "authenticated",
      coffee_topic: "coffee:menu",
      coffee_scope: "receive",
      exp: validExp,
    })).rows).toEqual([]);

    // Revoked or expired order topics are denied even with an unexpired JWT
    await disposableDb.ownerQuery(
      `UPDATE public.order_access SET revoked_at = public.effective_now() WHERE order_id = $1`,
      [placed.order.id],
    );
    expect((await readTopic(orderTopic, {
      role: "coffee_realtime",
      coffee_topic: orderTopic,
      coffee_scope: "receive",
      exp: validExp,
    })).rows).toEqual([]);
  });

  it("emits minimal private changed signals without leaking row data and stops publishing to expired/revoked orders", async () => {
    const t0 = new Date("2026-12-21T16:00:00.000Z");
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: t0,
    });

    const getMessages = async () =>
      (await disposableDb!.ownerQuery<RealtimeMessageRow>(
        `SELECT topic, event, private, extension, payload
         FROM realtime.messages
         ORDER BY topic ASC`,
      )).rows;

    // Opening service emits coffee:menu and coffee:host
    await setServiceAcceptingOrders(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      acceptingOrders: true,
    });
    let messages = await getMessages();
    expect(messages.map((m) => m.topic)).toEqual(["coffee:host", "coffee:menu"]);
    for (const msg of messages) {
      expect(msg.event).toBe("changed");
      expect(msg.private).toBe(true);
      expect(msg.extension).toBe("broadcast");
      expect(Object.keys(msg.payload)).toEqual(["id"]);
    }

    // No-op toggle emits nothing
    await setServiceAcceptingOrders(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      acceptingOrders: true,
    });
    expect(await getMessages()).toHaveLength(2);

    // Drink availability emits coffee:menu and coffee:host WITHOUT incrementing service.revision
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    await setDrinkAvailability(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      recipeKey: "espresso",
      available: false,
    });
    const revRow = await disposableDb.ownerQuery<{ revision: number }>(
      `SELECT revision FROM public.service WHERE singleton = true`,
    );
    expect(revRow.rows[0]?.revision).toBe(2);
    messages = await getMessages();
    expect(messages.map((m) => m.topic)).toEqual(["coffee:host", "coffee:menu"]);
    expect(JSON.stringify(messages)).not.toContain("espresso");

    // Multi-item order checkout emits once to coffee:host and once to coffee:order:<id>
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    const placed = await submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      submissionKey: "sub_e6_signals_multi_0001",
      pickupName: "ValentinaSecretName",
      items: [
        { recipeKey: "latte", customization: { sweetness: "low", ice: "none", extraShot: false } },
        { recipeKey: "cold_brew", customization: { sweetness: "none", ice: "normal", extraShot: false } },
      ],
    });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const orderTopic = `coffee:order:${placed.order.id}`;

    messages = await getMessages();
    expect(messages.map((m) => m.topic)).toEqual(["coffee:host", orderTopic]);
    const serialized = JSON.stringify(messages.map((m) => m.payload));
    expect(serialized).not.toContain("ValentinaSecretName");
    expect(serialized).not.toContain("latte");
    expect(serialized).not.toContain("cold_brew");
    expect(serialized).not.toContain(placed.order.id);
    expect(serialized).not.toContain("received");
    expect(serialized).not.toContain(placed.orderToken);

    // Idempotent retry emits zero additional signals
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    const retry = await submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      submissionKey: "sub_e6_signals_multi_0001",
      pickupName: "ValentinaSecretName",
      items: [
        { recipeKey: "latte", customization: { sweetness: "low", ice: "none", extraShot: false } },
        { recipeKey: "cold_brew", customization: { sweetness: "none", ice: "normal", extraShot: false } },
      ],
    });
    expect(retry.ok).toBe(true);
    expect(await getMessages()).toHaveLength(0);

    // Host transition and guest cancel emit to coffee:host and coffee:order:<id>
    await transitionHostOrderItem(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      orderId: placed.order.id,
      itemId: placed.order.items[0]!.id,
      expectedFromStatus: "received",
      toStatus: "preparing",
    });
    expect((await getMessages()).map((m) => m.topic)).toEqual(["coffee:host", orderTopic]);

    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    await cancelGuestOrderItem(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      orderId: placed.order.id,
      itemId: placed.order.items[1]!.id,
      orderToken: placed.orderToken,
    });
    expect((await getMessages()).map((m) => m.topic)).toEqual(["coffee:host", orderTopic]);

    // After 24h expiry, host transition emits to coffee:host ONLY and stops publishing to order topic
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    await disposableDb.advanceClockMs(24 * 60 * 60 * 1000);
    await transitionHostOrderItem(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      orderId: placed.order.id,
      itemId: placed.order.items[0]!.id,
      expectedFromStatus: "preparing",
      toStatus: "ready",
    });
    expect((await getMessages()).map((m) => m.topic)).toEqual(["coffee:host"]);

    // Revoked order also stops publishing to order topic while updating host
    await disposableDb.setClock(t0);
    const second = await submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      submissionKey: "sub_e6_signals_revoked_0002",
      pickupName: "Mateo",
      items: [{ recipeKey: "latte", customization: { sweetness: "none", ice: "none", extraShot: false } }],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    await disposableDb.ownerQuery(
      `UPDATE public.order_access SET revoked_at = public.effective_now() WHERE order_id = $1`,
      [second.order.id],
    );
    await disposableDb.ownerQuery(`DELETE FROM realtime.messages`);
    await transitionHostOrderItem(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      orderId: second.order.id,
      itemId: second.order.items[0]!.id,
      expectedFromStatus: "received",
      toStatus: "preparing",
    });
    expect((await getMessages()).map((m) => m.topic)).toEqual(["coffee:host"]);
  });

  it("signs scoped ES256 credentials capped at 5m and guest order deadlines without leaking private data", async () => {
    const keys = generateDisposableRealtimeKeyPair();
    expect(readRealtimeSigningConfig({})).toBeNull();
    expect(() =>
      readRealtimeSigningConfig({ REALTIME_SIGNING_PRIVATE_KEY_JWK: "{not-json" }),
    ).toThrow(/REALTIME_SIGNING_PRIVATE_KEY_JWK/);
    expect(() =>
      readRealtimeSigningConfig({ REALTIME_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(keys.publicJwk) }),
    ).toThrow(/private/i);

    const signingConfig = readRealtimeSigningConfig({
      REALTIME_SIGNING_PRIVATE_KEY_JWK: keys.privateKeyJwkJson,
    });
    expect(signingConfig).not.toBeNull();
    if (!signingConfig) return;

    const t0 = new Date("2026-12-21T18:00:00.000Z");
    const menuCred = issueMenuRealtimeCredential(signingConfig, { now: t0 });
    expect(menuCred.ok).toBe(true);
    expect(menuCred.topic).toBe("coffee:menu");
    expect(menuCred.expiresAt).toBe(new Date(t0.getTime() + 300_000).toISOString());
    const menuJwt = decodeAndVerifyEs256(menuCred.token, keys.publicJwk);
    expect(menuJwt.payload).toEqual({
      role: "coffee_realtime",
      coffee_topic: "coffee:menu",
      coffee_scope: "receive",
      iat: Math.floor(t0.getTime() / 1000),
      exp: Math.floor(t0.getTime() / 1000) + 300,
    });

    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: t0,
    });

    const wrongHost = await issueHostRealtimeCredential(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      signingConfig,
      WRONG_HOST_SESSION,
      { now: t0 },
    );
    expect(wrongHost).toEqual({ ok: false, code: "HOST_UNAUTHORIZED" });

    const hostCred = await issueHostRealtimeCredential(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      signingConfig,
      VALID_HOST_SESSION,
      { now: t0 },
    );
    expect(hostCred.ok).toBe(true);
    if (!hostCred.ok) return;
    expect(hostCred.topic).toBe("coffee:host");
    const hostJwt = decodeAndVerifyEs256(hostCred.token, keys.publicJwk);
    expect(hostJwt.payload.coffee_topic).toBe("coffee:host");
    expect(hostJwt.payload.role).toBe("coffee_realtime");
    expect(hostJwt.payload.coffee_scope).toBe("receive");
    expect(JSON.stringify(hostJwt.payload)).not.toContain(SYNTHETIC_HOST_CONFIG.authorizedHostEmail);

    await setServiceAcceptingOrders(disposableDb.adminDb, SYNTHETIC_HOST_CONFIG, VALID_HOST_SESSION, {
      acceptingOrders: true,
    });
    const placed = await submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
      submissionKey: "sub_e6_cred_deadline_0001",
      pickupName: "SecretGuestName",
      items: [{ recipeKey: "latte", customization: { sweetness: "none", ice: "none", extraShot: false } }],
    });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;

    // Wrong token denied
    expect(
      await issueGuestOrderRealtimeCredential(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, signingConfig, {
        orderId: placed.order.id,
        orderToken: "wrong-token",
      }),
    ).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });

    // Near deadline (120s remaining): exp is capped at the original 24h order deadline
    const deadlineMs = Date.parse(placed.order.expiresAt);
    await disposableDb.setClock(new Date(deadlineMs - 120_000));
    const capped = await issueGuestOrderRealtimeCredential(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, signingConfig, {
      orderId: placed.order.id,
      orderToken: placed.orderToken,
    });
    expect(capped.ok).toBe(true);
    if (!capped.ok) return;
    expect(capped.topic).toBe(`coffee:order:${placed.order.id}`);
    expect(capped.expiresAt).toBe(new Date(deadlineMs).toISOString());
    const cappedJwt = decodeAndVerifyEs256(capped.token, keys.publicJwk);
    expect(cappedJwt.payload.exp).toBe(Math.floor(deadlineMs / 1000));
    expect(JSON.stringify(cappedJwt.payload)).not.toContain("SecretGuestName");
    expect(JSON.stringify(cappedJwt.payload)).not.toContain(placed.orderToken);

    // At exact deadline: denied
    await disposableDb.setClock(new Date(deadlineMs));
    expect(
      await issueGuestOrderRealtimeCredential(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, signingConfig, {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
      }),
    ).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });

    // Revoked before deadline: denied
    await disposableDb.setClock(t0);
    await disposableDb.ownerQuery(
      `UPDATE public.order_access SET revoked_at = public.effective_now() WHERE order_id = $1`,
      [placed.order.id],
    );
    expect(
      await issueGuestOrderRealtimeCredential(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, signingConfig, {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
      }),
    ).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });
  });
});
