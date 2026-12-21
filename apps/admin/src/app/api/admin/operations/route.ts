import type { NextRequest } from "next/server";
import { serveAdminOperations } from "../../../../lib/admin-operations";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return serveAdminOperations(request);
}

export function POST(request: NextRequest) {
  return serveAdminOperations(request);
}
