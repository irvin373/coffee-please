import type { NextRequest } from "next/server";
import { finishAdminLogout } from "../../../lib/admin-auth";

export async function POST(request: NextRequest) {
  return finishAdminLogout(request);
}
