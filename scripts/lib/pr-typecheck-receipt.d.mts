import type { ReceiptInput } from "./pr-preflight-receipt.mjs";
export const TYPECHECK_RECEIPT_BASE: string;
export function typecheckReceiptInput(
  cwd: string,
  spawnFn?: (...args: never[]) => unknown,
  readFile?: (path: string) => Uint8Array | string,
): ReceiptInput | null;
