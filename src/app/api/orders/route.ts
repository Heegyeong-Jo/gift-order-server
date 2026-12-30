import { respond, toPublicOrder } from "@/lib/api";
import { getDb } from "@/lib/db";
import { createOrder, listOrders, OrderError, parseOrderInput } from "@/lib/orders";

export async function GET(request: Request) {
  return respond(() => {
    const query = new URL(request.url).searchParams;
    const result = listOrders(getDb(), Number(query.get("page") ?? 1), Number(query.get("size") ?? 10));
    return Response.json({ ...result, orders: result.orders.map(toPublicOrder) });
  });
}

export async function POST(request: Request) {
  return respond(async () => {
    const key = request.headers.get("Idempotency-Key")?.trim();
    if (!key || key.length > 100) throw new OrderError(400, "Idempotency-Key 헤더가 필요합니다.");
    const input = parseOrderInput(await request.json().catch(() => null));

    const { order, created } = await createOrder(getDb(), key, input);
    // 아직 결과를 모르면 202(접수됨)로 답한다.
    const pending = order.status === "ISSUING" || order.status === "UNKNOWN";
    return Response.json({ order: toPublicOrder(order) }, { status: pending ? 202 : created ? 201 : 200 });
  });
}
