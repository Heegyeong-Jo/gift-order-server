import { respond, toPublicOrder } from "@/lib/api";
import { getDb } from "@/lib/db";
import { recheckOrder } from "@/lib/orders";

export async function POST(_request: Request, { params }: { params: Promise<{ order_no: string }> }) {
  return respond(async () => {
    const { order_no } = await params;
    return Response.json({ order: toPublicOrder(await recheckOrder(getDb(), order_no)) });
  });
}
