import type { NextRequest } from "next/server";
import { issueGuestOrderRealtime } from "../../../../../../lib/guest-http";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> },
) {
  return issueGuestOrderRealtime(request, (await params).orderId);
}
