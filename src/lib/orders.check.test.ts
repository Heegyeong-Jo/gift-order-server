import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fault } from "../mock/faults.ts";
import { installFakeVendor, sequence } from "../test/fake-vendor.ts";
import { openDb } from "./db.ts";
import { checkOrder, createOrder, findDueOrders, getOrder, OrderError, recheckOrder } from "./orders.ts";

const input = { product_code: "P001", phone: "01012345678", amount: 10000 };

async function unknownOrder(...faults: Fault[]) {
  const vendor = installFakeVendor(sequence(...faults));
  const db = openDb(":memory:");
  const { order } = await createOrder(db, "k", input);
  assert.equal(order.status, "UNKNOWN");
  return { vendor, db, order };
}

test("응답만 늦었으면 조회로 확정하고 다시 발송하지 않는다", async () => {
  const { vendor, db, order } = await unknownOrder("SLOW");
  await checkOrder(db, order);
  assert.equal(getOrder(db, order.order_no).status, "ISSUED");
  assert.deepEqual(vendor.calls, ["ISSUE", "LOOKUP"]);
});

test("발송 기록이 없으면 같은 order_no로 다시 요청한다", async () => {
  const { vendor, db, order } = await unknownOrder("LOST");
  await checkOrder(db, order);
  assert.equal(getOrder(db, order.order_no).status, "ISSUED");
  assert.deepEqual(vendor.calls, ["ISSUE", "LOOKUP", "ISSUE"]);
  assert.equal(vendor.count(), 1);
});

test("조회도 실패하면 UNKNOWN을 유지하고 간격을 늘린다", async () => {
  const { db, order } = await unknownOrder("SLOW", "SLOW", "E500_AFTER");
  const delays = [];
  for (let i = 0; i < 2; i++) {
    await checkOrder(db, getOrder(db, order.order_no));
    const current = getOrder(db, order.order_no);
    assert.equal(current.status, "UNKNOWN");
    delays.push(current.next_check_at! - current.updated_at);
  }
  assert.ok(delays[1] > delays[0], String(delays));
});

test("8번 확인해도 모르면 MANUAL_REVIEW로 넘기고, 직접 다시 확인할 수 있다", async () => {
  const { db, order } = await unknownOrder(...Array<Fault>(9).fill("SLOW"));
  for (let i = 0; i < 8; i++) await checkOrder(db, getOrder(db, order.order_no));
  assert.equal(getOrder(db, order.order_no).status, "MANUAL_REVIEW");
  assert.equal(findDueOrders(db, Infinity).length, 0);
  assert.equal((await recheckOrder(db, order.order_no)).status, "ISSUED");
  await assert.rejects(recheckOrder(db, order.order_no), OrderError);
});

test("같은 주문을 동시에 확인해도 한 번만 처리한다", async () => {
  const { vendor, db, order } = await unknownOrder("SLOW");
  await Promise.all([checkOrder(db, order), checkOrder(db, order)]);
  assert.deepEqual(vendor.calls, ["ISSUE", "LOOKUP"]);
});

test("발송 요청 중 서버가 꺼진 주문도 확인 대상이 된다", async () => {
  installFakeVendor();
  const db = openDb(":memory:");
  const now = Date.now();
  db.prepare(
    `INSERT INTO orders (order_no, idempotency_key, product_code, phone, amount, status, next_check_at, created_at, updated_at)
     VALUES ('A1', 'k', 'P001', '01012345678', 10000, 'ISSUING', ?, ?, ?)`,
  ).run(now + 30_000, now, now);
  assert.equal(findDueOrders(db, now).length, 0);
  const [due] = findDueOrders(db, now + 30_000);
  await checkOrder(db, due);
  assert.equal(getOrder(db, "A1").status, "ISSUED");
});
