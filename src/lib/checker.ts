// 결과를 모르는 주문을 주기적으로 확인한다. 서버가 시작될 때 instrumentation.ts가 실행한다.
import { getDb } from "./db.ts";
import { checkOrder, findDueOrders } from "./orders.ts";

const INTERVAL_MS = 5_000;

const globalForChecker = globalThis as unknown as { checkerStarted?: boolean };

export function startChecker(): void {
  if (globalForChecker.checkerStarted) return;
  globalForChecker.checkerStarted = true;

  const tick = async () => {
    try {
      const db = getDb();
      const results = await Promise.allSettled(findDueOrders(db).map((order) => checkOrder(db, order)));
      for (const result of results) {
        if (result.status === "rejected") console.error("[checker]", result.reason);
      }
    } catch (error) {
      console.error("[checker]", error);
    }
    // 이번 확인이 끝난 뒤에 다음 확인을 예약해서 겹치지 않게 한다.
    setTimeout(tick, INTERVAL_MS);
  };
  setTimeout(tick, INTERVAL_MS);
}
