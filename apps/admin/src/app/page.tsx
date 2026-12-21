import { APP_TIMEZONE, DRINK_KEYS } from "@coffee-please/domain";
import { getBoundaryStatus, readPublicBrowserConfig } from "@coffee-please/server";
import { AdminShell } from "../components/admin-shell";

export const dynamic = "force-dynamic";

export default async function AdminHomePage({
  searchParams,
}: {
  searchParams: Promise<{ auth?: string | string[] }>;
}) {
  const boundary = getBoundaryStatus("admin", process.env);
  const auth = readPublicBrowserConfig(process.env);
  const { auth: authResult } = await searchParams;

  return (
    <AdminShell
      serviceStatus="closed"
      drinkCount={DRINK_KEYS.length}
      timezone={APP_TIMEZONE}
      serverConfigured={Boolean(boundary.configured && auth.supabaseUrl && auth.supabasePublishableKey)}
      authDenied={authResult === "denied"}
    />
  );
}
