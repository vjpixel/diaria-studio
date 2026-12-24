/**
 * scripts/verify-scheduled-email.ts (#16654)
 *
 * SÓ LEITURA. Lê o conteúdo dos e-mails já AGENDADOS na Brevo e no Kit e
 * compara com o esperado: o que tem de estar (`--expect`) e o que não pode
 * mais estar (`--forbid`). Caso que motivou: em 08/12 o envio da Clarice das
 * 6h saiu com o box antigo, porque as campanhas já agendadas não tinham sido
 * atualizadas depois da troca aprovada.
 *
 * Cada texto é procurado, sem diferenciar maiúsculas, no HTML (com `&amp;`
 * decodificado) e no texto visível.
 *
 * Uso:
 *   npx tsx scripts/verify-scheduled-email.ts --brevo clarice --kit diaria \
 *     --expect "Título do box novo" --forbid "Título do box antigo" \
 *     [--name-contains "Clarice 2611"] [--subject-contains X] [--until AAAA-MM-DD]
 *
 *   --brevo clarice|diaria   campanhas `queued` (e `suspended`) da conta; repetível
 *   --kit diaria|cursos      broadcasts `scheduled` da conta; repetível
 *
 * Exit: 0 = todos os agendados lidos conferem; 2 = divergência; 3 = NÃO
 * VERIFICADO (nenhum agendado, conteúdo ausente, fonte ilegível ou sem
 * `--expect`/`--forbid`); 1 = uso.
 *
 * Cota: a listagem da Brevo já traz `htmlContent` (conferido em resposta real
 * de 24/12/2026), então o custo é 1 GET por 50 campanhas + 1 das suspensas,
 * longe das 100 requisições por hora da conta.
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
import { fetchCampaignsByStatus, type BrevoCampaignStatus } from "./lib/brevo-client.ts";
import { getBroadcast, listAllBroadcasts } from "./lib/kit-client.ts";
import { isMainModule } from "./lib/cli-args.ts";

export interface ScheduledEmail {
  source: string;
  id: number;
  label: string;
  scheduledAt: string | null;
  html: string | null;
}

export interface EmailCheck {
  source: string;
  id: number;
  label: string;
  scheduledAt: string | null;
  status: "ok" | "divergente" | "nao_verificado";
  missing: string[];
  forbidden: string[];
}

export interface VerifyReport {
  verdict: "ok" | "divergente" | "nao_verificado";
  checks: EmailCheck[];
  warnings: string[];
  notVerified: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#38": "&", "#x26": "&", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|nbsp|#39|#38|#x26);/gi, (_m, e: string) => ENTITIES[e.toLowerCase()]);
}

const fold = (s: string): string => s.normalize("NFC").replace(/\s+/g, " ").toLowerCase();

export function containsText(html: string, needle: string): boolean {
  const n = fold(needle).trim();
  if (fold(decodeEntities(html)).includes(n)) return true;
  const visible = decodeEntities(html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " "));
  return fold(visible).includes(n);
}

export function checkScheduled(
  emails: ScheduledEmail[],
  expect: string[],
  forbid: string[],
  sourceErrors: string[] = [],
  warnings: string[] = [],
): VerifyReport {
  const checks: EmailCheck[] = emails.map((e) => {
    const base = { source: e.source, id: e.id, label: e.label, scheduledAt: e.scheduledAt };
    if (!e.html) return { ...base, status: "nao_verificado", missing: [], forbidden: [] };
    const missing = expect.filter((t) => !containsText(e.html!, t));
    const forbidden = forbid.filter((t) => containsText(e.html!, t));
    return { ...base, status: missing.length || forbidden.length ? "divergente" : "ok", missing, forbidden };
  });
  const notVerified = [...sourceErrors];
  if (expect.length + forbid.length === 0) notVerified.push("sem --expect/--forbid: só listagem, nada comparado");
  if (emails.length === 0) notVerified.push("nenhum envio agendado encontrado com esses filtros");
  for (const c of checks) if (c.status === "nao_verificado") notVerified.push(`${c.source} ${c.id}: sem conteúdo na resposta da API`);
  const verdict = checks.some((c) => c.status === "divergente") ? "divergente" : notVerified.length ? "nao_verificado" : "ok";
  return { verdict, checks, warnings, notVerified };
}

export interface Filters {
  nameContains?: string;
  subjectContains?: string;
  until?: string;
}

interface Args extends Filters {
  brevo: string[];
  kit: string[];
  expect: string[];
  forbid: string[];
}

const BREVO_KEYS: Record<string, string> = { clarice: "BREVO_CLARICE_API_KEY", diaria: "BREVO_DIARIA_API_KEY" };
const KIT_KEYS: Record<string, string> = { diaria: "KIT_API_KEY", cursos: "KIT_CURSOS_API_KEY" };

export function parseArgs(argv: string[]): Args {
  const args: Args = { brevo: [], kit: [], expect: [], forbid: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.trim() === "" || value.startsWith("--")) throw new Error(`${flag} exige um valor`);
    if (flag === "--brevo" && BREVO_KEYS[value]) args.brevo.push(value);
    else if (flag === "--kit" && KIT_KEYS[value]) args.kit.push(value);
    else if (flag === "--expect") args.expect.push(value);
    else if (flag === "--forbid") args.forbid.push(value);
    else if (flag === "--name-contains") args.nameContains = value;
    else if (flag === "--subject-contains") args.subjectContains = value;
    else if (flag === "--until" && !Number.isNaN(Date.parse(value))) args.until = value;
    else throw new Error(`flag ou valor inválido: ${flag} ${value}`);
  }
  if (!args.brevo.length && !args.kit.length) throw new Error("informe ao menos um --brevo clarice|diaria ou --kit diaria|cursos");
  return args;
}

export interface Deps {
  env: Record<string, string | undefined>;
  brevoList: typeof fetchCampaignsByStatus;
  kitList: typeof listAllBroadcasts;
  kitGet: typeof getBroadcast;
}

export async function run(args: Args, deps: Deps): Promise<VerifyReport> {
  const emails: ScheduledEmail[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const has = (hay: string | undefined, needle?: string) => !needle || fold(hay ?? "").includes(fold(needle));
  // `--until AAAA-MM-DD` inclui o dia inteiro, em UTC. Envio sem data nunca é filtrado.
  const limit = args.until ? Date.parse(args.until.length === 10 ? `${args.until}T23:59:59Z` : args.until) : null;
  const inWindow = (at: string | null | undefined) => limit === null || !at || Date.parse(at) <= limit;

  for (const account of args.brevo) {
    const source = `brevo:${account}`;
    const key = deps.env[BREVO_KEYS[account]];
    if (!key) {
      errors.push(`${source}: ${BREVO_KEYS[account]} ausente`);
      continue;
    }
    try {
      for (const status of ["queued", "suspended"] as BrevoCampaignStatus[]) {
        const campaigns = await deps.brevoList(key, status);
        for (const c of campaigns) {
          const raw = c as typeof c & { htmlContent?: string };
          if (!has(raw.name, args.nameContains) || !has(raw.subject, args.subjectContains)) continue;
          if (status === "suspended") {
            warnings.push(`${source} ${raw.id} "${raw.name}" está suspensa: não sai sozinha e não foi comparada`);
          } else if (inWindow(raw.scheduledAt)) {
            emails.push({ source, id: raw.id ?? 0, label: raw.name ?? "", scheduledAt: raw.scheduledAt ?? null, html: raw.htmlContent || null });
          }
        }
      }
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
    }
  }

  for (const account of args.kit) {
    const source = `kit:${account}`;
    const apiKey = deps.env[KIT_KEYS[account]];
    if (!apiKey) {
      errors.push(`${source}: ${KIT_KEYS[account]} ausente`);
      continue;
    }
    try {
      const config = { apiKey };
      const { broadcasts, truncated } = await deps.kitList({ status: "scheduled", includeContent: true, config });
      if (truncated) errors.push(`${source}: listagem truncada`);
      for (const b of broadcasts) {
        if (b.status !== "scheduled" && b.status !== "sending") continue;
        // Kit não tem nome interno: os dois filtros caem no assunto.
        if (!has(b.subject, args.nameContains) || !has(b.subject, args.subjectContains) || !inWindow(b.send_at)) continue;
        let html = (b as typeof b & { content?: string | null }).content ?? null;
        if (!html) html = (await deps.kitGet(b.id, config)).content;
        emails.push({ source, id: b.id, label: b.subject, scheduledAt: b.send_at, html: html || null });
      }
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
    }
  }

  return checkScheduled(emails, args.expect, args.forbid, errors, warnings);
}

export function formatReport(r: VerifyReport): string {
  const lines = r.checks.map((c) => {
    const detail = [...c.missing.map((t) => `falta "${t}"`), ...c.forbidden.map((t) => `ainda tem "${t}"`)].join("; ");
    return `${c.status.padEnd(14)} ${c.source} ${c.id} ${c.scheduledAt ?? "sem data"} "${c.label}"${detail ? ` (${detail})` : ""}`;
  });
  for (const w of r.warnings) lines.push(`aviso: ${w}`);
  for (const n of r.notVerified) lines.push(`não verificado: ${n}`);
  lines.push(`veredito: ${r.verdict} (${r.checks.length} agendado(s) lido(s))`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[verify-scheduled-email] ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  loadProjectEnv();
  const report = await run(args, { env: process.env, brevoList: fetchCampaignsByStatus, kitList: listAllBroadcasts, kitGet: getBroadcast });
  console.log(formatReport(report));
  process.exitCode = report.verdict === "ok" ? 0 : report.verdict === "divergente" ? 2 : 3;
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[verify-scheduled-email] ${(e as Error).message}`);
    process.exitCode = 3;
  });
}
