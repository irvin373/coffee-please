import type { NextRequest } from "next/server";
import { finishAdminLogin } from "../../../lib/admin-auth";

export async function GET(request: NextRequest) {
  return finishAdminLogin(request);
}
