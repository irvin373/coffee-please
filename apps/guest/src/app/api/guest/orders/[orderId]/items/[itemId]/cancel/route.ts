import type { NextRequest } from "next/server";
import { cancelGuestItem } from "../../../../../../../../lib/guest-http";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string; itemId: string }> },
) {
  const { orderId, itemId } = await params;
  return cancelGuestItem(request, orderId, itemId);
}
