// Comprovante do typecheck de PR rodado à mão (#16726).
//
// Quando o `tsc` passa do teto do hook `block-pr-create-tsc-failure.mjs`, a
// conferência é feita por `scripts/check-pr-create-typecheck.ts` e o hook
// aceita o comprovante dela. Grava e lê pelo mesmo mecanismo do preflight
// (`pr-preflight-receipt.mjs`: 30 min, checkout + HEAD na chave). A base é um
// rótulo que nenhum `origin/...` produz, para um comprovante nunca valer pelo
// outro.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const TYPECHECK_RECEIPT_BASE = "tsc --noEmit";

/** O que muda o veredito do `tsc` (mesma régua de `isTypecheckRelevantPath` do hook). */
const PATHSPECS = ["*.ts", "*.mts", "*.cts", "*.tsx", "*.json"];

function git(args, cwd, spawnFn) {
  const r = spawnFn("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 32 * 1024 * 1024 });
  return !r || r.error || r.status !== 0 ? null : String(r.stdout ?? "");
}

/**
 * Entrada do comprovante para o estado atual do checkout, ou `null` se o git
 * não respondeu. O `tsc` lê a árvore, não o HEAD: o que está modificado ou não
 * rastreado entra na chave pelo conteúdo, então editar depois de conferir
 * invalida o comprovante.
 */
export function typecheckReceiptInput(cwd, spawnFn = spawnSync, readFile = readFileSync) {
  const head = git(["rev-parse", "HEAD"], cwd, spawnFn)?.trim();
  const diff = git(["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv", "--", ...PATHSPECS], cwd, spawnFn);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...PATHSPECS], cwd, spawnFn);
  if (!head || diff === null || untracked === null) return null;
  const hash = createHash("sha256").update(diff);
  try {
    for (const path of untracked.split("\0").filter(Boolean).sort()) {
      const content = readFile(join(cwd, path));
      hash.update(`\0${path}\0${content.length}\0`).update(content);
    }
  } catch {
    return null;
  }
  return { root: cwd, head, base: TYPECHECK_RECEIPT_BASE, body: hash.digest("hex") };
}
