import type { NextRequest } from "next/server";
import { submitGuestCheckout } from "../../../../../lib/guest-http";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ attemptId: string }> },
) {
  return submitGuestCheckout(request, (await params).attemptId);
}
