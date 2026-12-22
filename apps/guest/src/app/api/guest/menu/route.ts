import { readGuestMenuSnapshot } from "../../../../lib/guest-http";

export const dynamic = "force-dynamic";

export function GET() {
  return readGuestMenuSnapshot();
}
