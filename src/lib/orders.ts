// 주문 처리 규칙. 상태 흐름은 docs/design.md에 정리되어 있다.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { requestIssue, type VendorResult } from "./vendor-client.ts";

export type OrderStatus =
  | "ISSUING"
  | "UNKNOWN"
  | "ISSUED"
  | "FAILED"
  | "CANCELING"
  | "CANCELED"
  | "MANUAL_REVIEW";

export type Order = {
  order_no: string;
  idempotency_key: string;
  product_code: string;
  phone: string;
  amount: number;
  status: OrderStatus;
  issue_id: string | null;
  pin: string | null;
  last_error: string | null;
  check_count: number;
  next_check_at: number | null;
  created_at: number;
  updated_at: number;
};

export type OrderInput = { product_code: string; phone: string; amount: number };

/** 고객이나 관리자에게 그대로 보여 줄 수 있는 오류 */
export class OrderError extends Error {
  httpStatus: number;
  constructor(httpStatus: number, message: string) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

// 응답을 기다리는 시간(5초)보다 넉넉하게 길어야 처리 중인 주문을 건드리지 않는다.
const IN_FLIGHT_MS = 30_000;
const FIRST_CHECK_MS = 5_000;

export function getOrder(db: DatabaseSync, orderNo: string): Order {
  const order = db.prepare("SELECT * FROM orders WHERE order_no = ?").get(orderNo) as Order | undefined;
  if (!order) throw new OrderError(404, "주문을 찾을 수 없습니다.");
  return order;
}

/**
 * 현재 상태가 from일 때만 바꾼다. 바꿨으면 true.
 * 두 곳에서 동시에 처리해도 먼저 바꾼 쪽만 반영된다.
 */
function transition(
  db: DatabaseSync,
  orderNo: string,
  from: OrderStatus,
  to: OrderStatus,
  fields: Partial<Pick<Order, "issue_id" | "pin" | "last_error" | "check_count" | "next_check_at">> = {},
): boolean {
  const values = { last_error: null, next_check_at: null, ...fields };
  const columns = Object.keys(values).map((name) => `, ${name} = ?`).join("");
  const { changes } = db
    .prepare(`UPDATE orders SET status = ?, updated_at = ?${columns} WHERE order_no = ? AND status = ?`)
    .run(to, Date.now(), ...Object.values(values), orderNo, from);
  return changes === 1;
}

function newOrderNo(): string {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }).replaceAll("-", "");
  return `A${today}${randomBytes(5).toString("hex").toUpperCase()}`;
}

export function parseOrderInput(body: unknown): OrderInput {
  const { product_code, phone, amount } = (body ?? {}) as Record<string, unknown>;
  if (typeof product_code !== "string" || !/^[\w-]{1,50}$/.test(product_code)) {
    throw new OrderError(400, "상품 코드를 확인해 주세요.");
  }
  const digits = typeof phone === "string" ? phone.replaceAll("-", "") : "";
  if (!/^01\d{8,9}$/.test(digits)) throw new OrderError(400, "휴대폰 번호를 확인해 주세요.");
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new OrderError(400, "금액을 확인해 주세요.");
  }
  return { product_code, phone: digits, amount };
}

/** 주문을 만들고 발송한다. 같은 키로 다시 들어오면 발송하지 않고 기존 주문을 돌려준다. */
export async function createOrder(
  db: DatabaseSync,
  key: string,
  input: OrderInput,
): Promise<{ order: Order; created: boolean }> {
  const orderNo = newOrderNo();
  const now = Date.now();
  const { changes } = db
    .prepare(
      `INSERT INTO orders
         (order_no, idempotency_key, product_code, phone, amount, status, next_check_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ISSUING', ?, ?, ?)
       ON CONFLICT (idempotency_key) DO NOTHING`,
    )
    .run(orderNo, key, input.product_code, input.phone, input.amount, now + IN_FLIGHT_MS, now, now);

  if (changes === 0) {
    const order = db.prepare("SELECT * FROM orders WHERE idempotency_key = ?").get(key) as Order;
    if (
      order.product_code !== input.product_code ||
      order.phone !== input.phone ||
      order.amount !== input.amount
    ) {
      throw new OrderError(409, "같은 Idempotency-Key로 다른 내용의 주문이 이미 있습니다.");
    }
    return { order, created: false };
  }

  applyIssueResult(db, orderNo, "ISSUING", await requestIssue(db, { order_no: orderNo, ...input }));
  return { order: getOrder(db, orderNo), created: true };
}

/** 발송 요청이나 조회 결과를 주문에 반영한다. */
function applyIssueResult(
  db: DatabaseSync,
  orderNo: string,
  from: "ISSUING" | "UNKNOWN",
  result: VendorResult,
): void {
  if (result.kind === "OK" && result.vendorStatus !== "CANCELED") {
    transition(db, orderNo, from, "ISSUED", { issue_id: result.issueId, pin: result.pin });
  } else if (result.kind === "REJECTED" && result.code !== "E301") {
    transition(db, orderNo, from, "FAILED", { last_error: `${result.code} ${result.message}` });
  } else if (from === "ISSUING") {
    transition(db, orderNo, from, "UNKNOWN", {
      last_error: result.kind === "UNCLEAR" ? result.reason : `예상하지 못한 응답: ${result.kind}`,
      next_check_at: Date.now() + FIRST_CHECK_MS,
    });
  }
}
