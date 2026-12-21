import { APP_TIMEZONE, DRINK_KEYS } from "@coffee-please/domain";
import { getBoundaryStatus } from "@coffee-please/server";
import { AdminShell } from "../components/admin-shell";

export const dynamic = "force-dynamic";

export default function AdminHomePage() {
  const boundary = getBoundaryStatus("admin", process.env);

  return (
    <AdminShell
      serviceStatus="closed"
      drinkCount={DRINK_KEYS.length}
      timezone={APP_TIMEZONE}
      serverConfigured={boundary.configured}
    />
  );
}
