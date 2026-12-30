// 주문 처리 규칙. 상태 흐름은 docs/design.md에 정리되어 있다.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lookupIssue, requestCancel, requestIssue, type VendorResult } from "./vendor-client.ts";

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
  const order = getOrder(db, orderNo);
  if (order.status === "UNKNOWN") logWaiting(order, "발송 결과를 모름");
  return { order, created: true };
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
       WHERE status IN ('ISSUING', 'UNKNOWN', 'CANCELING') AND next_check_at <= ?
       ORDER BY next_check_at LIMIT ?`,
    )
    .all(now, limit) as Order[];
}

/** 결과를 모르는 주문을 발송사에 조회해서 확정한다. */
export async function checkOrder(db: DatabaseSync, order: Order): Promise<void> {
  const status = order.status === "CANCELING" ? "CANCELING" : "UNKNOWN";
  // 확인할 주문을 먼저 차지한다. 다른 곳에서 이미 가져갔으면 check_count가 달라져 changes가 0이 된다.
  const { changes } = db
    .prepare(
      `UPDATE orders SET status = ?, check_count = check_count + 1, next_check_at = ?, updated_at = ?
       WHERE order_no = ? AND status = ? AND check_count = ?`,
    )
    .run(status, Date.now() + IN_FLIGHT_MS, Date.now(), order.order_no, order.status, order.check_count);
  if (changes === 0) return;

  if (status === "CANCELING") await resolveCancel(db, order.order_no);
  else await resolveIssue(db, order);
  scheduleNextCheck(db, order.order_no);

  const checked = getOrder(db, order.order_no);
  const label = `${order.check_count + 1}번째 확인`;
  if (checked.status === "UNKNOWN" || checked.status === "CANCELING") logWaiting(checked, `${label}, 아직 모름`);
  else console.log(`[확정] ${checked.order_no} ${label} → ${checked.status}`);
}

function logWaiting(order: Order, message: string): void {
  const seconds = Math.round((order.next_check_at! - Date.now()) / 1000);
  console.log(`[확인 대기] ${order.order_no} ${order.status}: ${message}. ${seconds}초 뒤 다시 확인`);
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
  if (order.status !== "UNKNOWN" && order.status !== "CANCELING") return;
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
  if (!["UNKNOWN", "CANCELING", "MANUAL_REVIEW"].includes(order.status)) {
    throw new OrderError(409, `${order.status} 상태는 다시 확인할 필요가 없습니다.`);
  }
  // issue_id가 있으면 발송된 뒤 취소하다가 멈춘 주문이다.
  transition(db, orderNo, order.status, order.issue_id ? "CANCELING" : "UNKNOWN", {
    last_error: order.last_error,
    check_count: 0,
    next_check_at: Date.now(),
  });
  await checkOrder(db, getOrder(db, orderNo));
  return getOrder(db, orderNo);
}

/** 발송사 취소가 성공했을 때만 결제를 취소한다. */
export async function cancelOrder(db: DatabaseSync, orderNo: string): Promise<Order> {
  const order = getOrder(db, orderNo);
  // 취소 버튼을 두 번 눌러도 오류 대신 현재 상태를 돌려준다.
  if (order.status === "CANCELING" || order.status === "CANCELED") return order;
  if (order.status !== "ISSUED") {
    throw new OrderError(409, `${order.status} 상태에서는 취소할 수 없습니다.`);
  }

  const started = transition(db, orderNo, "ISSUED", "CANCELING", {
    check_count: 0,
    next_check_at: Date.now() + IN_FLIGHT_MS,
  });
  if (started) {
    applyCancelResult(db, orderNo, await requestCancel(db, orderNo));
    scheduleNextCheck(db, orderNo);
    const current = getOrder(db, orderNo);
    if (current.status === "CANCELING") logWaiting(current, "취소 결과를 모름");
  }
  return getOrder(db, orderNo);
}

async function resolveCancel(db: DatabaseSync, orderNo: string): Promise<void> {
  const result = await lookupIssue(db, orderNo);
  if (result.kind !== "OK") {
    applyCancelResult(db, orderNo, result);
  } else if (result.vendorStatus === "CANCELED") {
    completeCancel(db, orderNo);
  } else {
    // 아직 취소되지 않았다. 다시 취소를 요청한다. 사용된 상품권이면 E301이 온다.
    applyCancelResult(db, orderNo, await requestCancel(db, orderNo));
  }
}

function applyCancelResult(db: DatabaseSync, orderNo: string, result: VendorResult): void {
  if (result.kind === "OK") {
    completeCancel(db, orderNo);
  } else if (result.kind === "REJECTED" && result.code === "E301") {
    // 상품권이 이미 사용됐으므로 결제를 유지하고 발송 완료로 되돌린다.
    transition(db, orderNo, "CANCELING", "ISSUED", { last_error: `취소 거절: E301 ${result.message}` });
  } else if (result.kind !== "UNCLEAR") {
    // 발송된 주문인데 발송사가 모른다고 하는 등 앞뒤가 맞지 않는 경우다.
    const reason = result.kind === "REJECTED" ? result.code : "발송사에 기록 없음";
    transition(db, orderNo, "CANCELING", "MANUAL_REVIEW", { last_error: `취소 확인 필요: ${reason}` });
  }
  // UNCLEAR면 CANCELING에 그대로 두고 나중에 다시 확인한다.
}

/** 상태 변경과 결제 취소 기록을 함께 저장한다. 둘 중 하나만 남는 일이 없다. */
function completeCancel(db: DatabaseSync, orderNo: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed = transition(db, orderNo, "CANCELING", "CANCELED");
    if (changed) {
      db.prepare(
        "INSERT INTO payment_cancels (order_no, amount, canceled_at) SELECT order_no, amount, ? FROM orders WHERE order_no = ?",
      ).run(Date.now(), orderNo);
    }
    db.exec("COMMIT");
    if (changed) console.log(`[결제 취소] ${orderNo}`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 최근 주문부터 size개씩 나눠 돌려준다. 마지막 페이지를 넘으면 마지막 페이지를 돌려준다. */
export function listOrders(db: DatabaseSync, page = 1, size = 10) {
  if (!Number.isInteger(page) || page < 1) throw new OrderError(400, "page는 1 이상의 정수여야 합니다.");
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    throw new OrderError(400, "size는 1에서 100 사이의 정수여야 합니다.");
  }
  const total = Number(db.prepare("SELECT COUNT(*) AS n FROM orders").get()!.n);
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(page, pages);
  const orders = db
    .prepare("SELECT * FROM orders ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
    .all(size, (current - 1) * size) as Order[];
  // 결과를 기다리는 주문 수. 화면은 이 값이 있을 때만 자동으로 새로고침한다.
  const waiting = Number(
    db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('ISSUING', 'UNKNOWN', 'CANCELING')").get()!.n,
  );
  return { orders, page: current, pages, total, waiting };
}

export type ApiCall = {
  id: number;
  method: string;
  url: string;
  request_body: string | null;
  outcome: "PENDING" | "RESPONSE" | "TIMEOUT" | "NETWORK_ERROR";
  http_status: number | null;
  response_body: string | null;
  error_message: string | null;
  requested_at: number;
  responded_at: number | null;
};

export function listCalls(db: DatabaseSync, orderNo: string): ApiCall[] {
  return db
    .prepare(
      `SELECT id, method, url, request_body, outcome, http_status, response_body, error_message, requested_at, responded_at
       FROM api_calls WHERE order_no = ? ORDER BY id`,
    )
    .all(orderNo) as ApiCall[];
}
