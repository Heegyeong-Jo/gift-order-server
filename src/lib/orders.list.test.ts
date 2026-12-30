import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { listOrders, OrderError } from "./orders.ts";

test("주문 목록을 최근 순서로 나누고, 빠지거나 겹치는 주문이 없다", () => {
  const db = openDb(":memory:");
  assert.deepEqual(listOrders(db), { orders: [], page: 1, pages: 1, total: 0, waiting: 0 });

  const insert = db.prepare(
    `INSERT INTO orders (order_no, idempotency_key, product_code, phone, amount, status, created_at, updated_at)
     VALUES (?, ?, 'P001', '01000000000', 10000, 'ISSUED', ?, 0)`,
  );
  // 두 건씩 같은 시각에 만들어 순서가 흔들리지 않는지도 본다.
  for (let i = 1; i <= 25; i++) insert.run(`A${i}`, `k${i}`, Math.floor(i / 2));

  const numbers = [1, 2, 3].flatMap((page) => listOrders(db, page, 10).orders.map((o) => o.order_no));
  assert.deepEqual(numbers, Array.from({ length: 25 }, (_, i) => `A${25 - i}`));

  const last = listOrders(db, 99, 10);
  assert.deepEqual([last.page, last.pages, last.total, last.orders.length], [3, 3, 25, 5]);
  for (const [page, size] of [[0, 10], [1.5, 10], [NaN, 10], [1, 0], [1, 101]]) {
    assert.throws(() => listOrders(db, page, size), OrderError);
  }
});
