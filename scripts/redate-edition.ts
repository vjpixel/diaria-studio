#!/usr/bin/env tsx
/**
 * redate-edition.ts (#15129)
 *
 * Muda a data de uma edição já produzida (ex.: a 261209 que foi produzida como
 * 261210). DRY-RUN por padrão: imprime o plano e não toca nada. Com `--apply`:
 *
 *   1. KV do Worker do É IA?: apaga o gabarito e os agregados gravados na data
 *      antiga (`correct:`, `eiameta:`, `stats:`… — ver `planKvCleanup`). Se
 *      houver voto registrado na data antiga, nada é apagado e o script para
 *      antes de mexer no disco (exit 3).
 *   2. Disco: tira `06-public-images.json` e `_internal/.close-poll-done.json`
 *      para `_internal/_forensic/` (com a data antiga no nome), troca o token
 *      AAMMDD antigo pelo novo nos arquivos de texto da edição (fora de
 *      `_forensic/`), renomeia a pasta e corrige `data/intentional-errors.jsonl`.
 *      Falha no meio do disco (Google Drive segurando arquivo) sai 1 com o
 *      que já foi feito e os passos para concluir (#15157).
 *   3. Imprime os passos seguintes, que NÃO roda: refazer o pré-render (com o
 *      upload das imagens na chave nova) e o `close-poll.ts` da data nova.
 *
 * A data ISO (`2026-12-10`) não é trocada — aparece em data de notícia e de
 * imagem —, só listada para revisão.
 *
 * Uso:
 *   npx tsx scripts/redate-edition.ts --from 261210 --to 261209            # plano
 *   npx tsx scripts/redate-edition.ts --from 261210 --to 261209 --apply    # executa
 *
 * Flags:
 *   --apply                      executa (sem ela, dry-run)
 *   --skip-kv                    não lê nem limpa o KV (só o disco)
 *   --editions-dir <dir>         raiz das edições (default data/editions; testes)
 *   --intentional-errors-jsonl <f>  default data/intentional-errors.jsonl (testes)
 *
 * KV: API REST da Cloudflare com CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
 * (Doppler/.env). Sem as duas no dry-run, o plano do KV sai sem a leitura; no
 * `--apply` é erro (use `--skip-kv` e limpe o KV depois).
 *
 * Exit: 0 ok · 1 bloqueio/erro · 2 uso · 3 voto na data antiga (nada aplicado).
 */

import "dotenv/config";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { createKvRestOps, type KvOps } from "./lib/cloudflare-kv-rest.ts";
import {
  applyRedatePlan,
  planKvCleanup,
  planRedate,
  RedateApplyError,
  recoverySteps,
  runKvCleanup,
  type ApplyFsOps,
  type KvCleanupReport,
  type RedatePlan,
} from "./lib/redate-edition.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POLL_KV_NAMESPACE_ID = process.env.POLL_KV_NAMESPACE_ID ?? "72784da4ae39444481eb422ebac357c6";

export interface CliArgs {
  from?: string;
  to?: string;
  apply: boolean;
  skipKv: boolean;
  editionsDir?: string;
  intentionalErrorsJsonl?: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const out: CliArgs = { apply: false, skipKv: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} exige um valor`);
      return v;
    };
    if (a === "--from") out.from = next();
    else if (a === "--to") out.to = next();
    else if (a === "--apply") out.apply = true;
    else if (a === "--skip-kv") out.skipKv = true;
    else if (a === "--editions-dir") out.editionsDir = next();
    else if (a === "--intentional-errors-jsonl") out.intentionalErrorsJsonl = next();
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`flag desconhecida: ${a}`);
  }
  return out;
}

const USAGE =
  "Uso: redate-edition.ts --from AAMMDD --to AAMMDD [--apply] [--skip-kv] " +
  "[--editions-dir DIR] [--intentional-errors-jsonl FILE]";

export function formatPlan(plan: RedatePlan): string {
  const lines: string[] = [];
  lines.push(`Redatar edição ${plan.from} → ${plan.to}`);
  if (plan.srcDir) lines.push(`  pasta: ${plan.srcDir} → ${plan.dstDir}`);
  for (const b of plan.blockers) lines.push(`  BLOQUEIO: ${b}`);
  if (plan.quarantine.length > 0) {
    lines.push("  Para _internal/_forensic/ (refeitos depois):");
    for (const q of plan.quarantine) lines.push(`    ${q.fromRel} → ${q.toRel}`);
  }
  if (plan.textEdits.length > 0) {
    const total = plan.textEdits.reduce((s, e) => s + e.count, 0);
    lines.push(`  Troca de ${plan.from} por ${plan.to}: ${total} ocorrência(s) em ${plan.textEdits.length} arquivo(s)`);
    for (const e of plan.textEdits) lines.push(`    ${e.relPath} (${e.count})`);
  }
  if (plan.jsonl) {
    lines.push(`  ${plan.jsonl.path}: edition ${plan.from} → ${plan.to} na(s) linha(s) ${plan.jsonl.lines.join(", ")}`);
  }
  if (plan.isoMentions.length > 0) {
    lines.push("  Data ISO antiga (NÃO trocada, revisar):");
    for (const e of plan.isoMentions) lines.push(`    ${e.relPath} (${e.count})`);
  }
  for (const w of plan.warnings) lines.push(`  aviso: ${w}`);
  return lines.join("\n");
}

export function formatKvReport(from: string, report: KvCleanupReport | null, apply: boolean): string {
  if (report === null) {
    return `  KV do É IA? (sem leitura): apagaria se existirem ${planKvCleanup(from).join(", ")}`;
  }
  const lines: string[] = [];
  if (report.votes.length > 0) {
    lines.push(
      `  KV do É IA?: ${report.votes.length} voto(s) na data antiga (${report.votes.slice(0, 5).join(", ")}${report.votes.length > 5 ? ", …" : ""}) — nada apagado. ` +
        "Decida antes (purge-leaderboard.ts para contas de teste) e rode de novo.",
    );
    return lines.join("\n");
  }
  if (report.present.length === 0) lines.push("  KV do É IA?: nenhuma chave da data antiga (nada a limpar)");
  else if (apply) lines.push(`  KV do É IA?: apagadas ${report.deleted.join(", ")}`);
  else lines.push(`  KV do É IA?: apagaria ${report.present.join(", ")}`);
  return lines.join("\n");
}

export interface MainDeps {
  /** Cliente do KV; `null` = sem credencial. Injetado nos testes. */
  kvFactory: () => Pick<KvOps, "list" | "get" | "delete"> | null;
  log: (s: string) => void;
  err: (s: string) => void;
  /** Ops de disco do apply; só os testes injetam (falha simulada, #15157). */
  applyFs: ApplyFsOps;
}

function defaultKvFactory(): Pick<KvOps, "list" | "get" | "delete"> | null {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !accountId) return null;
  return createKvRestOps({ accountId, token, namespaceId: POLL_KV_NAMESPACE_ID });
}

export async function main(argv: string[], deps: Partial<MainDeps> = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const kvFactory = deps.kvFactory ?? defaultKvFactory;

  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    err(`[redate-edition] ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    log(USAGE);
    return 0;
  }
  if (!args.from || !args.to) {
    err(`[redate-edition] --from e --to são obrigatórios\n${USAGE}`);
    return 2;
  }

  const editionsRoot = args.editionsDir ? resolve(process.cwd(), args.editionsDir) : resolve(ROOT, "data", "editions");
  const intentionalErrorsPath = args.intentionalErrorsJsonl
    ? resolve(process.cwd(), args.intentionalErrorsJsonl)
    : resolve(ROOT, "data", "intentional-errors.jsonl");

  const plan = planRedate({ from: args.from, to: args.to, editionsRoot, intentionalErrorsPath });
  log(args.apply ? "[redate-edition] --apply" : "[redate-edition] DRY-RUN (nada é alterado; use --apply)");
  log(formatPlan(plan));
  if (plan.blockers.length > 0) {
    err("[redate-edition] plano com bloqueio — nada aplicado.");
    return 1;
  }

  // KV antes do disco: se a limpeza falhar ou houver voto, o disco fica
  // intacto e a mesma linha de comando pode ser repetida. O inverso (disco
  // falhando depois do KV limpo) é tratado no apply abaixo (#15157).
  let kvDeleted: string[] = [];
  if (args.skipKv) {
    log("  KV do É IA?: pulado (--skip-kv)");
  } else {
    const kv = kvFactory();
    if (kv === null) {
      if (args.apply) {
        err(
          "[redate-edition] CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID ausentes: sem acesso ao KV do É IA?. " +
            "Defina as duas ou rode com --skip-kv (e limpe o gabarito antigo depois).",
        );
        return 1;
      }
      log(formatKvReport(args.from, null, false));
    } else {
      let report: KvCleanupReport;
      try {
        report = await runKvCleanup(kv, args.from, args.apply);
      } catch (e) {
        err(`[redate-edition] falha no KV do É IA?: ${(e as Error).message} — disco não alterado.`);
        return 1;
      }
      log(formatKvReport(args.from, report, args.apply));
      kvDeleted = report.deleted;
      if (report.skipped === "votes_present") return 3;
      // Gabarito no KV sem o marker local (marker já movido à mão): o
      // close-poll da data nova continua necessário.
      if (!plan.hadClosePoll && report.present.includes(`correct:${args.from}`)) {
        plan.nextSteps.push(`Gravar o gabarito do É IA? na data nova: npx tsx scripts/close-poll.ts --edition ${args.to}`);
      }
    }
  }

  if (args.apply) {
    let r;
    try {
      r = deps.applyFs ? applyRedatePlan(plan, deps.applyFs) : applyRedatePlan(plan);
    } catch (e) {
      if (!(e instanceof RedateApplyError)) throw e;
      // #15157: o KV já foi limpo antes do disco. Sem isto, a exceção subia
      // crua, sem dizer o que já tinha sido feito e sem os próximos passos.
      const p = e.partial;
      err(`[redate-edition] ${e.message}`);
      err(
        "[redate-edition] o que JÁ foi feito: " +
          `${kvDeleted.length > 0 ? `KV apagado (${kvDeleted.join(", ")}); ` : ""}` +
          `${p.quarantined} arquivo(s) em _forensic, ${p.replacements} troca(s) em ${p.filesRewritten} arquivo(s), ` +
          `pasta ${p.renamed ? `renomeada para ${plan.dstDir}` : `ainda em ${plan.srcDir}`}, ${p.jsonlLines} linha(s) do JSONL.`,
      );
      err("Para concluir:");
      for (const s of [...recoverySteps(plan, e), ...plan.nextSteps]) err(`  - ${s}`);
      return 1;
    }
    log(
      `[redate-edition] aplicado: ${r.replacements} troca(s) em ${r.filesRewritten} arquivo(s), ` +
        `${r.quarantined} arquivo(s) em _forensic, ${r.jsonlLines} linha(s) do JSONL; pasta em ${plan.dstDir}`,
    );
  }
  if (plan.nextSteps.length > 0) {
    log(args.apply ? "Próximos passos (não executados):" : "Depois do --apply (não executados por este script):");
    for (const s of plan.nextSteps) log(`  - ${s}`);
  }
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "redate-edition.ts", ["apply"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[redate-edition] erro: ${(e as Error).stack ?? e}`);
      process.exit(1);
    },
  );
}
