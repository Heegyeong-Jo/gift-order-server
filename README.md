# 상품권 주문 서버

고객이 모바일 상품권을 구매하면 외부 발송사 API로 상품권을 발송하는 서버입니다. 발송사는 모의 서버로 재현했습니다.

## 실행 방법
Node.js 24 이상이 필요합니다. DB는 Node 내장 SQLite라서 따로 설치하지 않습니다.

```bash
npm install
npm run dev
```

http://localhost:3000 에서 주문, 취소, 발송사 호출 기록을 볼 수 있습니다. 테스트는 `npm test`로 실행합니다.

### 상황별로 확인하기
| 상황 | 방법 |
|---|---|
| 중복 결제 | 화면의 "같은 결제 동시에 2번 보내기" |
| 재고 없음(E200) | 상품에서 "재고 없음" 선택 |
| 취소 불가(E301) | 상품에서 "사용된 상품권" 선택 후 취소 |
| 응답 지연, 무응답, E500 | 기본 설정에서 각각 요청의 5%씩 발생 |

특정 오류만 계속 재현하려면 환경 변수 `MOCK_FAULT`를 지정합니다. 값은 `NONE`, `SLOW`(처리됐지만 응답이 늦음), `LOST`(처리도 응답도 없음), `E500_BEFORE`(처리 전 오류), `E500_AFTER`(처리 후 오류)입니다.

```bash
MOCK_FAULT=SLOW npm run dev               # macOS, Linux
$env:MOCK_FAULT="SLOW"; npm.cmd run dev   # Windows PowerShell
```

## 주문 상태 흐름
```mermaid
stateDiagram-v2
    [*] --> ISSUING: 주문 저장
    ISSUING --> ISSUED: 성공
    ISSUING --> FAILED: E100, E200
    ISSUING --> UNKNOWN: 무응답, E500, 서버 중단
    UNKNOWN --> ISSUED: 조회로 확정
    UNKNOWN --> FAILED: 조회로 확정
    UNKNOWN --> MANUAL_REVIEW: 8번 확인해도 모름
    ISSUED --> CANCELING: 취소 요청
    CANCELING --> CANCELED: 취소 성공, 결제 취소
    CANCELING --> ISSUED: E301, 결제 유지
    CANCELING --> MANUAL_REVIEW: 8번 확인해도 모름
    MANUAL_REVIEW --> UNKNOWN: 관리자가 다시 확인 (발송 전)
    MANUAL_REVIEW --> CANCELING: 관리자가 다시 확인 (발송 후)
```

전체 상태 변화표와 과제에 없어서 가정한 내용은 [docs/design.md](docs/design.md)에 있습니다.

## 설계 설명
### 응답이 없을 때
5초 안에 응답이 없거나 E500이면 `UNKNOWN`으로 저장합니다. 서버가 5초마다 확인할 때가 된 주문을 찾아 발송사에 조회합니다.

- 발송됐거나 실패했다면 그 결과로 확정합니다.
- 발송 기록이 없으면 **같은 `order_no`로** 다시 요청합니다. 첫 요청이 뒤늦게 처리돼도 발송사가 같은 번호를 중복 발송하지 않습니다.
- 조회도 실패하면 간격을 두 배씩 늘려 다시 확인하고, 8번을 넘기면 `MANUAL_REVIEW`로 넘깁니다.
- 확인 과정은 서버 로그에 `[확인 대기]`, `[확정]`으로 남습니다.

주문은 발송사를 호출하기 전에 저장합니다. 호출 도중 서버가 꺼져도 다시 켜지면 확인 대상이 됩니다.

### 중복 발송 방지
1. 화면이 결제 시도마다 `Idempotency-Key`를 만들어 보냅니다.
2. DB의 `UNIQUE` 제약이 같은 키의 주문을 하나만 저장합니다. 먼저 조회하고 저장하는 방식은 동시에 들어온 두 요청이 모두 통과할 수 있어서 쓰지 않았습니다.
3. 주문 하나는 항상 같은 `order_no`로 요청합니다.

### 취소
`ISSUED`에서만 취소할 수 있습니다. 발송사 취소가 성공했을 때만 상태 변경과 결제 취소 기록(`payment_cancels`)을 한 트랜잭션으로 저장합니다. E301이면 결제를 유지하고 `ISSUED`로 되돌립니다. 취소 응답이 없으면 `CANCELING`에 두고 조회로 확인합니다.

### 외부 호출 기록
`api_calls`에 요청을 먼저 저장하고, 응답이나 타임아웃 결과를 채웁니다. DB에는 원문을 저장하지만 API와 화면에서는 PIN과 전화번호를 가립니다.

## API
| API | 설명 |
|---|---|
| `POST /api/orders` | 주문 생성과 발송. `Idempotency-Key` 헤더 필수. 결과를 아직 모르면 202 |
| `GET /api/orders?page=1&size=10` | 주문 목록. 최근 주문부터 `size`개씩(최대 100) |
| `GET /api/orders/{order_no}` | 주문 상태와 발송사 호출 기록 |
| `POST /api/orders/{order_no}/cancel` | 취소 |
| `POST /api/orders/{order_no}/check` | 결과를 모르는 주문을 바로 확인 |

## 코드 구조
| 위치 | 역할 |
|---|---|
| `src/lib/orders.ts` | 주문 처리 규칙과 상태 변경 |
| `src/lib/vendor-client.ts` | 발송사 호출, 타임아웃, 호출 기록 |
| `src/lib/checker.ts` | 결과를 모르는 주문을 주기적으로 확인 |
| `src/lib/db.ts` | 테이블 정의 |
| `src/mock`, `src/app/mock` | 모의 발송사. 주문 서버와 DB를 공유하지 않음 |

## 구현하지 못한 부분과 이유
- **로그인과 권한:** 과제 범위 밖이라 넣지 않았습니다. 실제 서비스라면 취소와 확인 API에 꼭 필요합니다.
- **실패한 주문 재발송과 환불:** 발송사가 E200으로 실패한 `order_no`를 다시 받았을 때 새로 발송하는지 명세에 없고, 환불 정책도 정해지지 않았습니다.
- **PIN과 전화번호 암호화:** DB에는 원문이 저장됩니다. 실제 서비스라면 암호화와 보관 기간이 필요합니다.
- **여러 서버 운영:** SQLite와 서버 안의 주기적 확인은 서버 한 대를 기준으로 했습니다. 여러 대라면 PostgreSQL 같은 DB와 별도 작업 서버로 옮겨야 합니다.

## AI 사용 내역
Claude Code(Claude Opus 5.6)를 사용했습니다.

- **AI가 작성한 부분:** 상태 설계 초안, 주문 서버와 모의 서버 코드, 화면, 테스트, 이 README, 과제 2 요청서 초안
- **지원자가 정한 부분:** 기술 선택(Next.js), 진행 순서
- **AI가 실행한 확인:** 자동 테스트. 무작위 오류를 섞은 주문 300건에서 우리 기록과 발송사 기록을 비교하는 테스트 포함. 실제 서버로 동시 중복 요청, 발송 도중 강제 종료 후 복구, 브라우저 동작 확인
- **지원자가 직접 확인하고 수정한 부분:** (제출 전 작성)
