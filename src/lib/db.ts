import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  order_no         TEXT PRIMARY KEY,
  -- 같은 결제 시도는 같은 키를 쓴다. UNIQUE라서 동시에 들어와도 주문은 하나만 생긴다.
  idempotency_key  TEXT NOT NULL UNIQUE,
  product_code     TEXT NOT NULL,
  phone            TEXT NOT NULL,
  amount           INTEGER NOT NULL CHECK (amount > 0),
  status           TEXT NOT NULL CHECK (status IN (
                     'ISSUING', 'UNKNOWN', 'ISSUED', 'FAILED',
                     'CANCELING', 'CANCELED', 'MANUAL_REVIEW')),
  issue_id         TEXT,
  pin              TEXT,
  last_error       TEXT,
  -- 결과를 모르는 주문을 몇 번 확인했고, 다음에 언제 확인할지
  check_count      INTEGER NOT NULL DEFAULT 0,
  next_check_at    INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_next_check ON orders (status, next_check_at);

-- 발송사 호출 기록. 호출 전에 요청을 넣고, 응답이 오면 채운다.
-- outcome이 PENDING이면 호출 도중 서버가 멈춘 것이다.
CREATE TABLE IF NOT EXISTS api_calls (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no       TEXT NOT NULL REFERENCES orders (order_no),
  method         TEXT NOT NULL,
  url            TEXT NOT NULL,
  request_body   TEXT,
  outcome        TEXT NOT NULL DEFAULT 'PENDING' CHECK (outcome IN (
                   'PENDING', 'RESPONSE', 'TIMEOUT', 'NETWORK_ERROR')),
  http_status    INTEGER,
  response_body  TEXT,
  error_message  TEXT,
  requested_at   INTEGER NOT NULL,
  responded_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_calls_order ON api_calls (order_no, id);

-- 결제 취소 기록. 실제 결제 취소 대신 남긴다. 주문당 한 번만 저장된다.
CREATE TABLE IF NOT EXISTS payment_cancels (
  order_no     TEXT PRIMARY KEY REFERENCES orders (order_no),
  amount       INTEGER NOT NULL,
  canceled_at  INTEGER NOT NULL
);
`;

export function openDb(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // 다른 연결이 쓰는 중이면 바로 실패하지 않고 최대 5초 기다린다.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

// 개발 중 코드가 다시 로드되어도 연결을 하나만 유지한다.
const globalForDb = globalThis as unknown as { db?: DatabaseSync };

export function getDb(): DatabaseSync {
  globalForDb.db ??= openDb(process.env.DB_PATH ?? path.join(process.cwd(), "data", "orders.db"));
  return globalForDb.db;
}
