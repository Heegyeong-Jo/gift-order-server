// 발송사의 불안정한 응답을 재현한다.
import type { VendorReply } from "./vendor.ts";

export const FAULTS = ["NONE", "SLOW", "LOST", "E500_BEFORE", "E500_AFTER"] as const;
export type Fault = (typeof FAULTS)[number];

const SLOW_MS = 7_000;
const LOST_MS = 30_000;

/** MOCK_FAULT 환경 변수가 있으면 그 상황만 재현하고, 없으면 확률로 고른다. */
export function pickFault(random: number = Math.random(), forced = process.env.MOCK_FAULT): Fault {
  if (forced) {
    if (!(FAULTS as readonly string[]).includes(forced)) {
      throw new Error(`MOCK_FAULT는 ${FAULTS.join(", ")} 중 하나여야 합니다: ${forced}`);
    }
    return forced as Fault;
  }
  if (random < 0.05) return "SLOW"; //        5% 처리는 됐지만 응답이 늦음
  if (random < 0.1) return "LOST"; //         5% 처리도 안 되고 응답도 없음
  if (random < 0.125) return "E500_BEFORE"; // 2.5% 처리하지 못하고 E500
  if (random < 0.15) return "E500_AFTER"; //   2.5% 처리한 뒤 E500
  return "NONE";
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function replyWithFault(fault: Fault, work: () => VendorReply): Promise<Response> {
  if (fault === "LOST") {
    await sleep(LOST_MS);
    return new Response(null, { status: 504 });
  }
  if (fault !== "E500_BEFORE") {
    const reply = work();
    if (fault === "SLOW") await sleep(SLOW_MS);
    if (fault !== "E500_AFTER") return Response.json(reply.body, { status: reply.httpStatus });
  }
  return Response.json({ result: "FAIL", code: "E500", message: "발송사 시스템 오류" }, { status: 500 });
}
