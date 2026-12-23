#!/usr/bin/env node
/**
 * scripts/dmarc-drain.ts (#6189, extraída da #6111)
 *
 * Busca os relatórios agregados DMARC (`rua=`) recebidos por e-mail,
 * desempacota (base64 → ZIP/gzip → XML — miolo em `scripts/lib/dmarc-report.ts`)
 * e agrega um resumo legível por domínio: volume, % SPF bruto, % DKIM bruto,
 * % ALINHADO (a métrica que decide se o DMARC passa), e os IPs de origem que
 * falharam alinhamento.
 *
 * **Por que existe:** cada relatório é 1 anexo por dia por domínio, ilegível
 * à mão. O gate de calendário "2-4 semanas de relatório agregado limpo"
 * (#6111) foi abandonado como critério de decisão — o motor de enforcement
 * DMARC (`scripts/dmarc-enforcement-engine.ts` + `scripts/lib/
 * dmarc-enforcement-policy.ts`, task semanal `Diaria-Dmarc-Enforcement-Alarm`,
 * #6442) decide a partir de sinal PRÓPRIO (bounce/complaint via Kit), não do
 * relatório de terceiro agregado aqui. Este script continua existindo pela
 * série histórica de `alignedPct` (ver abaixo) e como observabilidade
 * complementar — sem ele, ninguém lê o `rua=` que chega.
 *
 * **Busca no Gmail (mesmo conector do `inbox-drain.ts`):** os relatórios
 * chegam na caixa da conta autenticada (mesmo refresh token OAuth de
 * `google-auth.ts`/`gFetch` usado por `inbox-drain.ts`/`sync-apoio-nivel-beehiiv.ts`).
 * `fetchDmarcAttachments` é o único ponto de I/O de rede — busca threads via
 * `gmailQuery` (default: assunto padrão de relatório DMARC OU remetente
 * `noreply-dmarc-support@google.com`), percorre os `parts` de cada mensagem
 * recursivamente à procura de anexos (mimeType zip/gzip/octet-stream, ou
 * `filename` terminando em `.zip`/`.xml.gz`/`.xml`) e baixa o conteúdo via
 * `GET messages/{id}/attachments/{attachmentId}`.
 *
 * `fetchReports` é a costura injetável (recebe `fetchAttachmentsImpl`) —
 * testável offline substituindo por uma fake que devolve bytes de fixture,
 * sem tocar o Gmail real (ver `test/dmarc-drain.test.ts`).
 *
 * **Domínio `reativa.diar.ia.br` deliberadamente fora do escopo por
 * enquanto (#6189 "Ressalva medida"):** o `rua=` desse domínio aponta pra
 * `rua@dmarc.brevo.com` — os relatórios vão pra Brevo, não pra nós. Nada
 * aqui filtra por domínio explicitamente (o agregador processa qualquer
 * `policy_published.domain` que aparecer nos relatórios encontrados), mas a
 * QUERY default busca só pelo padrão de assunto/remetente de relatórios de
 * `news.` — se `reativa.` algum dia mandar `rua=` pra esta caixa, o
 * `rua=` dele precisa incluir nosso endereço primeiro (decisão do editor,
 * fora do escopo desta unidade).
 *
 * Uso:
 *   npx tsx scripts/dmarc-drain.ts [--query "..."] [--dry-run] [--to email@x.com]
 *
 *   --query    override da Gmail search query (default: platform.config.json
 *              → dmarc.gmailQuery, ou o default hardcoded abaixo).
 *   --dry-run  busca, desempacota, agrega e IMPRIME o resumo, mas NÃO
 *              escreve output em disco nem manda e-mail de alarme.
 *   --to       override do destinatário do alarme (default: resolveEditorEmail).
 *
 * Output: `data/dmarc-reports/{YYYYMMDD}-summary.json` (summaries completas)
 * — histórico append-only por data de execução (não sobrescreve rodadas
 * anteriores, então a "janela de 2-4 semanas" da #6111 é reconstituível
 * concatenando os arquivos).
 *
 * Alarme: se `alignedPct` de um domínio cair abaixo de `ALIGNED_PCT_ALARM_FLOOR`,
 * avisa o editor (mesmo padrão `alarm-issues.ts` dos outros alarmes do repo —
 * issue com fingerprint por domínio, auto-fecha depois de 2 execuções limpas).
 *
 * **Limiar calibrado com dado real (#6690, 10/09/2026).** Até aqui o gatilho
 * era "QUALQUER volume não-alinhado > 0" — nunca fecha pra sempre num
 * domínio com forwarding corporativo legítimo (DMARC real nunca chega a
 * 100% por causa disso), e a issue #6690 reabriu repetidamente por 1-6
 * mensagens de um único IP `[Enterprise Outlook]`. A série histórica de
 * `alignedPct` (instrumentada no #7334/#6690, 05/09/2026) tinha 5 execuções
 * reais acumuladas quando esta calibração foi feita (`recordedAt` 2026-
 * 09-06..09-10 — a janela de busca de cada execução cobre até 35 dias de
 * relatórios, então `reportCount` — 26 a 40 — é o Nº de relatórios XML
 * agregados NUMA execução, não o Nº de execuções): `news.diar.ia.br` variou
 * entre 99.4% e 99.7% nas 5 execuções, `diar.ia.br` sempre 100%. Números
 * exatos: `data/dmarc-aligned-pct.jsonl` (gitignored, cresce a cada
 * execução — não recopiar aqui de novo se a série mudar; ler o arquivo).
 * `ALIGNED_PCT_ALARM_FLOOR = 99` dá margem pro ruído de forwarding
 * observado (~0.3-0.6%) sem deixar de alarmar uma queda de configuração
 * real (SPF/DKIM quebrado tipicamente derruba o alinhamento em dezenas de
 * pontos percentuais, não fração de 1%).
 *
 * **Série histórica de `alignedPct` (#7334, #6690, 05/09/2026):** cada
 * execução (não-dry-run) acrescenta 1 linha por domínio em
 * `data/dmarc-aligned-pct.jsonl` — append-only, nunca sobrescreve rodadas
 * anteriores. Segue existindo pra #7334 (critério de "relatório limpo" do
 * motor de enforcement do #6442) e pra revisar este limiar no futuro se o
 * perfil de forwarding mudar.
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { gFetch } from "./google-auth.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { parseGmailThreadsList } from "./lib/schemas/gmail.ts";
import {
  unwrapDmarcAttachment,
  parseDmarcXml,
  aggregateDmarcReports,
  renderDmarcSummaryText,
  ALLOWED_DMARC_DOMAINS,
  MAX_DMARC_ATTACHMENTS_PER_RUN,
  type DmarcAggregateReport,
  type DmarcDomainSummary,
} from "./lib/dmarc-report.ts";
import {
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  type AlarmFinding,
  type AlarmIssuesState,
} from "./lib/alarm-issues.ts";
import { isAuthenticatedSender, type MailHeader } from "./lib/sender-auth.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GMAIL_API = "https://www.googleapis.com/gmail/v1/users/me";
const OUTPUT_DIR = resolve(ROOT, "data", "dmarc-reports");
// DMARC query corrigida (overnight 260826): remetente real = noreply-dmarc-support@google.com (corrigido de dmarc-noreply@google.com)
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "dmarc-reports", "alarm-issues.json");
/** #7334/#6690: série histórica append-only de `alignedPct` por execução. */
const ALIGNED_PCT_HISTORY_PATH = resolve(ROOT, "data", "dmarc-aligned-pct.jsonl");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[dmarc-drain]";

/** Cobre os principais provedores que emitem relatório DMARC pra este
 * domínio (Google, Yahoo, Microsoft/Outlook — vistos com mais frequência)
 * mais o padrão genérico de assunto "Report Domain: X". `newer_than:35d`
 *
 * **Remetente do Google — MEDIDO, não suposto (#6229, 26/08/2026).** Busca
 * direta na caixa real, janela de 120 dias:
 *
 * | endereço                            | resultados |
 * |-------------------------------------|------------|
 * | `noreply-dmarc-support@google.com`  | 1 (o relatório real) |
 * | `dmarcreport@google.com`            | 0 |
 *
 * Os dois ficam na query porque uma cláusula `OR` a mais não custa nada e o
 * Google já usou remetentes diferentes ao longo do tempo — mas o primeiro é
 * o que de fato entrega hoje. Não remover `noreply-dmarc-support` sem antes
 * repetir a medição. Uma tentativa de substituir um pelo outro (branch
 * `fix/6229-dmarc-query`, não mergeada) faria a busca depender inteiramente
 * da cláusula `subject:` sem que nada acusasse — o relatório continuaria
 * sendo encontrado, por outro caminho, e a query só falharia quando chegasse
 * relatório de domínio fora da lista de assuntos.
 * cobre com folga a janela de 2-4 semanas que a decisão de enforcement da
 * #6111 precisa acumular, sem crescer sem limite a cada execução. */
export const DEFAULT_GMAIL_QUERY =
  'newer_than:35d (subject:"Report Domain: news.diar.ia.br" OR subject:"Report domain: news.diar.ia.br" OR subject:"Report Domain: diar.ia.br" OR subject:"Report domain: diar.ia.br" OR from:noreply-dmarc-support@google.com OR from:dmarcreport@google.com OR from:dmarcreport@microsoft.com OR from:dmarchelp@yahoo-inc.com) has:attachment';

/** #5339: 2 execuções limpas consecutivas antes de fechar a issue de alarme
 * automaticamente — mesmo valor dos demais alarmes diários deste repo. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

interface PlatformConfig {
  dmarc?: { gmailQuery?: string };
}

function resolveGmailQuery(override?: string): string {
  if (override) return override;
  try {
    if (existsSync(PLATFORM_CONFIG_PATH)) {
      const cfg = JSON.parse(readFileSync(PLATFORM_CONFIG_PATH, "utf8")) as PlatformConfig;
      if (cfg.dmarc?.gmailQuery) return cfg.dmarc.gmailQuery;
    }
  } catch {
    // config ilegível -> segue com default, não bloqueia o drain
  }
  return DEFAULT_GMAIL_QUERY;
}

// ─── Gmail: busca + download de anexos (único ponto de I/O de rede) ────────

interface DmarcAttachment {
  buf: Buffer;
  filename: string;
  messageId: string;
}

async function gmailRequest<T>(path: string): Promise<T> {
  const res = await gFetch(`${GMAIL_API}/${path}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gmail API error (${res.status}) at ${path}: ${body}`);
  }
  return res.json() as Promise<T>;
}

function decodeBase64Url(str: string): Buffer {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64");
}

/** Nomes/tipos que indicam um anexo de relatório DMARC — zip, gzip, ou XML
 * cru (ver `unwrapDmarcAttachment` em dmarc-report.ts pra detecção real de
 * formato por byte; este filtro só decide QUAIS parts baixar). */
function looksLikeDmarcAttachment(filename: string | undefined, mimeType: string): boolean {
  const name = (filename ?? "").toLowerCase();
  if (name.endsWith(".zip") || name.endsWith(".gz") || name.endsWith(".xml")) return true;
  return ["application/zip", "application/x-zip-compressed", "application/gzip", "application/x-gzip"].includes(mimeType.toLowerCase());
}

interface RawPart {
  mimeType: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string };
  parts?: RawPart[];
  headers?: MailHeader[];
}

function collectAttachmentParts(part: RawPart, out: RawPart[]): void {
  if (part.body?.attachmentId && looksLikeDmarcAttachment(part.filename, part.mimeType)) {
    out.push(part);
  }
  for (const child of part.parts ?? []) collectAttachmentParts(child, out);
}

export interface FetchAttachmentsResult {
  attachments: DmarcAttachment[];
  /** Mensagens com anexo cujo remetente não passou na autenticação. */
  refusedSenders: number;
  /** Anexos não baixados por excederem `MAX_DMARC_ATTACHMENTS_PER_RUN`. */
  overLimit: number;
}

/**
 * Busca no Gmail e baixa os bytes crus de todo anexo que parece relatório
 * DMARC, dentro da query dada. A autenticação do remetente é conferida antes
 * de abrir o anexo (#16420). Único ponto de I/O de rede do módulo;
 * `request` é a costura de teste.
 */
export async function fetchDmarcAttachments(
  query: string,
  request: <T>(path: string) => Promise<T> = gmailRequest,
): Promise<FetchAttachmentsResult> {
  const params = new URLSearchParams({ q: query, maxResults: "100" });
  const raw = await request<unknown>(`threads?${params}`);
  const list = parseGmailThreadsList(raw);
  const threadIds = (list.threads ?? []).map((t) => t.id);

  const result: FetchAttachmentsResult = { attachments: [], refusedSenders: 0, overLimit: 0 };
  for (const threadId of threadIds) {
    const thread = await request<{ messages?: Array<{ id: string; payload: RawPart }> }>(`threads/${threadId}?format=full`);
    for (const msg of thread.messages ?? []) {
      const parts: RawPart[] = [];
      collectAttachmentParts(msg.payload, parts);
      if (parts.length === 0) continue;
      const headers = msg.payload.headers ?? [];
      const from = headers.find((h) => h.name.toLowerCase() === "from")?.value ?? "";
      if (!isAuthenticatedSender(headers, from)) {
        result.refusedSenders++;
        continue;
      }
      for (const part of parts) {
        const attachmentId = part.body?.attachmentId;
        if (!attachmentId) continue;
        if (result.attachments.length >= MAX_DMARC_ATTACHMENTS_PER_RUN) {
          result.overLimit++;
          continue;
        }
        const att = await request<{ data?: string }>(`messages/${msg.id}/attachments/${attachmentId}`);
        if (!att.data) continue;
        result.attachments.push({ buf: decodeBase64Url(att.data), filename: part.filename ?? "(sem nome)", messageId: msg.id });
      }
    }
  }
  return result;
}

export interface FetchReportsResult {
  reports: DmarcAggregateReport[];
  /** Anexos encontrados que falharam ao desempacotar/parsear — nunca
   * derrubam o drain inteiro, mas ficam auditáveis (ex: ZIP corrompido,
   * relatório de formato inesperado). */
  errors: Array<{ filename: string; messageId: string; error: string }>;
  refusedSenders: number;
  overLimit: number;
  /** Relatórios de domínio fora de `ALLOWED_DMARC_DOMAINS`, ignorados. */
  ignoredDomains: number;
}

/**
 * Busca + desempacota + parseia TODOS os relatórios encontrados pela query.
 * `fetchAttachmentsImpl` é a costura de teste — o caminho real é
 * `fetchDmarcAttachments` (Gmail); um teste passa uma fake que devolve bytes
 * de fixture. Nunca lança por causa de UM anexo malformado — acumula em
 * `errors` e segue com os demais (fail-soft por item, fail-loud só se a
 * BUSCA em si falhar, que é responsabilidade do caller tratar).
 */
export async function fetchReports(
  query: string,
  fetchAttachmentsImpl: (query: string) => Promise<DmarcAttachment[] | FetchAttachmentsResult> = fetchDmarcAttachments,
): Promise<FetchReportsResult> {
  const fetched = await fetchAttachmentsImpl(query);
  const { attachments, refusedSenders, overLimit } = Array.isArray(fetched)
    ? { attachments: fetched, refusedSenders: 0, overLimit: Math.max(0, fetched.length - MAX_DMARC_ATTACHMENTS_PER_RUN) }
    : fetched;
  let ignoredDomains = 0;
  const reports: DmarcAggregateReport[] = [];
  const errors: FetchReportsResult["errors"] = [];
  for (const att of attachments.slice(0, MAX_DMARC_ATTACHMENTS_PER_RUN)) {
    try {
      const report = parseDmarcXml(unwrapDmarcAttachment(att.buf));
      if (ALLOWED_DMARC_DOMAINS.has(report.domain)) reports.push(report);
      else ignoredDomains++;
    } catch (e) {
      errors.push({ filename: att.filename, messageId: att.messageId, error: (e as Error).message });
    }
  }
  return { reports, errors, refusedSenders, overLimit, ignoredDomains };
}

/** Motivo de um erro de leitura sem repetir nada do anexo recebido (#16420). */
export function parseErrorReason(error: string): string {
  return /^(XML DMARC inválido|ZIP|relatório acima)/.test(error) ? error : "falha ao ler o anexo";
}

// ─── Alarme: volume não-autenticado ─────────────────────────────────────────

/** Piso DEFAULT de `alignedPct` abaixo do qual o alarme dispara (#6690) — ver
 * justificativa/dado real no docstring do módulo, acima. Só relaxado pra
 * domínio com histórico MEDIDO de ruído de forwarding (`ALIGNED_PCT_ALARM_FLOOR_BY_DOMAIN`
 * abaixo) — um domínio sem esse histórico usa 100 (qualquer não-alinhado > 0
 * alarma, mesmo comportamento de antes do #6690). */
export const ALIGNED_PCT_ALARM_FLOOR_DEFAULT = 100;

/** Piso relaxado, POR DOMÍNIO — nunca um valor único pra todos (#6690, achado
 * do fleet review pré-merge: um piso único calibrado com o ruído de
 * `news.diar.ia.br` (99.4%-99.7% nas 5 execuções medidas) aplicado sem
 * distinção a `diar.ia.br` — que nas MESMAS 5 execuções ficou 100.0% o tempo
 * todo, zero tolerância histórica — apagaria justamente a 1ª falha real
 * desse domínio, porque o volume cumulativo dilui 1 mensagem não-alinhada
 * pra bem acima de 99%. Domínio sem entrada aqui usa `ALIGNED_PCT_ALARM_FLOOR_DEFAULT`
 * (100 — qualquer não-alinhado alarma, sem tolerância, o comportamento
 * seguro de antes do #6690). Só entra aqui o domínio com ruído MEDIDO em
 * `data/dmarc-aligned-pct.jsonl` — nunca por suposição. */
export const ALIGNED_PCT_ALARM_FLOOR_BY_DOMAIN: Readonly<Record<string, number>> = {
  "news.diar.ia.br": 99,
};

/** Resolve o piso efetivo pro domínio — pura, testável sem tocar o mapa
 * direto. */
export function alignedPctAlarmFloorFor(domain: string): number {
  return ALIGNED_PCT_ALARM_FLOOR_BY_DOMAIN[domain] ?? ALIGNED_PCT_ALARM_FLOOR_DEFAULT;
}

/** Condição de alarme por domínio: `alignedPct` abaixo do piso EFETIVO desse
 * domínio (issue #6189 item 4 original — "alarmar se aparecer volume
 * não-autenticado" — recalibrada em #6690 pra não disparar pra sempre em
 * ruído de forwarding corporativo MEDIDO, sem apagar a mesma tolerância em
 * domínio sem esse ruído). Pura. */
export function alarmFindingsFor(summaries: DmarcDomainSummary[]): AlarmFinding[] {
  const findings: AlarmFinding[] = [];
  for (const s of summaries) {
    if (!ALLOWED_DMARC_DOMAINS.has(s.domain)) continue; // #16420
    const unalignedCount = s.totalMessages - s.alignedMessages;
    // Guard load-bearing mesmo parecendo redundante com o piso abaixo
    // (achado do fleet review pré-merge, #6690): `pct()` em dmarc-report.ts
    // devolve 0 como sentinela quando totalMessages===0 — sem este `continue`
    // primeiro, um domínio SEM tráfego nenhum teria alignedPct=0, que é
    // sempre < qualquer piso, e alarmaria "0 mensagem de 0 não alinharam".
    if (unalignedCount <= 0) continue;
    const floor = alignedPctAlarmFloorFor(s.domain);
    // Compara contra a RAZÃO crua, não s.alignedPct (achado do fleet review
    // pré-merge, silent-failure-hunter, #6690): alignedPct já vem arredondado
    // a 1 casa decimal (pct() em dmarc-report.ts). Num domínio de piso 100
    // (default, sem ruído medido), volume alto faz 1 mensagem não-alinhada
    // arredondar pra "100.0%" (ex: 1/2000 → 99.95 → exibe 100.0) — comparar
    // contra o valor JÁ arredondado apagaria a mesma queda que o piso
    // por-domínio existe pra não apagar. `s.alignedPct` segue usado só no
    // corpo da mensagem (legibilidade), nunca na decisão de alarmar.
    const rawAlignedPct = s.totalMessages > 0 ? (s.alignedMessages / s.totalMessages) * 100 : 0;
    if (rawAlignedPct >= floor) continue;
    const topIps = s.failedAlignmentSources
      .slice(0, 5)
      .map((f) => `${f.sourceIp} (${f.count})`)
      .join(", ");
    findings.push({
      check: "dmarc-drain",
      fingerprint: s.domain,
      family: "estado",
      title: `DMARC: volume não-alinhado em ${s.domain}`,
      body:
        `${unalignedCount} mensagem(ns) de ${s.totalMessages} não alinharam DMARC para **${s.domain}** ` +
        `(${s.alignedPct}% alinhado no período ${new Date(s.windowBegin * 1000).toISOString().slice(0, 10)}..${new Date(s.windowEnd * 1000).toISOString().slice(0, 10)}).\n\n` +
        `IPs de origem com falha de alinhamento: ${topIps || "(nenhum IP individual, ver resumo completo)"}.\n\n` +
        `Ver \`data/dmarc-reports/\` para o resumo completo desta execução. Piso do alarme: ${floor}% (#6690). Contexto: #6111, #6189.`,
      labels: ["bug", "P2", "diaria"],
    });
  }
  return findings;
}

// ─── Série histórica de alignedPct (#7334, #6690) ───────────────────────────

export interface AlignedPctHistoryEntry {
  /** ISO 8601 — timestamp desta execução do drain (não a janela do relatório). */
  recordedAt: string;
  domain: string;
  reportCount: number;
  /** epoch segundos — janela coberta pelos relatórios agregados nesta execução. */
  windowBegin: number;
  windowEnd: number;
  totalMessages: number;
  alignedMessages: number;
  alignedPct: number;
}

/** Converte os summaries de 1 execução em entradas de histórico — 1 por
 * domínio. Pura, sem I/O; `appendAlignedPctHistory` é quem grava. */
export function buildAlignedPctHistoryEntries(summaries: DmarcDomainSummary[], recordedAt: string): AlignedPctHistoryEntry[] {
  return summaries.map((s) => ({
    recordedAt,
    domain: s.domain,
    reportCount: s.reportCount,
    windowBegin: s.windowBegin,
    windowEnd: s.windowEnd,
    totalMessages: s.totalMessages,
    alignedMessages: s.alignedMessages,
    alignedPct: s.alignedPct,
  }));
}

/** Acrescenta as entradas desta execução em `data/dmarc-aligned-pct.jsonl` —
 * append-only (1 linha por domínio por execução), nunca sobrescreve rodadas
 * anteriores. Mesmo padrão de `data/sources/{slug}.jsonl`/`run-log.jsonl`. */
export function appendAlignedPctHistory(entries: AlignedPctHistoryEntry[], path: string = ALIGNED_PCT_HISTORY_PATH): void {
  if (entries.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  appendFileSync(path, lines, "utf-8");
}

// ─── Estado (alarm-issues) ───────────────────────────────────────────────────
// saveAlarmIssuesState: consolidado em scripts/lib/alarm-issues.ts (#7124) —
// importado acima. loadAlarmIssuesState continua LOCAL: diverge do padrão
// comum ao logar o parse error via console.error, não só um catch
// silencioso; não forçado para o helper genérico pra não perder o
// diagnóstico.

function loadAlarmIssuesState(): AlarmIssuesState {
  if (!existsSync(ALARM_ISSUES_STATE_PATH)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(ALARM_ISSUES_STATE_PATH, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch (e) {
    console.error(`${LOG_PREFIX} estado de alarm-issues corrompido/ilegível — resetando pra vazio: ${(e as Error).message}`);
    return emptyAlarmIssuesState();
  }
}

// ─── main ────────────────────────────────────────────────────────────────────

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/dmarc-drain.ts",
  booleans: ["dry-run"],
  values: ["query", "to"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv();
  const isDryRun = hasFlag(process.argv, "dry-run");
  const queryOverride = getArg(process.argv, "query");
  const toOverride = getArg(process.argv, "to");
  const query = resolveGmailQuery(queryOverride);

  console.log(`${LOG_PREFIX} query: ${query}`);

  let result: FetchReportsResult;
  try {
    result = await fetchReports(query);
  } catch (e) {
    console.error(`${LOG_PREFIX} falha ao buscar/baixar relatórios no Gmail: ${(e as Error).message}`);
    process.exit(1);
    return;
  }

  console.log(`${LOG_PREFIX} ${result.reports.length} relatório(s) desempacotado(s), ${result.errors.length} erro(s) de parsing`);
  for (const err of result.errors) {
    console.error(`${LOG_PREFIX}   erro: msg=${err.messageId}: ${parseErrorReason(err.error)}`);
  }
  if (result.refusedSenders + result.ignoredDomains + result.overLimit > 0) {
    console.warn(
      `${LOG_PREFIX} recusados: ${result.refusedSenders} mensagem(ns) sem autenticação do remetente, ` +
        `${result.ignoredDomains} relatório(s) de outro domínio, ${result.overLimit} anexo(s) acima do limite da rodada`,
    );
  }

  const summaries = aggregateDmarcReports(result.reports);
  console.log(renderDmarcSummaryText(summaries));

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: não escrevendo output nem alarmando.`);
    return;
  }

  // #16420: nada aceito havendo recusa não é "rodada limpa" — não reconciliar
  // (fecharia alarme aberto) e sair com erro, para a task acusar.
  if (result.reports.length === 0 && result.refusedSenders + result.ignoredDomains + result.errors.length > 0) {
    console.error(`${LOG_PREFIX} nenhum relatório aceito — alarmes e série não atualizados.`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const outPath = resolve(OUTPUT_DIR, `${stamp}-summary.json`);
  const generatedAt = new Date().toISOString();
  writeFileAtomic(outPath, JSON.stringify({ generatedAt, query, summaries, parseErrors: result.errors }, null, 2) + "\n");
  console.log(`${LOG_PREFIX} resumo salvo em ${outPath}`);

  appendAlignedPctHistory(buildAlignedPctHistoryEntries(summaries, generatedAt));
  console.log(`${LOG_PREFIX} série histórica de alignedPct atualizada em ${ALIGNED_PCT_HISTORY_PATH}`);

  const findings = alarmFindingsFor(summaries);
  const alarmState = loadAlarmIssuesState();
  const { nextState, findingOutcomes } = applyAlarmReconciliation(findings, alarmState, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
  });
  saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);

  for (const outcome of findingOutcomes) {
    if (outcome.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada pra ${outcome.fingerprint}: ${outcome.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}) pra ${outcome.fingerprint}: ${outcome.url}`);
    }
  }

  // #7960: o filtro `created`/`reopened` já era a idempotência do script —
  // `"dedupe-new-occurrences-only"` é a mesma regra, agora decidida dentro
  // do portão (best-effort preservado: `notifyEditorForOutcomes` nunca
  // lança, a issue já está registrada de qualquer forma).
  const notifyResult = await notifyEditorForOutcomes(
    findingOutcomes,
    "acao",
    (qualifying) => ({
      subject: `[diar.ia.br] DMARC: volume não-autenticado em ${qualifying.length} domínio(s)`,
      body: `${renderDmarcSummaryText(summaries)}\n\nIssues: ${qualifying.map((r) => r.url).join(", ")}`,
    }),
    { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
  );
  if (notifyResult.qualifying.length === 0) {
    console.log(`${LOG_PREFIX} sem achado novo pra alarmar.`);
  } else if (notifyResult.emailSent) {
    console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
  } else {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail de alarme (issue já registrada, e-mail é best-effort): ${notifyResult.emailError}`);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro fatal: ${(e as Error).message}`);
    process.exit(1);
  });
}
