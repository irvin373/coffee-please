import { DRINK_KEYS } from "@coffee-please/domain";
import { getBoundaryStatus } from "@coffee-please/server";
import { GuestShell } from "../components/guest-shell";

export const dynamic = "force-dynamic";

export default function GuestHomePage() {
  // Server-only boundary check stays strictly on the server; no env values reach the client.
  getBoundaryStatus("guest", process.env);

  // Local E2 menu fixture (service open, all 12 recipes available locally before E3 storage).
  return <GuestShell serviceStatus="open" drinkCount={DRINK_KEYS.length} />;
}
