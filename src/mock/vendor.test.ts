import assert from "node:assert/strict";
import { test } from "node:test";
import { type Fault, pickFault, replyWithFault } from "./faults.ts";
import { cancel, issue, lookup, openVendorDb } from "./vendor.ts";

const order = { order_no: "A0001", product_code: "P001", phone: "01000000000", amount: 10000 };

test("같은 order_no로 다시 요청하면 기존 결과를 돌려준다", () => {
  const db = openVendorDb(":memory:");
  const first = issue(db, order);
  assert.equal(first.body.result, "SUCCESS");
  assert.match(String(first.body.issue_id), /^G\d{8}001$/);
  assert.match(String(first.body.pin), /^\d{4}-\d{4}-\d{4}$/);
  assert.deepEqual(issue(db, order), first);
  assert.deepEqual(lookup(db, "A0001"), first);
});

test("요청값 오류는 E100이고 기록이 남지 않는다", () => {
  const db = openVendorDb(":memory:");
  for (const bad of [null, {}, { ...order, amount: 0 }, { ...order, amount: "10000" }, { ...order, phone: "123" }]) {
    assert.equal(issue(db, bad).body.code, "E100");
  }
  assert.equal(lookup(db, "A0001").httpStatus, 404);
});

test("재고 없음은 E200이고 다시 요청해도 같다", () => {
  const db = openVendorDb(":memory:");
  const soldOut = { ...order, product_code: "SOLDOUT" };
  assert.equal(issue(db, soldOut).body.code, "E200");
  assert.equal(issue(db, soldOut).body.code, "E200");
});

test("취소는 여러 번 해도 성공이고, 사용된 상품권은 E301이다", () => {
  const db = openVendorDb(":memory:");
  issue(db, order);
  assert.equal(cancel(db, "A0001").body.status, "CANCELED");
  assert.equal(cancel(db, "A0001").body.status, "CANCELED");
  issue(db, { ...order, order_no: "A0002", product_code: "USED" });
  assert.equal(cancel(db, "A0002").body.code, "E301");
  assert.equal(cancel(db, "NONE").httpStatus, 404);
});

test("무응답 10%, E500 5% 비율로 오류를 고른다", () => {
  const count: Partial<Record<Fault, number>> = {};
  for (let i = 0; i < 1000; i++) {
    const fault = pickFault((i + 0.5) / 1000, "");
    count[fault] = (count[fault] ?? 0) + 1;
  }
  assert.deepEqual(count, { SLOW: 50, LOST: 50, E500_BEFORE: 25, E500_AFTER: 25, NONE: 850 });
  assert.throws(() => pickFault(0, "WRONG"));
});

test("E500이어도 발송은 됐을 수 있다", async () => {
  const db = openVendorDb(":memory:");
  const before = await replyWithFault("E500_BEFORE", () => issue(db, order));
  assert.equal(before.status, 500);
  assert.equal(lookup(db, "A0001").httpStatus, 404);
  const after = await replyWithFault("E500_AFTER", () => issue(db, order));
  assert.equal(after.status, 500);
  assert.equal(lookup(db, "A0001").body.result, "SUCCESS");
});
