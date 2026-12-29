// 가상의 발송사. 우리 주문 서버와 DB를 공유하지 않고 HTTP로만 통신한다.
import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type VendorReply = { httpStatus: number; body: Record<string, unknown> };

type Issue = {
  order_no: string;
  status: "ISSUED" | "USED" | "CANCELED" | "FAILED";
  issue_id: string | null;
  pin: string | null;
};

export function openVendorDb(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS issues (
    order_no  TEXT PRIMARY KEY,
    status    TEXT NOT NULL,
    issue_id  TEXT UNIQUE,
    pin       TEXT
  )`);
  return db;
}

const globalForVendor = globalThis as unknown as { vendorDb?: DatabaseSync };

export function getVendorDb(): DatabaseSync {
  globalForVendor.vendorDb ??= openVendorDb(
    process.env.MOCK_DB_PATH ?? path.join(process.cwd(), "data", "mock-vendor.db"),
  );
  return globalForVendor.vendorDb;
}

function fail(httpStatus: number, code: string, message: string, orderNo?: string): VendorReply {
  return { httpStatus, body: { result: "FAIL", code, message, order_no: orderNo } };
}

function find(db: DatabaseSync, orderNo: string): Issue | undefined {
  return db.prepare("SELECT * FROM issues WHERE order_no = ?").get(orderNo) as Issue | undefined;
}

function describe(issue: Issue): VendorReply {
  if (issue.status === "FAILED") return fail(200, "E200", "재고 없음", issue.order_no);
  return {
    httpStatus: 200,
    body: {
      result: "SUCCESS",
      order_no: issue.order_no,
      issue_id: issue.issue_id,
      pin: issue.pin,
      status: issue.status,
    },
  };
}

function nextIssueId(db: DatabaseSync): string {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }).replaceAll("-", "");
  const row = db.prepare("SELECT COUNT(*) AS n FROM issues WHERE issue_id LIKE ?").get(`G${today}%`);
  return `G${today}${String(Number(row?.n) + 1).padStart(3, "0")}`;
}

function newPin(): string {
  return [0, 0, 0].map(() => String(randomInt(10000)).padStart(4, "0")).join("-");
}

/**
 * 발송. 시연용 상품 코드:
 *   SOLDOUT - 재고 없음(E200)
 *   USED    - 발송되자마자 사용된 것으로 처리되어 취소하면 E301
 */
export function issue(db: DatabaseSync, input: unknown): VendorReply {
  const { order_no, product_code, phone, amount } = (input ?? {}) as Record<string, unknown>;
  if (
    typeof order_no !== "string" || !order_no ||
    typeof product_code !== "string" || !product_code ||
    typeof phone !== "string" || !/^01\d{8,9}$/.test(phone) ||
    !Number.isInteger(amount) || (amount as number) <= 0
  ) {
    return fail(400, "E100", "요청값 오류");
  }

  // 같은 order_no는 새로 발송하지 않고 기존 결과를 돌려준다.
  const existing = find(db, order_no);
  if (existing) return describe(existing);

  const soldOut = product_code === "SOLDOUT";
  db.prepare("INSERT INTO issues (order_no, status, issue_id, pin) VALUES (?, ?, ?, ?)").run(
    order_no,
    soldOut ? "FAILED" : product_code === "USED" ? "USED" : "ISSUED",
    soldOut ? null : nextIssueId(db),
    soldOut ? null : newPin(),
  );
  return describe(find(db, order_no)!);
}

export function lookup(db: DatabaseSync, orderNo: string): VendorReply {
  const found = find(db, orderNo);
  return found ? describe(found) : fail(404, "NOT_FOUND", "발송 기록 없음", orderNo);
}

export function cancel(db: DatabaseSync, orderNo: string): VendorReply {
  const found = find(db, orderNo);
  if (!found) return fail(404, "NOT_FOUND", "발송 기록 없음", orderNo);
  if (found.status === "FAILED") return fail(400, "E100", "발송되지 않은 주문", orderNo);
  if (found.status === "USED") return fail(409, "E301", "이미 사용된 상품권이라 취소 불가", orderNo);
  // 이미 취소된 주문을 다시 취소해도 성공으로 답한다.
  db.prepare("UPDATE issues SET status = 'CANCELED' WHERE order_no = ?").run(orderNo);
  return describe(find(db, orderNo)!);
}
