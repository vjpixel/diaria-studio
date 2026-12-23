/**
 * check-no-real-emails.ts (#16383)
 *
 * Varre a árvore versionada INTEIRA (inclusive `test/`) e falha quando aparece
 * um endereço de e-mail fora de `scripts/lib/email-allowlist.mjs`. O repo é
 * público. A saída mostra só arquivo e linha, para o log da CI não virar mais
 * uma cópia (#16513). `@` codificado (URL, escape, entidade) conta como `@`.
 *
 * A mesma passada reprova IP público em `test/`, `scripts/`, `docs/`,
 * `workers/`, `hermes/` e `.claude/` (`lib/public-ip-scan.ts`).
 *
 * Uso: npx tsx scripts/check-no-real-emails.ts
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule } from "./lib/cli-args.ts";
import { isAllowedEmail } from "./lib/email-allowlist.mjs";
import { findPublicIps, type IpFinding } from "./lib/public-ip-scan.ts";
// @ts-expect-error hook .mjs sem declaração de tipos
import { EMAIL_RE, STRUCTURAL_EMAIL_EXEMPTIONS, extractStructurallyExemptEmails } from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";

// mesma regex do hook e do pre-push, para os três concordarem
const EMAIL = new RegExp(EMAIL_RE as RegExp, "g");

export type Finding = { file: string; line: number; email: string };

/**
 * `@` escrito de outra forma: URL (`%40`, inclusive recodificado), escape de
 * string (`\u0040`, `\u{40}`, `\x40`) e entidade HTML (#16513).
 */
const ENCODED_AT = /%(?:25)*40|\\+u0040|\\+u\{0*40\}|\\+x40|&#0*64;|&#x0*40;|&commat;/gi;

/** Pure: troca cada forma codificada de `@` pelo caractere, sem mexer nas linhas. */
export function decodeAtSigns(content: string): string {
  return content.replace(ENCODED_AT, "@");
}

/** Pure: endereços fora da allowlist no conteúdo de um arquivo. */
export function findDisallowedEmails(file: string, content: string): Finding[] {
  const decoded = decodeAtSigns(content);
  if (!decoded.includes("@")) return [];
  const exempt = new Set<string>();
  for (const rule of STRUCTURAL_EMAIL_EXEMPTIONS as { file: string; jsonPath: string[]; shape?: string }[]) {
    if (rule.file !== file) continue;
    for (const e of extractStructurallyExemptEmails(content, rule.jsonPath, rule.shape) ?? []) exempt.add(e);
  }
  const out: Finding[] = [];
  decoded.split("\n").forEach((text, i) => {
    for (const m of text.matchAll(EMAIL)) {
      const email = m[0].toLowerCase();
      if (!isAllowedEmail(email) && !exempt.has(email)) out.push({ file, line: i + 1, email });
    }
  });
  return out;
}

/** Extensões que não carregam texto: as únicas puladas. */
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|avif|ico|ttf|otf|woff2?|eot|wav|mp3|mp4|mov|webm|pdf|zip|gz)$/i;

/** Pure: texto de um arquivo (UTF-8 ou UTF-16, com ou sem BOM). */
export function decodeText(buf: Buffer): string {
  const even = buf.length - (buf.length % 2);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2, even).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2, even)).swap16().toString("utf16le");
  const text = buf.toString("utf8");
  if (!text.includes("\0")) return text;
  // UTF-16 sem BOM: muitos NUL intercalados; sem eles o ASCII volta a casar
  const nuls = text.split("\0").length - 1;
  return nuls > text.length / 5 ? text.replaceAll("\0", "") : text;
}

export type Scan = { findings: Finding[]; ips: IpFinding[]; read: number; nulFiles: string[] };

/** Varre `files` (default: tudo que o git versiona) a partir de `root`. */
export function scanFiles(root: string, files?: string[]): Scan {
  const list =
    files ??
    execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  const scan: Scan = { findings: [], ips: [], read: 0, nulFiles: [] };
  for (const file of list) {
    if (BINARY_EXT.test(file)) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(resolve(root, file));
    } catch (err) {
      // apagado no working tree ou submódulo: nada a ler
      if (["ENOENT", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) continue;
      throw err;
    }
    scan.read++;
    if (buf.includes(0)) scan.nulFiles.push(file);
    const text = decodeText(buf);
    scan.findings.push(...findDisallowedEmails(file, text));
    scan.ips.push(...findPublicIps(file, text));
  }
  return scan;
}

export function scanTree(root: string, files?: string[]): Finding[] {
  return scanFiles(root, files).findings;
}

/** Corpo do CLI: devolve o exit code. */
export function runCheck(root: string, files?: string[], log: (message: string) => void = console.log): number {
  const { findings, ips, read, nulFiles } = scanFiles(root, files);
  log(`[#16383] ${read} arquivo(s) lido(s).`);
  if (nulFiles.length > 0) log(`[#16383] com byte NUL (lidos como texto): ${nulFiles.join(", ")}`);
  if (read === 0) {
    log("[#16383] nenhum arquivo lido: a checagem não rodou.");
    return 1;
  }
  if (findings.length === 0) {
    log("[#16383] nenhum endereço fora da allowlist.");
  } else {
    log(`[#16383] ${findings.length} endereço(s) fora da allowlist (scripts/lib/email-allowlist.mjs):`);
    for (const f of findings) log(`  ${f.file}:${f.line}`);
    log("Troque por um endereço de example.com; endereço de pessoa real nunca entra no repo.");
  }
  if (ips.length > 0) {
    // só arquivo e linha: o log da CI é público
    log(`[#16383] ${ips.length} IP(s) público(s) em test/, scripts/, docs/, workers/, hermes/ ou .claude/:`);
    for (const f of ips) log(`  ${f.file}:${f.line}`);
    log("Use uma faixa de documentação (192.0.2.x, 198.51.100.x, 203.0.113.x, 2001:db8::).");
  }
  return findings.length === 0 && ips.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runCheck(resolve(import.meta.dirname, ".."));
}
