import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "상품권 주문",
  description: "외부 발송사 API 연동 주문 서버",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
