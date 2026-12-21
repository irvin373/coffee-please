import type { NextRequest } from "next/server";
import { prepareGuestCheckout } from "../../../../../../lib/guest-http";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ attemptId: string }> },
) {
  return prepareGuestCheckout(request, (await params).attemptId);
}
