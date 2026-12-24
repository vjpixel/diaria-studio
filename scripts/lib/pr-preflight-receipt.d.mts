export const RECEIPT_TTL_MS: number;
export const RECEIPT_DIR: string;
export interface ReceiptInput {
  root: string;
  head: string;
  base: string;
  body: string;
}
export function receiptKey(input: ReceiptInput): string;
export function writeReceipt(input: ReceiptInput, opts?: { warn?: string[]; dir?: string; now?: number }): void;
export function readReceipt(input: ReceiptInput, opts?: { dir?: string; now?: number }): { at: number; warn: string[] } | null;
