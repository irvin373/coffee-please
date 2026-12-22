import type { NextRequest } from "next/server";
import { issueGuestMenuRealtime } from "../../../../../lib/guest-http";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return issueGuestMenuRealtime(request);
}
