import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "./db.ts";

const insert = `INSERT INTO orders
  (order_no, idempotency_key, product_code, phone, amount, status, created_at, updated_at)
  VALUES (?, ?, 'P001', '01000000000', 10000, ?, 0, 0)`;

test("같은 idempotency_key로는 주문이 하나만 저장된다", () => {
  const db = openDb(":memory:");
  db.prepare(insert).run("A0001", "key-1", "ISSUING");
  assert.throws(() => db.prepare(insert).run("A0002", "key-1", "ISSUING"), /UNIQUE/);
});

test("정의하지 않은 상태는 저장되지 않는다", () => {
  const db = openDb(":memory:");
  assert.throws(() => db.prepare(insert).run("A0001", "key-1", "WRONG"), /CHECK/);
});

test("없는 주문의 호출 기록은 저장되지 않는다", () => {
  const db = openDb(":memory:");
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO api_calls (order_no, method, url, requested_at) VALUES ('X', 'GET', '/', 0)")
        .run(),
    /FOREIGN KEY/,
  );
});
