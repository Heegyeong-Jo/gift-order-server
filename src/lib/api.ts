import { type ApiCall, type Order, OrderError } from "./orders.ts";

// PIN은 현금과 같고 전화번호는 개인정보라서, DB에는 원문을 두고 밖으로는 가려서 내보낸다.
export function maskPin(text: string): string {
  return text.replace(/\b(\d{4})-\d{4}-\d{4}\b/g, "$1-****-****");
}

export function maskPhone(text: string): string {
  return text.replace(/\b(01\d)\d{4,5}(\d{3})\b/g, "$1*****$2");
}

export function toPublicOrder(order: Order) {
  const { order_no, product_code, phone, amount, status, issue_id, pin, last_error } = order;
  const { check_count, next_check_at, created_at, updated_at } = order;
  return {
    order_no,
    product_code,
    phone: maskPhone(phone),
    amount,
    status,
    issue_id,
    pin: pin && maskPin(pin),
    last_error,
    check_count,
    next_check_at,
    created_at,
    updated_at,
  };
}

export type PublicOrder = ReturnType<typeof toPublicOrder>;

export function toPublicCall(call: ApiCall): ApiCall {
  const mask = (text: string | null) => text && maskPhone(maskPin(text));
  return { ...call, request_body: mask(call.request_body), response_body: mask(call.response_body) };
}

/** OrderError는 정해진 상태 코드로, 나머지는 내용을 숨기고 500으로 응답한다. */
export async function respond(work: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof OrderError) {
      return Response.json({ error: error.message }, { status: error.httpStatus });
    }
    console.error(error);
    return Response.json({ error: "서버 오류가 발생했습니다." }, { status: 500 });
  }
}
