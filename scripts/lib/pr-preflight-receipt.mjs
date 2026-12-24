// Comprovante do preflight de PR rodado à mão (#16701).
//
// Sob carga, o preflight do hook `block-pr-create-preflight.mjs` pode passar do
// teto. O hook então nega o `gh pr create` e pede a conferência à mão (sem
// teto), com `--receipt`: quando ela sai sem nada a negar, grava um comprovante
// no diretório temporário do usuário, que o hook aceita na nova tentativa (só
// quando estoura de novo). A chave prende o comprovante ao checkout, ao commit
// do HEAD, à base e ao corpo da PR: mudou qualquer um, não vale.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RECEIPT_TTL_MS = 30 * 60_000;
export const RECEIPT_DIR = join(tmpdir(), "diaria-pr-preflight");

function normalizeRoot(root) {
  let p = root;
  try {
    p = realpathSync.native(root);
  } catch {
    // caminho ilegível: usa o texto recebido
  }
  p = p.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

export function receiptKey({ root, head, base, body }) {
  const parts = [normalizeRoot(root), head, base, String(body).replace(/\r\n/g, "\n").trim()];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Grava o comprovante; lança em falha (quem chama avisa). */
export function writeReceipt(input, { warn = [], dir = RECEIPT_DIR, now = Date.now() } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${receiptKey(input)}.json`), JSON.stringify({ at: now, warn }), "utf8");
}

/** Comprovante vivo para esta chave (`{ at, warn }`), ou `null`. */
export function readReceipt(input, { dir = RECEIPT_DIR, now = Date.now() } = {}) {
  try {
    const r = JSON.parse(readFileSync(join(dir, `${receiptKey(input)}.json`), "utf8"));
    if (typeof r?.at !== "number" || !Array.isArray(r.warn)) return null;
    return now - r.at >= 0 && now - r.at <= RECEIPT_TTL_MS ? r : null;
  } catch {
    return null;
  }
}
