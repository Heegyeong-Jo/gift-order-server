import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Fault, pickFault } from "../mock/faults.ts";
import { installFakeVendor, sequence } from "../test/fake-vendor.ts";
import { openDb } from "./db.ts";
import { cancelOrder, checkOrder, createOrder, findDueOrders, getOrder, OrderError, recheckOrder } from "./orders.ts";

const input = { product_code: "P001", phone: "01012345678", amount: 10000 };

const refunds = (db: DatabaseSync) => Number(db.prepare("SELECT COUNT(*) AS n FROM payment_cancels").get()!.n);

async function issuedOrder(product_code: string, ...cancelFaults: Fault[]) {
  const vendor = installFakeVendor(sequence("NONE", ...cancelFaults));
  const db = openDb(":memory:");
  const { order } = await createOrder(db, "k", { ...input, product_code });
  assert.equal(order.status, "ISSUED");
  return { vendor, db, orderNo: order.order_no };
}

test("발송사 취소가 성공하면 결제를 한 번만 취소한다", async () => {
  const { vendor, db, orderNo } = await issuedOrder("P001");
  await Promise.all([cancelOrder(db, orderNo), cancelOrder(db, orderNo)]);
  assert.equal((await cancelOrder(db, orderNo)).status, "CANCELED");
  assert.equal(refunds(db), 1);
  assert.deepEqual(vendor.calls, ["ISSUE", "CANCEL"]);
});

test("E301이면 결제를 유지하고 ISSUED로 되돌린다", async () => {
  const { db, orderNo } = await issuedOrder("USED");
  const order = await cancelOrder(db, orderNo);
  assert.equal(order.status, "ISSUED");
  assert.match(order.last_error!, /E301/);
  assert.ok(order.pin);
  assert.equal(refunds(db), 0);
});

for (const [fault, calls] of [
  ["SLOW", ["ISSUE", "CANCEL", "LOOKUP"]],
  ["LOST", ["ISSUE", "CANCEL", "LOOKUP", "CANCEL"]],
] as const) {
  test(`취소가 ${fault}이면 확인될 때까지 결제를 취소하지 않는다`, async () => {
    const { vendor, db, orderNo } = await issuedOrder("P001", fault);
    assert.equal((await cancelOrder(db, orderNo)).status, "CANCELING");
    assert.equal(refunds(db), 0);
    await checkOrder(db, getOrder(db, orderNo));
    assert.equal(getOrder(db, orderNo).status, "CANCELED");
    assert.equal(refunds(db), 1);
    assert.deepEqual(vendor.calls, calls);
  });
}

test("발송사에 기록이 없으면 사람에게 넘기고, 다시 확인해도 취소 흐름을 이어 간다", async () => {
  const { vendor, db, orderNo } = await issuedOrder("P001");
  vendor.db.exec("DELETE FROM issues");
  assert.equal((await cancelOrder(db, orderNo)).status, "MANUAL_REVIEW");
  assert.equal((await recheckOrder(db, orderNo)).status, "MANUAL_REVIEW");
  assert.equal(vendor.count(), 0); // 다시 발송하지 않는다.
  assert.equal(refunds(db), 0);
});

test("결과를 모르는 주문과 실패한 주문은 취소할 수 없다", async () => {
  installFakeVendor(sequence("SLOW"));
  const db = openDb(":memory:");
  const unknown = await createOrder(db, "k1", input);
  const failed = await createOrder(db, "k2", { ...input, product_code: "SOLDOUT" });
  await assert.rejects(cancelOrder(db, unknown.order.order_no), OrderError);
  await assert.rejects(cancelOrder(db, failed.order.order_no), OrderError);
});

test("무작위 오류가 섞여도 우리 기록과 발송사 기록이 일치한다", async () => {
  // 재현할 수 있도록 시드를 고정한 난수를 쓴다. 오류 비율은 실제 설정의 약 3배로 높인다.
  let seed = 42;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const vendor = installFakeVendor(() => pickFault(random() / 3, ""));
  const db = openDb(":memory:");
  const products = ["P001", "P001", "P001", "SOLDOUT", "USED"];

  await Promise.all(
    Array.from({ length: 300 }, async (_, i) => {
      const body = { ...input, product_code: products[i % 5] };
      const [first] = await Promise.all([createOrder(db, `k${i}`, body), createOrder(db, `k${i}`, body)]);
      if (i % 2 && first.order.status === "ISSUED") await cancelOrder(db, first.order.order_no);
    }),
  );
  for (let round = 0; round < 10; round++) {
    await Promise.all(findDueOrders(db, Infinity, 1000).map((order) => checkOrder(db, order)));
  }

  const ours = db.prepare("SELECT * FROM orders").all() as { order_no: string; status: string; issue_id: string }[];
  assert.equal(ours.length, 300);
  const seen = new Set<string>();
  for (const { order_no, status, issue_id } of ours) {
    seen.add(status);
    if (status === "MANUAL_REVIEW") continue;
    const theirs = vendor.db.prepare("SELECT * FROM issues WHERE order_no = ?").get(order_no)!;
    assert.equal(theirs.status === "USED" ? "ISSUED" : theirs.status, status, order_no);
    assert.equal(theirs.issue_id, issue_id);
    const refunded = db.prepare("SELECT 1 FROM payment_cancels WHERE order_no = ?").get(order_no);
    assert.equal(Boolean(refunded), status === "CANCELED", order_no);
  }
  assert.ok(vendor.count() <= 300);
  for (const status of ["ISSUED", "FAILED", "CANCELED"]) assert.ok(seen.has(status), status);
  assert.ok(!seen.has("ISSUING") && !seen.has("UNKNOWN") && !seen.has("CANCELING"));
});
