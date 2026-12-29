import assert from "node:assert/strict";
import { test } from "node:test";
import { installFakeVendor, sequence } from "../test/fake-vendor.ts";
import { maskPhone, maskPin } from "./api.ts";
import { openDb } from "./db.ts";
import { createOrder, OrderError, parseOrderInput } from "./orders.ts";
import { interpret } from "./vendor-client.ts";

const input = { product_code: "P001", phone: "01012345678", amount: 10000 };

test("발송에 성공하면 ISSUED이고 PIN을 저장한다", async () => {
  installFakeVendor();
  const { order, created } = await createOrder(openDb(":memory:"), "k", input);
  assert.equal(created, true);
  assert.equal(order.status, "ISSUED");
  assert.ok(order.pin && order.issue_id);
  assert.equal(order.next_check_at, null);
});

test("동시에 두 번 눌러도 주문과 발송은 한 번이다", async () => {
  const vendor = installFakeVendor();
  const db = openDb(":memory:");
  const results = await Promise.all([1, 2, 3].map(() => createOrder(db, "same", input)));
  assert.equal(new Set(results.map((r) => r.order.order_no)).size, 1);
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.deepEqual(vendor.calls, ["ISSUE"]);
});

test("같은 키로 다른 내용을 보내면 거절한다", async () => {
  const vendor = installFakeVendor();
  const db = openDb(":memory:");
  await createOrder(db, "k", input);
  await assert.rejects(createOrder(db, "k", { ...input, amount: 1 }), (e: OrderError) => e.httpStatus === 409);
  assert.equal(vendor.count(), 1);
});

test("재고 없음은 FAILED로 확정한다", async () => {
  installFakeVendor();
  const { order } = await createOrder(openDb(":memory:"), "k", { ...input, product_code: "SOLDOUT" });
  assert.equal(order.status, "FAILED");
  assert.match(order.last_error!, /E200/);
});

for (const fault of ["SLOW", "LOST", "E500_BEFORE", "E500_AFTER"] as const) {
  test(`${fault}이면 단정하지 않고 UNKNOWN으로 둔다`, async () => {
    installFakeVendor(sequence(fault));
    const { order } = await createOrder(openDb(":memory:"), "k", input);
    assert.equal(order.status, "UNKNOWN");
    assert.ok(order.next_check_at);
  });
}

test("보낸 요청과 받은 응답, 타임아웃을 모두 기록한다", async () => {
  const db = openDb(":memory:");
  installFakeVendor(sequence("NONE", "SLOW"));
  await createOrder(db, "k1", input);
  await createOrder(db, "k2", input);
  const [ok, timeout] = db.prepare("SELECT * FROM api_calls ORDER BY id").all();
  assert.equal(ok.outcome, "RESPONSE");
  assert.equal(JSON.parse(String(ok.request_body)).phone, input.phone);
  assert.equal(JSON.parse(String(ok.response_body)).result, "SUCCESS");
  assert.equal(timeout.outcome, "TIMEOUT");
  assert.equal(timeout.response_body, null);
});

test("해석할 수 없는 응답은 성공이나 실패로 보지 않는다", () => {
  for (const text of ["", "<html>", "null", '{"result":"SUCCESS"}', '{"result":"FAIL","code":"E999"}']) {
    assert.equal(interpret("A1", 200, text).kind, "UNCLEAR", text);
  }
  const other = '{"result":"SUCCESS","order_no":"A2","issue_id":"G1","pin":"1234-5678-9012"}';
  assert.equal(interpret("A1", 200, other).kind, "UNCLEAR");
  assert.equal(interpret("A2", 200, other).kind, "OK");
});

test("입력값을 검사하고 민감한 값을 가린다", () => {
  assert.equal(parseOrderInput({ ...input, phone: "010-1234-5678" }).phone, "01012345678");
  for (const bad of [null, {}, { ...input, amount: 1.5 }, { ...input, amount: -1 }, { ...input, phone: "02" }]) {
    assert.throws(() => parseOrderInput(bad), OrderError);
  }
  assert.equal(maskPin("1234-5678-9012"), "1234-****-****");
  assert.equal(maskPhone("01012345678"), "010*****678");
});
