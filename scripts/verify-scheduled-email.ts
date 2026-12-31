/**
 * scripts/verify-scheduled-email.ts (#16654)
 *
 * SÓ LEITURA. Lê o conteúdo dos e-mails já AGENDADOS na Brevo e no Kit e
 * compara com o esperado: o que tem de estar (`--expect`) e o que não pode
 * mais estar (`--forbid`). Caso que motivou: em 08/12 o envio da Clarice das
 * 6h saiu com o box antigo, porque as campanhas já agendadas não tinham sido
 * atualizadas depois da troca aprovada.
 *
 * Compara assunto, texto de prévia e corpo. Comentários HTML são ignorados.
 * Texto é procurado sem diferenciar maiúsculas no que é visível (e nos
 * atributos `href`/`src`, sem casar por prefixo); quando é uma URL, contra cada
 * `href` (mesmo caminho e mesmos valores de parâmetro, não prefixo).
 *
 * Uso:
 *   npx tsx scripts/verify-scheduled-email.ts --brevo clarice --kit diaria \
 *     --expect "Título do box novo" --forbid "Título do box antigo" \
 *     [--name-contains "Clarice 2611"] [--subject-contains X] [--until AAAA-MM-DD]
 *
 *   --brevo clarice|diaria   campanhas `queued` (e `suspended`, só aviso); repetível
 *   --kit diaria|cursos      broadcasts `scheduled` da conta; repetível
 *   --name-contains          nome da campanha; no Kit (sem nome) cai no assunto
 *   --until                  inclui o dia inteiro, em BRT; sem data legível, entra
 *
 * Envio já em processamento não aparece na listagem.
 *
 * `--diff <AAMMDD|edition-dir>` (#17950, sozinho): antes de corrigir a diária já
 * agendada, compara o broadcast do Kit com o re-render do disco (assunto,
 * prévia, texto visível, alt e links; estilo, comentário e espaçamento não
 * contam). Exit 0 = sem diferença; 2 = há diferença; 3 = não comparado (pasta
 * da edição inexistente, `data/` indisponível, sem estado, envio já saiu ou em curso, GET sem
 * conteúdo).
 *
 * Exit: 0 = todos os agendados lidos conferem; 2 = divergência; 3 = NÃO
 * VERIFICADO (nenhum agendado, fonte com tudo fora do filtro, conteúdo
 * ausente, resposta incompleta, cota baixa, fonte ilegível ou sem
 * `--expect`/`--forbid`); 1 = uso.
 *
 * Só GET nas APIs. A lib grava a cota observada da Brevo (arquivo local e KV
 * de ops) e pode abrir ou fechar a issue de IP bloqueado.
 *
 * Cota: a listagem da Brevo já traz `htmlContent` (conferido em resposta real
 * de 24/12/2026, com `count` e `campaigns: []` quando vazia): 1 GET por 50
 * campanhas + 1 das suspensas, e só com folga na cota de 100 por hora.
 */

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { tryResolveEditionDirArg } from "./lib/resolve-edition-dir-arg.ts";
import { describeDataUnavailable, resolveEditionDir } from "./lib/find-current-edition.ts";
import { assertCampaignQuotaHeadroom, brevoGet, refreshCampaignQuotaStateFromKv } from "./lib/brevo-client.ts";
import { getBroadcast, listAllBroadcasts } from "./lib/kit-client.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "verify-scheduled-email.ts"); // #17821

export interface ScheduledEmail {
  source: string;
  id: number;
  label: string;
  scheduledAt: string | null;
  subject?: string;
  preview?: string;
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

export interface Excluded {
  source: string;
  id: number;
  label: string;
  reason: "fora do filtro" | "fora da janela";
}

export interface VerifyReport {
  verdict: "ok" | "divergente" | "nao_verificado";
  checks: EmailCheck[];
  sources: string[];
  excluded: Excluded[];
  warnings: string[];
  notVerified: string[];
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…",
};
const ACCENTS: Record<string, string> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", tilde: "\u0303", uml: "\u0308", cedil: "\u0327" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const accent = /^([a-z])(acute|grave|circ|tilde|uml|cedil)$/i.exec(e);
    if (accent) return (accent[1] + ACCENTS[accent[2].toLowerCase()]).normalize("NFC");
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const fold = (s: string): string =>
  s.normalize("NFC").replace(/[\u00ad\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").toLowerCase();

const BLOCK_TAG = /<\/?(address|article|br|div|h[1-6]|hr|li|ol|p|section|table|tbody|td|th|tr|ul)\b[^>]*>/gi;

/** Texto visível em duas leituras: tag no meio do texto some, ou vira espaço. */
function visibleTexts(html: string): string[] {
  const body = html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ");
  const alts = [...body.matchAll(/\s(?:alt|title)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]);
  const inline = body.replace(BLOCK_TAG, " ").replace(/<[^>]*>/g, "");
  const spaced = body.replace(/<[^>]*>/g, " ");
  return [inline, spaced, ...alts].map((t) => fold(decodeEntities(t)));
}

function links(html: string): string[] {
  return [...html.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => decodeEntities(m[1] ?? m[2]).trim());
}

/** `needle` seguido de algo que não continua o mesmo caminho ou valor. */
function bounded(hay: string, needle: string): boolean {
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (!/^[\p{L}\p{N}_%-]|^\/[\p{L}\p{N}]|^\.[\p{L}\p{N}]/u.test(hay.slice(i + needle.length))) return true;
  }
  return false;
}

function parseUrl(s: string): URL | null {
  try {
    return new URL(s);
  } catch {
    return null;
  }
}

/** Mesma origem e caminho; cada parâmetro pedido com o mesmo valor. Extras no href são aceitos. */
function sameUrl(href: string, wanted: URL): boolean {
  const u = parseUrl(href);
  const path = (x: URL) => x.pathname.replace(/\/+$/, "");
  if (!u || u.origin !== wanted.origin || path(u) !== path(wanted)) return false;
  if (wanted.hash && u.hash !== wanted.hash) return false;
  return [...wanted.searchParams.keys()].every((k) => {
    const want = wanted.searchParams.getAll(k);
    const got = u.searchParams.getAll(k);
    return got.length > 0 && got.every((v) => want.includes(v));
  });
}

export function containsText(html: string, needle: string): boolean {
  const clean = html.replace(/<!--[\s\S]*?(-->|$)/g, "");
  const n = fold(needle).trim();
  const wanted = /^https?:\/\//i.test(needle.trim()) ? parseUrl(needle.trim()) : null;
  if (wanted) return links(clean).some((h) => sameUrl(h, wanted)) || visibleTexts(clean).some((t) => bounded(t, n));
  return visibleTexts(clean).some((t) => t.includes(n)) || links(clean).some((h) => bounded(fold(h), n));
}

/** Assunto e prévia são texto puro: entram antes do corpo, escapados. */
function haystack(e: ScheduledEmail): string {
  const esc = (t = "") => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<p>${esc(e.subject)}</p><p>${esc(e.preview)}</p>${e.html}`;
}

function compare(e: ScheduledEmail, expect: string[], forbid: string[]): { missing: string[]; forbidden: string[] } {
  const hay = haystack(e);
  return { missing: expect.filter((t) => !containsText(hay, t)), forbidden: forbid.filter((t) => containsText(hay, t)) };
}

function describe(found: { missing: string[]; forbidden: string[] }): string {
  return [...found.missing.map((t) => `falta "${t}"`), ...found.forbidden.map((t) => `ainda tem "${t}"`)].join("; ");
}

export function checkScheduled(
  emails: ScheduledEmail[],
  expect: string[],
  forbid: string[],
  extra: { sources?: string[]; excluded?: Excluded[]; warnings?: string[]; errors?: string[] } = {},
): VerifyReport {
  const { sources = [], excluded = [], warnings = [] } = extra;
  const checks: EmailCheck[] = emails.map((e) => {
    const base = { source: e.source, id: e.id, label: e.label, scheduledAt: e.scheduledAt };
    if (!e.html) return { ...base, status: "nao_verificado", missing: [], forbidden: [] };
    const found = compare(e, expect, forbid);
    return { ...base, status: found.missing.length || found.forbidden.length ? "divergente" : "ok", ...found };
  });
  const notVerified = [...(extra.errors ?? [])];
  if (expect.length + forbid.length === 0) notVerified.push("sem --expect/--forbid: só listagem, nada comparado");
  if (emails.length === 0) notVerified.push("nenhum envio agendado lido");
  for (const s of sources) {
    const out = excluded.filter((x) => x.source === s).length;
    if (out && !emails.some((e) => e.source === s)) notVerified.push(`${s}: ${out} agendado(s), todos fora do filtro ou da janela`);
  }
  for (const c of checks) if (c.status === "nao_verificado") notVerified.push(`${c.source} ${c.id}: sem conteúdo na resposta da API`);
  const verdict = checks.some((c) => c.status === "divergente") ? "divergente" : notVerified.length ? "nao_verificado" : "ok";
  return { verdict, checks, sources, excluded, warnings, notVerified };
}

export const exitCodeFor = (verdict: VerifyReport["verdict"]): number => (verdict === "ok" ? 0 : verdict === "divergente" ? 2 : 3);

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

/** `AAAA-MM-DD` de um dia que existe. */
function isDay(v: string): boolean {
  const at = Date.parse(`${v}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(at) && new Date(at).toISOString().startsWith(v);
}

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
    else if (flag === "--until" && isDay(value)) args.until = value;
    else throw new Error(`flag ou valor inválido: ${flag} ${value}`);
  }
  if (!args.brevo.length && !args.kit.length) throw new Error("informe ao menos um --brevo clarice|diaria ou --kit diaria|cursos");
  return args;
}

/** O que o leitor recebe, uma linha por bloco, depois os `alt` e os links. */
function emailLines(subject: string, preview: string, html: string): string[] {
  const flat = html.replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ").replace(/\s+/g, " ");
  const text = flat.replace(BLOCK_TAG, "\n").replace(/<[^>]*>/g, "").split("\n")
    .map((l) => decodeEntities(l).replace(/\s+/g, " ").trim()).filter(Boolean);
  const alts = [...flat.matchAll(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => decodeEntities(m[1] ?? m[2]).trim()).filter(Boolean);
  return [`assunto: ${subject}`, `prévia: ${preview}`, ...text, ...alts.map((a) => `alt: ${a}`), ...links(flat).map((u) => `link: ${u}`)];
}

/** Diff de linhas por LCS: `- ` só no agendado, `+ ` só no disco. Ordem trocada conta. */
function diffLines(before: string[], after: string[]): string[] {
  const lcs = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i++;
      j++;
    } else if (i < before.length && (j === after.length || lcs[i + 1][j] >= lcs[i][j + 1])) out.push(`- ${before[i++]}`);
    else out.push(`+ ${after[j++]}`);
  }
  return out;
}

export interface DiffDeps {
  /** `_internal/newsletter-kit-published.json`, ou `null`. */
  state: { broadcast_id: number; status: string } | null;
  getBroadcast: (id: number) => Promise<{ subject: string; preview_text?: string | null; content?: string | null; status?: string; send_at?: string | null }>;
  /** O mesmo payload que `publish-newsletter-kit.ts` mandaria agora. */
  render: () => { subject: string; previewText: string; html: string };
}

export async function diffScheduled(deps: DiffDeps): Promise<{ exitCode: 0 | 2 | 3; output: string }> {
  const fail = (why: string) => ({ exitCode: 3 as const, output: `não comparado: ${why}` });
  if (!deps.state) return fail("sem _internal/newsletter-kit-published.json (rodar o publisher criaria um 2º broadcast)");
  const live = await deps.getBroadcast(deps.state.broadcast_id);
  const head = `broadcast ${deps.state.broadcast_id}: status=${live.status ?? "?"} send_at=${live.send_at ?? "nenhum"} (estado local: ${deps.state.status})`;
  if (live.status === "completed" || live.status === "sending") return fail(`${head}. O envio já saiu ou está saindo.`);
  if (!live.content) return fail(`${head}. GET sem content.`);
  const now = deps.render();
  const diff = diffLines(emailLines(live.subject, live.preview_text ?? "", live.content), emailLines(now.subject, now.previewText, now.html));
  const lines = [head];
  if (deps.state.status !== "scheduled" || !live.send_at) lines.push("aviso: sem agendamento confirmado nos dois lados; o publisher não garante o horário");
  if (diff.length === 0) return { exitCode: 0, output: [...lines, "sem diferença entre o agendado e o disco"].join("\n") };
  return { exitCode: 2, output: [...lines, ...diff, `${diff.length} linha(s) diferente(s): - agendado, + disco`].join("\n") };
}

/** `AAMMDD` ou caminho da pasta da edição; pasta que não existe tem erro próprio (#18052). */
export function resolveDiffEditionDir(
  arg: string | undefined,
  root: string,
): { ok: true; editionDir: string } | { ok: false; exitCode: 1 | 3; error: string } {
  // #18111: `261231/` (autocomplete do shell) é a mesma edição.
  const raw = (arg ?? "").trim().replace(/^(\d{6})[\\/]+$/, "$1");
  const path = /^\d{6}$/.test(raw) ? resolveEditionDir(resolve(root, "data/editions"), raw) : arg;
  const resolved = tryResolveEditionDirArg(path, { root });
  if (!resolved.ok) {
    // #18111: o resolvedor fala em `--edition-dir`, mas quem chamou digitou `--diff`.
    resolved.error = resolved.error.replaceAll("--edition-dir", "--diff");
    // `data/` desmontado faz o resolvedor recusar o caminho: é "não comparado", não erro de uso.
    const unavailable = path?.trim() ? describeDataUnavailable(root, path.trim()) : null;
    if (unavailable) return { ok: false, exitCode: 3, error: `não comparado: ${resolved.error}` };
    return { ok: false, exitCode: 1, error: resolved.error };
  }
  if (existsSync(resolved.editionDir)) return resolved;
  return { ok: false, exitCode: 3, error: `não comparado: pasta da edição não existe: ${resolved.editionDir}` };
}

async function mainDiff(editionArg: string | undefined): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { readPublishedState, renderKitPayload, loadPlatformConfig } = await import("./publish-newsletter-kit.ts");
  const resolved = resolveDiffEditionDir(editionArg, root);
  if (!resolved.ok) {
    console.error(`[verify-scheduled-email] ${resolved.error}`);
    process.exitCode = resolved.exitCode;
    return;
  }
  loadProjectEnv();
  const apiKey = process.env[KIT_KEYS.diaria];
  if (!apiKey) throw new Error(`${KIT_KEYS.diaria} ausente`);
  const result = await diffScheduled({
    state: readPublishedState(resolved.editionDir),
    getBroadcast: (id) => getBroadcast(id, { apiKey }),
    render: () => renderKitPayload(resolved.editionDir, loadPlatformConfig(root)),
  });
  console.log(result.output);
  process.exitCode = result.exitCode;
}

export interface Deps {
  env: Record<string, string | undefined>;
  /** Lança quando a cota da Brevo está baixa demais para varrer. */
  brevoQuota: () => Promise<void>;
  brevoGet: (apiKey: string, path: string) => Promise<{ status: number; body: unknown }>;
  kitList: typeof listAllBroadcasts;
  kitGet: typeof getBroadcast;
}

interface BrevoCampaign {
  id?: number;
  name?: string;
  subject?: string;
  previewText?: string;
  scheduledAt?: string | null;
  htmlContent?: string;
}

/**
 * Pagina por status e lança se a resposta não fechar: 404 (a lib devolve corpo
 * vazio), sem o array `campaigns`, sem `count` ou total diferente do `count`.
 */
async function listCampaigns(deps: Deps, key: string, status: "queued" | "suspended"): Promise<BrevoCampaign[]> {
  const out: BrevoCampaign[] = [];
  for (;;) {
    const res = await deps.brevoGet(key, `/emailCampaigns?status=${status}&limit=50&offset=${out.length}`);
    const body = res.body as { campaigns?: unknown; count?: unknown } | null;
    if (res.status !== 200 || !Array.isArray(body?.campaigns) || typeof body.count !== "number") {
      throw new Error(`listagem ${status} sem campaigns/count (HTTP ${res.status})`);
    }
    out.push(...(body.campaigns as BrevoCampaign[]));
    if (out.length === body.count) return out;
    if (body.campaigns.length === 0 || out.length > body.count) {
      throw new Error(`listagem ${status} leu ${out.length} de ${body.count} campanha(s)`);
    }
  }
}

export async function run(args: Args, deps: Deps): Promise<VerifyReport> {
  const emails: ScheduledEmail[] = [];
  const sources: string[] = [];
  const excluded: Excluded[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const has = (hay: string | undefined, needle?: string) => !needle || fold(hay ?? "").includes(fold(needle));
  const limit = args.until ? Date.parse(`${args.until}T23:59:59.999-03:00`) : null;
  // Data ausente ou ilegível fica dentro: NaN > limite é falso.
  const inWindow = (at: string | null | undefined) => limit === null || !(Date.parse(at ?? "") > limit);
  const take = (e: ScheduledEmail, matches: boolean) => {
    const reason = !matches ? "fora do filtro" : !inWindow(e.scheduledAt) ? "fora da janela" : null;
    if (reason) excluded.push({ source: e.source, id: e.id, label: e.label, reason });
    else emails.push(e);
  };

  for (const account of args.brevo) {
    const source = `brevo:${account}`;
    sources.push(source);
    const key = deps.env[BREVO_KEYS[account]];
    if (!key) {
      errors.push(`${source}: ${BREVO_KEYS[account]} ausente`);
      continue;
    }
    try {
      await deps.brevoQuota();
      for (const status of ["queued", "suspended"] as const) {
        for (const c of await listCampaigns(deps, key, status)) {
          const e: ScheduledEmail = {
            source,
            id: c.id ?? 0,
            label: c.name ?? "",
            scheduledAt: c.scheduledAt ?? null,
            subject: c.subject,
            preview: c.previewText,
            html: c.htmlContent || null,
          };
          const matches = has(c.name, args.nameContains) && has(c.subject, args.subjectContains);
          if (status === "queued") take(e, matches);
          else if (matches) {
            const detail = !e.html ? "sem conteúdo, não comparada" : describe(compare(e, args.expect, args.forbid)) || "conteúdo confere";
            warnings.push(`${source} ${e.id} "${e.label}" está suspensa e não sai sozinha: ${detail}`);
          }
        }
      }
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
    }
  }

  for (const account of args.kit) {
    const source = `kit:${account}`;
    sources.push(source);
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
        const matches = has(b.subject, args.nameContains) && has(b.subject, args.subjectContains);
        let html = (b as typeof b & { content?: string | null }).content ?? null;
        if (!html && matches && inWindow(b.send_at)) html = (await deps.kitGet(b.id, config)).content;
        const e: ScheduledEmail = {
          source,
          id: b.id,
          label: b.subject,
          scheduledAt: b.send_at,
          subject: b.subject,
          preview: b.preview_text ?? "",
          html: html || null,
        };
        take(e, matches);
      }
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
    }
  }

  return checkScheduled(emails, args.expect, args.forbid, { sources, excluded, warnings, errors });
}

export function formatReport(r: VerifyReport): string {
  const lines = r.checks.map((c) => {
    const detail = describe(c);
    return `${c.status.padEnd(14)} ${c.source} ${c.id} ${c.scheduledAt ?? "sem data"} "${c.label}"${detail ? ` (${detail})` : ""}`;
  });
  for (const x of r.excluded) lines.push(`não conferido: ${x.source} ${x.id} "${x.label}" (${x.reason})`);
  for (const w of r.warnings) lines.push(`aviso: ${w}`);
  for (const n of r.notVerified) lines.push(`não verificado: ${n}`);
  const perSource = r.sources.map((s) => {
    const out = r.excluded.filter((x) => x.source === s).length;
    return `${s}=${r.checks.filter((c) => c.source === s).length}${out ? ` (+${out} de fora)` : ""}`;
  });
  lines.push(`veredito: ${r.verdict} (${r.checks.length} agendado(s) lido(s); ${perSource.join(", ")})`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--diff" && argv.length === 2) return mainDiff(argv[1]);
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[verify-scheduled-email] ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  loadProjectEnv();
  const brevoQuota = async () => {
    await refreshCampaignQuotaStateFromKv();
    assertCampaignQuotaHeadroom();
  };
  const report = await run(args, { env: process.env, brevoQuota, brevoGet, kitList: listAllBroadcasts, kitGet: getBroadcast });
  console.log(formatReport(report));
  process.exitCode = exitCodeFor(report.verdict);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[verify-scheduled-email] ${(e as Error).message}`);
    process.exitCode = exitCodeFor("nao_verificado");
  });
}
