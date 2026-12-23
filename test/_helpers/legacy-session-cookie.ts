/** Valor de cookie no formato anterior ao #16374: HMAC sobre `{email}|{expiry}`, sem contexto. */
import { createHmac } from "node:crypto";

export function legacySessionCookie(secret: string, email: string, ttlSec: number, nowMs: number = Date.now()): string {
  const message = `${email}|${Math.floor(nowMs / 1000) + ttlSec}`;
  return `${message}|${createHmac("sha256", secret).update(message).digest("hex")}`;
}
