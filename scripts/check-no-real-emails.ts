/**
 * check-no-real-emails.ts (#16383)
 *
 * Varre a árvore versionada INTEIRA (inclusive `test/`) e falha quando aparece
 * um endereço de e-mail fora de `scripts/lib/email-allowlist.mjs`. O repo é
 * público. A saída mostra o endereço mascarado, para o log da CI não virar
 * mais uma cópia.
 *
 * Uso: npx tsx scripts/check-no-real-emails.ts
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule } from "./lib/cli-args.ts";
import { isAllowedEmail } from "./lib/email-allowlist.mjs";
// @ts-expect-error hook .mjs sem declaração de tipos
import { STRUCTURAL_EMAIL_EXEMPTIONS, extractStructurallyExemptEmails } from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export type Finding = { file: string; line: number; email: string };

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  return `${local.slice(0, 2)}***@${domain}`;
}

/** Pure: endereços fora da allowlist no conteúdo de um arquivo. */
export function findDisallowedEmails(file: string, content: string): Finding[] {
  if (!content.includes("@") || content.includes("\0")) return [];
  const exempt = new Set<string>();
  for (const rule of STRUCTURAL_EMAIL_EXEMPTIONS as { file: string; jsonPath: string[]; shape?: string }[]) {
    if (rule.file !== file) continue;
    for (const e of extractStructurallyExemptEmails(content, rule.jsonPath, rule.shape) ?? []) exempt.add(e);
  }
  const out: Finding[] = [];
  content.split("\n").forEach((text, i) => {
    for (const m of text.matchAll(EMAIL)) {
      const email = m[0].toLowerCase();
      if (!isAllowedEmail(email) && !exempt.has(email)) out.push({ file, line: i + 1, email });
    }
  });
  return out;
}

/** Varre `files` (default: tudo que o git versiona) a partir de `root`. */
export function scanTree(root: string, files?: string[]): Finding[] {
  const list =
    files ??
    execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  return list.flatMap((file) => {
    let content: string;
    try {
      content = readFileSync(resolve(root, file), "utf8");
    } catch (err) {
      // apagado no working tree ou submódulo: nada a ler
      if (["ENOENT", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
      throw err;
    }
    return findDisallowedEmails(file, content);
  });
}

if (isMainModule(import.meta.url)) {
  const findings = scanTree(resolve(import.meta.dirname, ".."));
  if (findings.length > 0) {
    console.error(`[#16383] ${findings.length} endereço(s) fora da allowlist (scripts/lib/email-allowlist.mjs):`);
    for (const f of findings) console.error(`  ${f.file}:${f.line} ${maskEmail(f.email)}`);
    console.error("Troque por um endereço de example.com; endereço de pessoa real nunca entra no repo.");
    process.exit(1);
  }
  console.log("[#16383] nenhum endereço fora da allowlist.");
}
