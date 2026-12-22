import type { NextRequest } from "next/server";
import { serveAdminRealtime } from "../../../../lib/admin-operations";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return serveAdminRealtime(request);
}
