import type { NextRequest } from "next/server";
import { serveAdminReporting } from "../../../../lib/admin-operations";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return serveAdminReporting(request);
}
