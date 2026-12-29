// 발송사 API 호출. 모든 호출은 이 파일을 거치며, 요청과 응답을 api_calls에 남긴다.
import type { DatabaseSync } from "node:sqlite";

const TIMEOUT_MS = 5_000;

type IssueRequest = { order_no: string; product_code: string; phone: string; amount: number };

/** 발송사 응답을 우리가 판단할 수 있는 결과로 바꾼 것 */
export type VendorResult =
  | { kind: "OK"; vendorStatus: "ISSUED" | "USED" | "CANCELED"; issueId: string; pin: string }
  | { kind: "REJECTED"; code: "E100" | "E200" | "E301"; message: string }
  | { kind: "NOT_FOUND" }
  // 타임아웃, 연결 오류, E500, 해석할 수 없는 응답. 처리됐는지 알 수 없다.
  | { kind: "UNCLEAR"; reason: string };

function baseUrl(): string {
  return process.env.VENDOR_URL ?? `http://localhost:${process.env.PORT ?? 3000}/mock`;
}

export function interpret(orderNo: string, httpStatus: number, text: string): VendorResult {
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    // 아래에서 UNCLEAR로 처리한다.
  }
  const unclear: VendorResult = { kind: "UNCLEAR", reason: `HTTP ${httpStatus} ${body?.code ?? "해석 불가"}` };
  if (!body || typeof body !== "object" || httpStatus >= 500) return unclear;

  if (body.result === "SUCCESS") {
    const status = body.status ?? "ISSUED"; // 과제의 성공 응답 예시에는 status가 없다.
    if (
      body.order_no === orderNo &&
      typeof body.issue_id === "string" &&
      typeof body.pin === "string" &&
      (status === "ISSUED" || status === "USED" || status === "CANCELED")
    ) {
      return { kind: "OK", vendorStatus: status, issueId: body.issue_id, pin: body.pin };
    }
    return unclear;
  }
  if (body.code === "E100" || body.code === "E200" || body.code === "E301") {
    return { kind: "REJECTED", code: body.code, message: String(body.message ?? "") };
  }
  if (httpStatus === 404 && body.code === "NOT_FOUND") return { kind: "NOT_FOUND" };
  return unclear;
}

async function call(db: DatabaseSync, orderNo: string, method: string, path: string, body?: object) {
  const url = baseUrl() + path;
  const requestBody = body ? JSON.stringify(body) : null;

  // 호출하기 전에 먼저 기록한다. 도중에 서버가 꺼져도 PENDING으로 남는다.
  const { lastInsertRowid: id } = db
    .prepare("INSERT INTO api_calls (order_no, method, url, request_body, requested_at) VALUES (?, ?, ?, ?, ?)")
    .run(orderNo, method, url, requestBody, Date.now());

  let httpStatus: number;
  let text: string;
  try {
    // 본문을 읽는 시간까지 합쳐 5초를 넘기면 중단한다.
    const response = await fetch(url, {
      method,
      body: requestBody,
      headers: requestBody ? { "Content-Type": "application/json" } : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    httpStatus = response.status;
    text = await response.text();
  } catch (error) {
    const outcome = error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR";
    db.prepare("UPDATE api_calls SET outcome = ?, error_message = ?, responded_at = ? WHERE id = ?").run(
      outcome,
      String(error),
      Date.now(),
      id,
    );
    return { kind: "UNCLEAR", reason: outcome } satisfies VendorResult;
  }

  db.prepare(
    "UPDATE api_calls SET outcome = 'RESPONSE', http_status = ?, response_body = ?, responded_at = ? WHERE id = ?",
  ).run(httpStatus, text, Date.now(), id);
  return interpret(orderNo, httpStatus, text);
}

export function requestIssue(db: DatabaseSync, input: IssueRequest): Promise<VendorResult> {
  return call(db, input.order_no, "POST", "/v1/issue", input);
}

export function lookupIssue(db: DatabaseSync, orderNo: string): Promise<VendorResult> {
  return call(db, orderNo, "GET", `/v1/issue/${encodeURIComponent(orderNo)}`);
}

export function requestCancel(db: DatabaseSync, orderNo: string): Promise<VendorResult> {
  return call(db, orderNo, "POST", `/v1/issue/${encodeURIComponent(orderNo)}/cancel`);
}
