import { respond, toPublicCall, toPublicOrder } from "@/lib/api";
import { getDb } from "@/lib/db";
import { getOrder, listCalls } from "@/lib/orders";

export async function GET(_request: Request, { params }: { params: Promise<{ order_no: string }> }) {
  return respond(async () => {
    const { order_no } = await params;
    const order = getOrder(getDb(), order_no);
    return Response.json({ order: toPublicOrder(order), calls: listCalls(getDb(), order_no).map(toPublicCall) });
  });
}
