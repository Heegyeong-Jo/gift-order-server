import { pickFault, replyWithFault } from "@/mock/faults";
import { getVendorDb, lookup } from "@/mock/vendor";

export async function GET(_request: Request, { params }: { params: Promise<{ order_no: string }> }) {
  const { order_no } = await params;
  return replyWithFault(pickFault(), () => lookup(getVendorDb(), order_no));
}
