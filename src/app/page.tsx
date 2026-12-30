"use client";

import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { PublicOrder } from "@/lib/api";
import type { ApiCall, OrderStatus } from "@/lib/orders";

const STATUS_LABEL: Record<OrderStatus, string> = {
  ISSUING: "발송 요청 중",
  UNKNOWN: "결과 확인 중",
  ISSUED: "발송 완료",
  FAILED: "발송 실패",
  CANCELING: "취소 확인 중",
  CANCELED: "취소 완료",
  MANUAL_REVIEW: "직접 확인 필요",
};

const PRODUCTS = [
  { code: "P001", name: "일반 상품권" },
  { code: "SOLDOUT", name: "[시연] 재고가 없어 발송 실패 (E200)" },
  { code: "USED", name: "[시연] 받은 뒤 바로 사용함 → 취소 불가 (E301)" },
];

const PAGE_SIZES = [5, 10, 20, 50];

const time = (ms: number) => new Date(ms).toLocaleTimeString("ko-KR", { hour12: false });

export default function Page() {
  const [orders, setOrders] = useState<PublicOrder[]>([]);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(10);
  const [count, setCount] = useState({ total: 0, pages: 1, waiting: 0 });
  const [detail, setDetail] = useState<{ order: PublicOrder; calls: ApiCall[] } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // 결제 시도 하나에 키 하나. 서버의 답을 받기 전까지는 다시 눌러도 같은 키를 보낸다.
  const paymentKey = useRef<string | null>(null);
  const selected = useRef<string | null>(null);
  const lastRequest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++lastRequest.current;
    try {
      const orderNo = selected.current;
      const [list, one] = await Promise.all([
        fetch(`/api/orders?page=${page}&size=${size}`).then((r) => r.json()),
        orderNo ? fetch(`/api/orders/${orderNo}`).then((r) => r.json()) : null,
      ]);
      // 페이지를 넘긴 뒤에 이전 페이지의 응답이 늦게 오면 버린다.
      if (request !== lastRequest.current) return;
      if (list.orders) {
        setOrders(list.orders);
        setCount({ total: list.total, pages: list.pages, waiting: list.waiting });
        setPage((current) => Math.min(current, list.pages));
      }
      if (one?.order && selected.current === orderNo) setDetail(one);
    } catch {
      setMessage("서버에 연결할 수 없습니다.");
    }
  }, [page, size]);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    return () => clearTimeout(first);
  }, [refresh]);

  // 결과를 기다리는 주문이 있을 때만 자동으로 새로고침한다.
  const isWaiting = count.waiting > 0;
  useEffect(() => {
    if (!isWaiting) return;
    const timer = setInterval(refresh, 2_000);
    return () => clearInterval(timer);
  }, [isWaiting, refresh]);

  async function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const times = submitter?.value === "twice" ? 2 : 1;
    const key = (paymentKey.current ??= crypto.randomUUID());
    const body = JSON.stringify({
      product_code: form.get("product_code"),
      phone: form.get("phone"),
      amount: Number(form.get("amount")),
    });
    const send = () =>
      fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
      });

    setBusy(true);
    setMessage("발송을 요청했습니다. 최대 5초 정도 걸립니다.");
    try {
      const responses = await Promise.all(Array.from({ length: times }, send));
      const results = await Promise.all(responses.map((r) => r.json()));
      // 5xx면 주문이 저장됐는지 알 수 없으므로 같은 키로 다시 시도하게 둔다.
      if (responses.every((r) => r.status < 500)) paymentKey.current = null;
      const failed = results.find((r) => r.error);
      const numbers = [...new Set(results.map((r) => r.order?.order_no))];
      setMessage(
        failed ? failed.error : `요청 ${times}번 → 주문 ${numbers.length}건 (${numbers.join(", ")})`,
      );
    } catch {
      setMessage("응답을 받지 못했습니다. 다시 눌러도 중복 결제되지 않습니다.");
    }
    setBusy(false);
    // 방금 만든 주문이 보이도록 첫 페이지로 간다.
    setPage(1);
    refresh();
  }

  async function act(orderNo: string, action: "cancel" | "check") {
    setBusy(true);
    try {
      const result = await fetch(`/api/orders/${orderNo}/${action}`, { method: "POST" }).then((r) => r.json());
      const order: PublicOrder = result.order;
      setMessage(
        result.error ?? [`${orderNo}: ${STATUS_LABEL[order.status]}`, order.last_error].filter(Boolean).join(" / "),
      );
    } catch {
      setMessage("응답을 받지 못했습니다. 목록에서 상태를 확인해 주세요.");
    }
    setBusy(false);
    refresh();
  }

  function open(orderNo: string) {
    selected.current = orderNo;
    refresh();
  }

  return (
    <main>
      <h1>상품권 주문</h1>

      <section>
        <h2>새 주문</h2>
        <form onSubmit={pay}>
          <label>
            상품
            <select name="product_code">
              {PRODUCTS.map((p) => (
                <option key={p.code} value={p.code}>{p.name}</option>
              ))}
            </select>
          </label>
          <label>
            휴대폰 번호
            <input name="phone" defaultValue="010-0000-0000" required />
          </label>
          <label>
            금액
            <input name="amount" type="number" min={1} defaultValue={10000} required />
          </label>
          <button className="primary" value="once" disabled={busy}>결제</button>
          <button value="twice" disabled={busy}>같은 결제 동시에 2번 보내기</button>
        </form>
        <p className="message" role="status">{message}</p>
      </section>

      <section>
        <div className="toolbar">
          <h2>주문 목록 <span className="muted">전체 {count.total}건{isWaiting && `, 결과 확인 중 ${count.waiting}건`}</span></h2>
          <label>
            한 페이지에
            <select
              value={size}
              onChange={(e) => {
                setSize(Number(e.target.value));
                setPage(1);
              }}
            >
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>{n}개</option>
              ))}
            </select>
          </label>
        </div>
        <table>
          <thead>
            <tr><th>주문번호</th><th>상품</th><th>금액</th><th>상태</th><th>사유</th><th>주문 시각</th><th></th></tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_no}>
                <td><button className="link" onClick={() => open(o.order_no)}>{o.order_no}</button></td>
                <td>{o.product_code}</td>
                <td>{o.amount.toLocaleString()}원</td>
                <td><span className={`status ${o.status}`}>{STATUS_LABEL[o.status]}</span></td>
                <td>{o.last_error}</td>
                <td>{time(o.created_at)}</td>
                <td>
                  {o.status === "ISSUED" && (
                    <button disabled={busy} onClick={() => act(o.order_no, "cancel")}>취소</button>
                  )}
                  {["UNKNOWN", "CANCELING", "MANUAL_REVIEW"].includes(o.status) && (
                    <button disabled={busy} onClick={() => act(o.order_no, "check")}>지금 확인</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {orders.length === 0 && <p className="muted">아직 주문이 없습니다.</p>}
        <nav className="pager" aria-label="주문 목록 페이지">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)}>이전</button>
          <span>{page} / {count.pages}</span>
          <button disabled={page >= count.pages} onClick={() => setPage(page + 1)}>다음</button>
        </nav>
      </section>

      {detail && (
        <section>
          <h2>발송사 호출 기록: {detail.order.order_no}</h2>
          <p className="muted">
            발송 번호 {detail.order.issue_id ?? "-"} / PIN {detail.order.pin ?? "-"} / 확인 {detail.order.check_count}회
          </p>
          <table>
            <thead>
              <tr><th>시각</th><th>요청</th><th>결과</th><th>걸린 시간</th><th>응답</th></tr>
            </thead>
            <tbody>
              {detail.calls.map((c) => (
                <tr key={c.id}>
                  <td>{time(c.requested_at)}</td>
                  <td>{c.method} {new URL(c.url).pathname.replace("/mock", "")}</td>
                  <td>{c.outcome === "RESPONSE" ? `HTTP ${c.http_status}` : c.outcome}</td>
                  <td>{c.responded_at ? `${c.responded_at - c.requested_at}ms` : "-"}</td>
                  <td className="wrap">{c.response_body ?? c.error_message ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}
