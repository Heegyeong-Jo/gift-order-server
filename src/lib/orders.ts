// 주문 처리 규칙. 상태 흐름은 docs/design.md에 정리되어 있다.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lookupIssue, requestIssue, type VendorResult } from "./vendor-client.ts";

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
const MAX_CHECK_MS = 10 * 60_000;
const MAX_CHECKS = 8;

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

/** 확인할 시각이 된 주문. 서버가 꺼져서 ISSUING에 멈춘 주문도 여기에 걸린다. */
export function findDueOrders(db: DatabaseSync, now = Date.now(), limit = 20): Order[] {
  return db
    .prepare(
      `SELECT * FROM orders
       WHERE status IN ('ISSUING', 'UNKNOWN') AND next_check_at <= ?
       ORDER BY next_check_at LIMIT ?`,
    )
    .all(now, limit) as Order[];
}

/** 결과를 모르는 주문을 발송사에 조회해서 확정한다. */
export async function checkOrder(db: DatabaseSync, order: Order): Promise<void> {
  // 확인할 주문을 먼저 차지한다. 다른 곳에서 이미 가져갔으면 check_count가 달라져 changes가 0이 된다.
  const { changes } = db
    .prepare(
      `UPDATE orders SET status = 'UNKNOWN', check_count = check_count + 1, next_check_at = ?, updated_at = ?
       WHERE order_no = ? AND status = ? AND check_count = ?`,
    )
    .run(Date.now() + IN_FLIGHT_MS, Date.now(), order.order_no, order.status, order.check_count);
  if (changes === 0) return;

  await resolveIssue(db, order);
  scheduleNextCheck(db, order.order_no);
}

async function resolveIssue(db: DatabaseSync, order: Order): Promise<void> {
  const { order_no, product_code, phone, amount } = order;
  let result = await lookupIssue(db, order_no);
  if (result.kind === "NOT_FOUND") {
    // 발송 기록이 없으면 같은 order_no로 다시 요청한다.
    // 처음 요청이 뒤늦게 처리되더라도 번호가 같아서 두 번 발송되지 않는다.
    result = await requestIssue(db, { order_no, product_code, phone, amount });
  }
  applyIssueResult(db, order_no, "UNKNOWN", result);
}

/** 아직 확정되지 않았으면 간격을 두 배씩 늘려 다시 확인하고, 횟수를 넘기면 사람에게 넘긴다. */
function scheduleNextCheck(db: DatabaseSync, orderNo: string): void {
  const order = getOrder(db, orderNo);
  if (order.status !== "UNKNOWN") return;
  if (order.check_count >= MAX_CHECKS) {
    transition(db, orderNo, order.status, "MANUAL_REVIEW", {
      last_error: `${MAX_CHECKS}번 확인했지만 결과를 알 수 없음`,
    });
    return;
  }
  const delay = Math.min(FIRST_CHECK_MS * 2 ** order.check_count, MAX_CHECK_MS);
  transition(db, orderNo, order.status, order.status, {
    last_error: order.last_error,
    next_check_at: Date.now() + delay,
  });
}

/** 관리자가 직접 다시 확인한다. 확인 횟수는 처음부터 다시 센다. */
export async function recheckOrder(db: DatabaseSync, orderNo: string): Promise<Order> {
  const order = getOrder(db, orderNo);
  if (order.status !== "UNKNOWN" && order.status !== "MANUAL_REVIEW") {
    throw new OrderError(409, `${order.status} 상태는 다시 확인할 필요가 없습니다.`);
  }
  transition(db, orderNo, order.status, "UNKNOWN", {
    last_error: order.last_error,
    check_count: 0,
    next_check_at: Date.now(),
  });
  await checkOrder(db, getOrder(db, orderNo));
  return getOrder(db, orderNo);
}
