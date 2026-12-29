import { pickFault, replyWithFault } from "@/mock/faults";
import { cancel, getVendorDb } from "@/mock/vendor";

export async function POST(_request: Request, { params }: { params: Promise<{ order_no: string }> }) {
  const { order_no } = await params;
  return replyWithFault(pickFault(), () => cancel(getVendorDb(), order_no));
}
