#!/usr/bin/env npx tsx
/**
 * Inclui a pasta real de `data/` em `permissions.additionalDirectories` do
 * `.claude/settings.local.json` (#17306). `data/` é um link para fora do repo,
 * e em modo `auto` o Claude Code pede aprovação para gravar no destino real.
 *
 * Uso, uma vez por máquina, num terminal do editor:
 *   npx tsx scripts/setup-data-permission.ts            # aplica
 *   npx tsx scripts/setup-data-permission.ts --check    # só lê
 *
 * Exit: 0 liberada (ou máquina sem `data/`); 1 falta liberar, ou (no `--check`)
 * liberada sem as regras `deny` de credenciais; 2 erro.
 * Aplicar amplia permissão, então dentro de sessão do Claude ele recusa.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";
refuseDryRunEntrypoint(import.meta.url, "setup-data-permission.ts"); // #17821

/** Só esta pasta: um link apontando para o Drive inteiro liberaria tudo. */
const DATA_DIR_NAME = "diaria-studio-data";

/** `//**` vale no disco todo, inclusive pelo caminho real de `data/`; o `*` final pega as cópias (conflito, por máquina). */
export const CREDENTIAL_DENY_RULES = ["Read(//**/.credentials*)", "Read(//**/.fb-credentials*)"];

/** Regras de `CREDENTIAL_DENY_RULES` ausentes do settings do projeto. Ilegível conta como todas ausentes. */
function missingCredentialDeny(root: string): string[] {
  try {
    const deny: unknown = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"))?.permissions?.deny;
    return CREDENTIAL_DENY_RULES.filter((rule) => !Array.isArray(deny) || !deny.includes(rule));
  } catch {
    return CREDENTIAL_DENY_RULES;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** Settings com `target` liberado, ou `null` se já estava. Lança em formato inesperado, em vez de sobrescrever. */
export function withDataDirectory(
  settings: unknown,
  target: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> | null {
  if (!isRecord(settings)) throw new Error("não é um objeto JSON");
  const permissions = settings.permissions ?? {};
  if (!isRecord(permissions)) throw new Error("`permissions` não é um objeto");
  const dirs = permissions.additionalDirectories ?? [];
  if (!Array.isArray(dirs)) throw new Error("`permissions.additionalDirectories` não é uma lista");
  if (dirs.some((d) => typeof d === "string" && samePath(d, target, platform))) return null;
  return { ...settings, permissions: { ...permissions, additionalDirectories: [...dirs, target] } };
}

export function runDataPermission(
  root: string,
  opts: { check: boolean; byEditor: boolean; realpath?: (p: string) => string },
): { code: 0 | 1 | 2; message: string } {
  const link = join(root, "data");
  if (!existsSync(link)) return { code: 0, message: `sem data/ acessível em ${root}: nada a liberar` };
  const target = (opts.realpath ?? realpathSync.native)(link);
  if (samePath(target, link, process.platform)) return { code: 0, message: "data/ é uma pasta do próprio repo: nada a liberar" };
  if (basename(target) !== DATA_DIR_NAME) {
    return { code: 2, message: `data/ aponta para ${target}, que não é a pasta ${DATA_DIR_NAME}: nada foi liberado` };
  }
  const file = join(root, ".claude", "settings.local.json");
  let next: Record<string, unknown> | null;
  try {
    next = withDataDirectory(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}, target);
  } catch (err) {
    return { code: 2, message: `${file} ilegível (${(err as Error).message}): nada foi alterado` };
  }
  if (!next) {
    const missing = opts.check ? missingCredentialDeny(root) : [];
    if (missing.length) {
      return { code: 1, message: `${target} está liberada, mas faltam no settings do projeto as regras deny ${missing.join(" e ")}: atualize o checkout` };
    }
    return { code: 0, message: `${target} já está liberada` };
  }
  if (opts.check) {
    return { code: 1, message: `${target} não está liberada: rode \`npx tsx scripts/setup-data-permission.ts\` num terminal seu e reabra a sessão` };
  }
  if (!opts.byEditor) {
    return { code: 2, message: "aplicar amplia permissão: rode num terminal seu, fora da sessão do Claude" };
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { code: 0, message: `${target} liberada em ${file}: reabra a sessão do Claude para valer` };
}

function main(): number {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check");
  if (unknown.length) {
    console.error(`Uso: setup-data-permission.ts [--check] (argumento desconhecido: ${unknown.join(" ")})`);
    return 2;
  }
  const r = runDataPermission(resolveMainCheckoutRoot(), {
    check: args.includes("--check"),
    // O Bash de um agente não tem terminal interativo, mesmo sem a variável do Claude Code.
    byEditor: !process.env.CLAUDECODE && Boolean(process.stdin.isTTY),
  });
  (r.code === 0 ? console.log : console.error)(`setup-data-permission: ${r.message}`);
  return r.code;
}

if (isMainModule(import.meta.url)) runCli(main, { errorCode: 2 });
