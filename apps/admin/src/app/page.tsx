import { APP_TIMEZONE, DRINK_KEYS } from "@coffee-please/domain";
import {
  getBoundaryStatus,
  readPublicBrowserConfig,
  readRealtimeSigningConfig,
} from "@coffee-please/server";
import { AdminShell } from "../components/admin-shell";

export const dynamic = "force-dynamic";

function readAdminRealtimePublicConfig() {
  try {
    const auth = readPublicBrowserConfig(process.env);
    const signing = readRealtimeSigningConfig(process.env);
    if (!auth.supabaseUrl || !auth.supabasePublishableKey || !signing) {
      return undefined;
    }
    return {
      supabaseUrl: auth.supabaseUrl,
      supabasePublishableKey: auth.supabasePublishableKey,
    };
  } catch {
    return undefined;
  }
}

function readAdminPublicAuthConfig() {
  try {
    const auth = readPublicBrowserConfig(process.env);
    if (!auth.supabaseUrl || !auth.supabasePublishableKey) {
      return null;
    }
    return auth;
  } catch {
    return null;
  }
}

export default async function AdminHomePage({
  searchParams,
}: {
  searchParams: Promise<{ auth?: string | string[] }>;
}) {
  const boundary = getBoundaryStatus("admin", process.env);
  const auth = boundary.configured ? readAdminPublicAuthConfig() : null;
  const { auth: authResult } = await searchParams;
  const serverConfigured = Boolean(boundary.configured && auth);

  return (
    <AdminShell
      serviceStatus="closed"
      drinkCount={DRINK_KEYS.length}
      timezone={APP_TIMEZONE}
      serverConfigured={serverConfigured}
      authDenied={authResult === "denied"}
      realtimeConfig={serverConfigured ? readAdminRealtimePublicConfig() : undefined}
    />
  );
}
