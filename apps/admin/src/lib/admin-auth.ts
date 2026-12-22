import {
  readAdminServerConfig,
  readPublicBrowserConfig,
  verifyAuthorizedHostIdentity,
  type HostAuthSession,
} from "@coffee-please/server";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import type { AuthError, SupabaseClient, User } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { readAdminOrigin } from "./admin-origin";

const COOKIE_NAME = "coffee-please-admin-auth";
const VERIFIER_LIFETIME_SECONDS = 600;
const STALE_SESSION_CODES = new Set([
  "bad_jwt", "invalid_jwt", "no_authorization", "session_not_found", "session_expired",
  "refresh_token_not_found", "refresh_token_already_used", "user_not_found", "user_banned",
]);

type AdminHostResult =
  | { status: "authenticated"; session: HostAuthSession }
  | { status: "unauthorized" }
  | { status: "unavailable" };

function readAuthConfig() {
  try {
    const { appOrigin, authorizedHostEmail } = readAdminServerConfig(process.env);
    const { supabaseUrl, supabasePublishableKey } = readPublicBrowserConfig(process.env);
    if (!supabaseUrl || !supabasePublishableKey) return null;
    const origin = readAdminOrigin(appOrigin, process.env);
    const secure = origin.protocol === "https:";
    return {
      origin, authorizedHostEmail, supabaseUrl, supabasePublishableKey, secure,
      cookieName: secure ? `__Host-${COOKIE_NAME}` : COOKIE_NAME,
    };
  } catch {
    return null;
  }
}

type AuthConfig = NonNullable<ReturnType<typeof readAuthConfig>>;

function noStore(response: NextResponse) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

function redirect(response: NextResponse, url: URL | string) {
  response.headers.set("Location", url.toString());
  return response;
}

function isStorageCookie(name: string, key: string) {
  return name === key || (
    name.startsWith(`${key}.`) && /^\d+$/.test(name.slice(key.length + 1))
  );
}

function adminCookieJar(request: NextRequest, response: NextResponse, config: AuthConfig) {
  const { cookieName, secure } = config;
  const verifierKey = `${cookieName}-code-verifier`;
  const cookieOptions = { path: "/", httpOnly: true, secure, sameSite: "lax" } as const;
  const tracks = (name: string) =>
    isStorageCookie(name, cookieName) || isStorageCookie(name, verifierKey);

  function write(name: string, value: string, options: CookieOptions) {
    const { expires } = options;
    const maxAge = isStorageCookie(name, verifierKey)
      ? Math.min(options.maxAge ?? VERIFIER_LIFETIME_SECONDS, VERIFIER_LIFETIME_SECONDS)
      : options.maxAge;
    if (value === "" || (maxAge !== undefined && maxAge <= 0)) {
      request.cookies.delete(name);
    } else {
      request.cookies.set(name, value);
    }
    // Project only lifetime attributes from the SDK; never forward Domain.
    response.cookies.set(name, value, { ...cookieOptions, maxAge, expires });
  }

  return {
    hasVerifier: () => request.cookies.getAll().some(({ name, value }) =>
      isStorageCookie(name, verifierKey) && value !== "",
    ),
    createClient: () => createServerClient(config.supabaseUrl, config.supabasePublishableKey, {
      cookieOptions: { name: cookieName, ...cookieOptions },
      cookies: {
        getAll: () => request.cookies.getAll().filter(({ name }) => tracks(name)),
        setAll: (updates) => {
          for (const { name, value, options } of updates) {
            if (tracks(name)) write(name, value, options);
          }
        },
      },
    }),
    clear() {
      const names = new Set(
        [...request.cookies.getAll(), ...response.cookies.getAll()]
          .map(({ name }) => name)
          .filter(tracks),
      );
      for (const name of names) write(name, "", { maxAge: 0 });
    },
  };
}

function googleHostSession(user: User | null): HostAuthSession | null {
  if (!user?.id || user.is_anonymous || user.role !== "authenticated" ||
      user.app_metadata?.provider !== "google" || !user.email_confirmed_at || !user.email) {
    return null;
  }

  const email = user.email.trim().toLowerCase();
  // Use the server-returned provider identity, not editable user_metadata.
  const googleIdentity = user.identities?.find((identity) =>
    identity.provider === "google" && identity.user_id === user.id &&
    identity.identity_data?.email_verified === true &&
    typeof identity.identity_data.email === "string" &&
    identity.identity_data.email.trim().toLowerCase() === email,
  );
  if (!googleIdentity) return null;

  return { role: "authenticated", email, emailVerified: true, provider: "google", subject: user.id };
}

function isStaleSession(error: AuthError) {
  return error.name === "AuthSessionMissingError" || error.status === 401 ||
    error.status === 403 || (error.code !== undefined && STALE_SESSION_CODES.has(error.code));
}

async function verifyHost(client: SupabaseClient, config: AuthConfig): Promise<AdminHostResult> {
  try {
    // Auth makes a user request to Supabase; do not trust getSession's cookie payload.
    const { data, error } = await client.auth.getUser();
    if (error) return { status: isStaleSession(error) ? "unauthorized" : "unavailable" };
    const session = googleHostSession(data.user);
    if (!session || !verifyAuthorizedHostIdentity(session, config).authorized) {
      return { status: "unauthorized" };
    }
    return { status: "authenticated", session };
  } catch {
    return { status: "unavailable" };
  }
}

export async function readAdminHost(request: NextRequest, response: NextResponse): Promise<AdminHostResult> {
  noStore(response);
  const config = readAuthConfig();
  if (!config) return { status: "unavailable" };
  const jar = adminCookieJar(request, response, config);
  try {
    const result = await verifyHost(jar.createClient(), config);
    if (result.status === "unauthorized") jar.clear();
    return result;
  } catch {
    return { status: "unavailable" };
  }
}

function prepareAuthRoute(request: NextRequest, verifyOrigin = true) {
  const config = readAuthConfig();
  if (!config) {
    return { ready: false, response: noStore(new NextResponse(null, { status: 503 })) } as const;
  }
  if (verifyOrigin && request.headers.get("origin") !== config.origin.origin) {
    return { ready: false, response: noStore(new NextResponse(null, { status: 403 })) } as const;
  }

  const response = noStore(new NextResponse(null, { status: 303 }));
  return { ready: true, config, response, jar: adminCookieJar(request, response, config) } as const;
}

export async function startAdminLogin(request: NextRequest) {
  const route = prepareAuthRoute(request);
  if (!route.ready) return route.response;
  const { config, response, jar } = route;
  try {
    const { data, error } = await jar.createClient().auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: new URL("/auth/callback", config.origin).href,
        skipBrowserRedirect: true,
      },
    });
    if (!error && data.url) return redirect(response, data.url);
  } catch {
    // Never reflect SDK error details or accept a redirect from input.
  }
  jar.clear();
  return redirect(response, new URL("/?auth=denied", config.origin));
}

export async function finishAdminLogin(request: NextRequest) {
  const route = prepareAuthRoute(request, false);
  if (!route.ready) return route.response;
  const { config, response, jar } = route;
  const denied = () => redirect(response, new URL("/?auth=denied", config.origin));
  // A navigation without a pending sign-in must not discard an existing session.
  if (!jar.hasVerifier()) return denied();

  const codes = request.nextUrl.searchParams.getAll("code");
  if (codes.length === 1 && codes[0] && !request.nextUrl.searchParams.has("error")) {
    try {
      const client = jar.createClient();
      const { error } = await client.auth.exchangeCodeForSession(codes[0]);
      if (!error && (await verifyHost(client, config)).status === "authenticated") {
        return redirect(response, new URL("/", config.origin));
      }
    } catch {
      // Any failed exchange or verification denies the callback.
    }
  }
  jar.clear();
  return denied();
}

export async function finishAdminLogout(request: NextRequest) {
  const route = prepareAuthRoute(request);
  if (!route.ready) return route.response;
  const { config, response, jar } = route;
  try {
    await jar.createClient().auth.signOut({ scope: "local" });
  } catch {
    // Still drop the local browser session if Supabase cannot be reached.
  }
  jar.clear();
  return redirect(response, new URL("/", config.origin));
}
