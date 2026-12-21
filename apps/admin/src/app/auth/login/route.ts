import type { NextRequest } from "next/server";
import { startAdminLogin } from "../../../lib/admin-auth";

export async function POST(request: NextRequest) {
  return startAdminLogin(request);
}
