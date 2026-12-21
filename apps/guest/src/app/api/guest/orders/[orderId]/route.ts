import type { NextRequest } from "next/server";
import { trackGuestOrder } from "../../../../../lib/guest-http";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> },
) {
  return trackGuestOrder(request, (await params).orderId);
}
