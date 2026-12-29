import { pickFault, replyWithFault } from "@/mock/faults";
import { getVendorDb, issue } from "@/mock/vendor";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  return replyWithFault(pickFault(), () => issue(getVendorDb(), body));
}
