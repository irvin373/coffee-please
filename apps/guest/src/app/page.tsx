import { DRINK_KEYS } from "@coffee-please/domain";
import { getBoundaryStatus } from "@coffee-please/server";
import { GuestShell } from "../components/guest-shell";

export const dynamic = "force-dynamic";

export default function GuestHomePage() {
  // Server-only boundary check stays strictly on the server; no env values reach the client.
  getBoundaryStatus("guest", process.env);

  return <GuestShell serviceStatus="closed" drinkCount={DRINK_KEYS.length} />;
}
