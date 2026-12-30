// 테스트에서 fetch를 모의 발송사로 바꿔, 실제로 기다리지 않고 지연과 오류를 재현한다.
import { type Fault } from "../mock/faults.ts";
import { cancel, issue, lookup, openVendorDb } from "../mock/vendor.ts";

export function installFakeVendor(nextFault: () => Fault = () => "NONE") {
  const db = openVendorDb(":memory:");
  const calls: string[] = [];

  console.log = () => {}; // 주문마다 남는 처리 로그가 테스트 결과를 가리지 않게 한다.

  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    const [, orderNo, action] = pathname.match(/\/v1\/issue(?:\/([^/]+))?(?:\/(cancel))?$/)!;
    calls.push(action ? "CANCEL" : method === "GET" ? "LOOKUP" : "ISSUE");
    const work = () =>
      action ? cancel(db, orderNo) : orderNo ? lookup(db, orderNo) : issue(db, JSON.parse(String(init?.body)));

    await new Promise((resolve) => setImmediate(resolve));
    const fault = nextFault();
    const reply = fault === "LOST" || fault === "E500_BEFORE" ? null : work();
    if (fault === "SLOW" || fault === "LOST") throw new DOMException("timeout", "TimeoutError");
    if (fault !== "NONE") return Response.json({ result: "FAIL", code: "E500" }, { status: 500 });
    return Response.json(reply!.body, { status: reply!.httpStatus });
  };

  const count = () => Number(db.prepare("SELECT COUNT(*) AS n FROM issues").get()!.n);
  return { db, calls, count };
}

/** 정해 둔 순서대로 오류를 내고, 다 쓰면 정상으로 응답한다. */
export function sequence(...faults: Fault[]): () => Fault {
  return () => faults.shift() ?? "NONE";
}
