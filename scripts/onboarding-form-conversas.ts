#!/usr/bin/env npx tsx
/**
 * onboarding-form-conversas.ts (#10605 v3)
 *
 * Lista LOCAL, só de leitura, de quem marcou no formulário que toparia uma
 * conversa de 20 minutos (`conversa`), para o editor escolher com quem falar
 * por perfil. Lê `GET /api/respostas` do Worker (token de
 * `onboarding.followup.form_responses_token_env`, do .env/Doppler) e usa a
 * resposta mais recente de cada e-mail. #12504: quem marcou a conversa num
 * rascunho e não enviou entra também, com "(não enviou)".
 *
 * Mostra e-mail, data, `uso_ia`, `situacao`, `area`, `motivacao`,
 * `dificuldades`, `maior_gasto`, o relato de falha (`relato_falha`) e, desde
 * a v4 (#14350), as duas perguntas de apoio: `apoio_independente` (já apoiou
 * criador ou veículo independente) e `apoio_decisao` (o que pesa na decisão de
 * apoiar a diar.ia.br, texto livre). Os textos livres (relato, `apoio_decisao`
 * e "Outro/Outra") só saem AQUI, no terminal de quem roda; nunca vão para o perfil de audiência nem para arquivo versionado.
 * Não grava nada. #15701: acrescenta o nome (`first_name` do Kit pela API v4,
 * só leitura; sem o Kit ou sem nome fica vazio, nunca adivinhado pelo endereço)
 * e se a pessoa é apoiadora ativa, resolvido por `data/apoia-se/contacts.jsonl`
 * (todos os e-mails do contato) contra o retrato do mês corrente em
 * `data/apoia-se/diaria/AAAA-MM.json`, com o valor pago. Saída só local.
 *
 * Filtros (todos opcionais, combinam com E; sem diferença de
 * maiúscula/acento). Os de texto casam por trecho:
 *   --uso-ia <trecho> --situacao <trecho> --area <trecho> --motivacao <trecho>
 *   --dificuldade <trecho> --maior-gasto <trecho>
 *   --apoio <valor>   (exato, #14381: "sim", "não" ou "não lembro")
 *   --desde AAAA-MM-DD
 * `--apoio` filtra por `apoio_independente` com valor EXATO: `--apoio não`
 * não traz quem respondeu "Não lembro" (#14381). `--help` mostra o uso.
 * Saída: tabela em texto (padrão) ou `--json`.
 *
 * Uso:
 *   npx tsx scripts/onboarding-form-conversas.ts
 *   npx tsx scripts/onboarding-form-conversas.ts --situacao "próprio negócio" --uso-ia "elaboradas"
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { CliExit, runCli } from "./lib/cli-exit.ts";
import { latestFormResponses, otherTextFieldId, splitMultiAnswer, unsentFormDrafts, type FormDraft, type FormResponse } from "./lib/onboarding-form-contract.ts";
import { resolveFollowupConfig, type FollowupConfigRaw } from "./lib/onboarding-followup.ts";
import { findSubscriberByEmail } from "./lib/kit-client.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { competenceMonth, CURRENT_MONTH_CACHE_TTL_HOURS, defaultCacheDir, isCacheEntryStale, readMonthCacheDetailed, type BackerStatus } from "./lib/apoia-se.ts";
import { loadContacts, normalizeEmailList, type ApoioContact } from "./lib/apoio-contacts-store.ts";
import { fetchFormDraftsReal, fetchFormResponsesReal } from "./onboarding-followup-run.ts";
refuseDryRunEntrypoint(import.meta.url, "onboarding-form-conversas.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface ConversaRow {
  email: string;
  /** #12504: `false` = marcou a conversa no rascunho e não enviou o formulário. */
  enviou: boolean;
  data: string;
  uso_ia: string;
  situacao: string;
  area: string;
  motivacao: string;
  dificuldades: string;
  maior_gasto: string;
  relato_falha: string;
  /** #14350 (v4): "Sim" / "Não" / "Não lembro"; vazio em resposta de versão anterior. */
  apoio_independente: string;
  /** #14350 (v4): texto livre, o que pesa na decisão de apoiar a diar.ia.br. */
  apoio_decisao: string;
  /** #15701: primeiro nome do Kit; vazio quando não há (nunca adivinhado). */
  nome: string;
  /** #15701: de onde veio o nome ("Kit"), vazio quando `nome` é vazio. */
  nome_fonte: string;
  /** #15701: `true`/`false` pelo retrato do mês; `null` = sem retrato do mês (desconhecido). */
  apoiador_ativo: boolean | null;
  /** #15701: valor pago no mês (R$), só com `apoiador_ativo`. */
  apoio_valor: number | null;
  /** #15701: o e-mail do apoia.se quando difere do do formulário (contato com vários e-mails). */
  apoio_email: string;
  /** #15743: `true` quando nenhum e-mail do contato paga e alguma entrada do retrato está fora do TTL (8h): o "não" seria suposição; `apoiador_ativo` fica `null`. */
  apoio_desatualizado: boolean;
}

/** Filtros por pergunta (trecho) e data mínima. */
export interface ConversaFilters {
  uso_ia?: string;
  situacao?: string;
  area?: string;
  motivacao?: string;
  dificuldades?: string;
  maior_gasto?: string;
  apoio_independente?: string;
  desde?: string;
}

const FILTER_FLAGS: Record<string, keyof ConversaFilters> = {
  "--uso-ia": "uso_ia",
  "--situacao": "situacao",
  "--area": "area",
  "--motivacao": "motivacao",
  "--dificuldade": "dificuldades",
  "--maior-gasto": "maior_gasto",
  "--apoio": "apoio_independente",
  "--desde": "desde",
};

/**
 * Filtros de resposta fechada que casam pelo valor inteiro, não por trecho
 * (#14381): por trecho, `--apoio não` trazia também "Não lembro".
 */
const EXACT_FILTERS: ReadonlySet<keyof ConversaFilters> = new Set(["apoio_independente"]);

export const CONVERSA_USAGE = `Uso: npx tsx scripts/onboarding-form-conversas.ts [filtros] [--json]

Lista quem topou a conversa de 20 minutos no formulário (só leitura).
Filtros combinam com E, sem diferença de maiúscula/acento:
  --uso-ia <trecho>       --situacao <trecho>     --area <trecho>
  --motivacao <trecho>    --dificuldade <trecho>  --maior-gasto <trecho>
  --apoio <valor>         valor EXATO de "já apoiou": sim | não | "não lembro"
                          (--apoio não NÃO traz quem respondeu "Não lembro")
  --desde AAAA-MM-DD
  --json                  saída em JSON
  --help                  mostra esta ajuda
`;

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Valor da pergunta com o texto do "Outro/Outra" junto, quando houver. */
function withOther(answers: Readonly<Record<string, string>>, id: string): string {
  const v = answers[id] ?? "";
  const other = answers[otherTextFieldId({ id })];
  return other ? `${v} (${other})` : v;
}

/**
 * @pure — quem topou conversar (resposta mais recente por e-mail), filtrado,
 * mais recente primeiro. #12504 (decisão do editor de 09/11/2026): quem
 * marcou "Sim, topo" num rascunho e não enviou entra também, com
 * `enviou: false` (a data é a da última gravação do rascunho). A resposta
 * enviada vence o rascunho da mesma pessoa.
 */
export function conversaRows(responses: readonly FormResponse[], filters: ConversaFilters = {}, drafts: readonly FormDraft[] = []): ConversaRow[] {
  const rows: ConversaRow[] = [];
  const people = [
    ...latestFormResponses(responses).map((r) => ({ email: r.email, at: r.submitted_at, answers: r.answers, enviou: true })),
    ...unsentFormDrafts(drafts, responses).map((d) => ({ email: d.email, at: d.updated_at, answers: d.answers, enviou: false })),
  ];
  for (const r of people) {
    if (!r.answers.conversa || r.answers.conversa.trim() === "") continue;
    const a = r.answers;
    rows.push({
      email: r.email,
      enviou: r.enviou,
      data: r.at.slice(0, 10),
      uso_ia: a.uso_ia ?? "",
      situacao: a.situacao ?? "",
      area: withOther(a, "area"),
      motivacao: withOther(a, "motivacao"),
      dificuldades: [splitMultiAnswer(a.dificuldades ?? "").join("; "), a.dificuldades_outro ? `(${a.dificuldades_outro})` : ""].filter(Boolean).join(" "),
      maior_gasto: a.maior_gasto ?? "",
      relato_falha: a.relato_falha ?? "",
      apoio_independente: a.apoio_independente ?? "",
      apoio_decisao: a.apoio_decisao ?? "",
      nome: "",
      nome_fonte: "",
      apoiador_ativo: null,
      apoio_valor: null,
      apoio_email: "",
      apoio_desatualizado: false,
    });
  }
  const keep = rows.filter((row) => {
    for (const [k, v] of Object.entries(filters) as [keyof ConversaFilters, string | undefined][]) {
      if (v == null || v === "") continue;
      if (k === "desde") {
        if (row.data < v) return false;
        continue;
      }
      if (EXACT_FILTERS.has(k)) {
        if (fold(row[k]).trim() !== fold(v).trim()) return false;
        continue;
      }
      if (!fold(row[k]).includes(fold(v))) return false;
    }
    return true;
  });
  return keep.sort((x, y) => (x.data < y.data ? 1 : x.data > y.data ? -1 : 0));
}

/** @pure (#15802) — retrato inteiro vencido: o `fetchedAt` mais recente fora do TTL de 8h; sem nenhum legível, vencido. */
function isSnapshotStale(monthStatuses: Readonly<Record<string, BackerStatus & { fetchedAt?: string }>>, now: Date): boolean {
  let newest = Number.NEGATIVE_INFINITY;
  for (const s of Object.values(monthStatuses)) {
    const t = s.fetchedAt ? Date.parse(s.fetchedAt) : Number.NaN;
    if (!Number.isNaN(t) && t > newest) newest = t;
  }
  if (newest === Number.NEGATIVE_INFINITY) return true;
  return isCacheEntryStale({ isBacker: false, isPaidThisMonth: false, fetchedAt: new Date(newest).toISOString() }, now, CURRENT_MONTH_CACHE_TTL_HOURS);
}

/**
 * @pure (#15701) — apoiador ativo de um e-mail do formulário: junta TODOS os
 * e-mails do contato de `contacts.jsonl` que o contém (a pessoa pode apoiar
 * com outro endereço) e confere cada um contra o retrato do mês. Sem retrato
 * (`monthStatuses` nulo) devolve `null`, nunca "não apoia" inventado. Entrada
 * "não pagou" fora do TTL de 8h (`isCacheEntryStale`, #15743) também não vira
 * "não": sem e-mail pago, `apoio_desatualizado: true` e `apoiador_ativo: null`.
 */
export function resolveApoio(
  email: string,
  contacts: readonly Pick<ApoioContact, "emails">[],
  monthStatuses: Readonly<Record<string, BackerStatus & { fetchedAt?: string }>> | null,
  now: Date = new Date(),
): { apoiador_ativo: boolean | null; apoio_valor: number | null; apoio_email: string; apoio_desatualizado: boolean } {
  if (!monthStatuses) return { apoiador_ativo: null, apoio_valor: null, apoio_email: "", apoio_desatualizado: false };
  const own = normalizeEmailList([email])[0] ?? "";
  const all = new Set<string>([own]);
  for (const c of contacts) {
    const es = normalizeEmailList(c.emails);
    if (es.includes(own)) for (const e of es) all.add(e);
  }
  for (const e of all) {
    const s = monthStatuses[e];
    if (s?.isPaidThisMonth) {
      return { apoiador_ativo: true, apoio_valor: s.thisMonthPaidValue ?? null, apoio_email: e === own ? "" : e, apoio_desatualizado: false };
    }
  }
  let desatualizado = false;
  let temEntrada = false;
  for (const e of all) {
    const s = monthStatuses[e];
    if (!s) continue;
    temEntrada = true;
    if (isCacheEntryStale(s, now, CURRENT_MONTH_CACHE_TTL_HOURS)) desatualizado = true;
  }
  // #15802: sem entrada para nenhum e-mail do contato, quem fala é a idade do
  // retrato inteiro (o `fetchedAt` mais recente). Retrato velho, ou sem nenhum
  // `fetchedAt` legível, não prova que a pessoa não apoia (quem começou a
  // apoiar depois do último sync não está lá).
  if (!temEntrada && isSnapshotStale(monthStatuses, now)) desatualizado = true;
  if (desatualizado) return { apoiador_ativo: null, apoio_valor: null, apoio_email: "", apoio_desatualizado: true };
  return { apoiador_ativo: false, apoio_valor: null, apoio_email: "", apoio_desatualizado: false };
}

export interface ConversaEnrichDeps {
  /** `first_name` do Kit para o e-mail; `null` quando não há. Pode lançar (vira nome vazio). */
  kitFirstName?: (email: string) => Promise<string | null>;
  contacts: readonly Pick<ApoioContact, "emails">[];
  /** Retrato do mês corrente; `null` = ausente/ilegível. */
  monthStatuses: Readonly<Record<string, BackerStatus & { fetchedAt?: string }>> | null;
  /** Relógio injetável (#15743, teste do TTL). */
  now?: Date;
}

/** Acrescenta nome e apoio a cada linha (função de I/O injetável; sem Kit o nome fica vazio). */
export async function enrichConversaRows(rows: readonly ConversaRow[], deps: ConversaEnrichDeps): Promise<ConversaRow[]> {
  const out: ConversaRow[] = [];
  for (const r of rows) {
    let nome = "";
    if (deps.kitFirstName) {
      try {
        nome = (await deps.kitFirstName(r.email))?.trim() ?? "";
      } catch {
        nome = "";
      }
    }
    out.push({ ...r, nome, nome_fonte: nome ? "Kit" : "", ...resolveApoio(r.email, deps.contacts, deps.monthStatuses, deps.now) });
  }
  return out;
}

function apoioLabel(r: ConversaRow): string {
  if (r.apoio_desatualizado) return `desatualizado (retrato com mais de ${CURRENT_MONTH_CACHE_TTL_HOURS}h; rode /diaria-apoios-sync)`;
  if (r.apoiador_ativo === null) return "sem retrato do mês";
  if (!r.apoiador_ativo) return "não";
  const valor = r.apoio_valor != null ? ` R$ ${r.apoio_valor}` : "";
  const via = r.apoio_email ? ` (pelo e-mail ${r.apoio_email})` : "";
  return `sim${valor}${via}`;
}

/** @pure — tabela em texto, um bloco por pessoa (o relato pode ser longo). */
export function renderConversaTable(rows: readonly ConversaRow[]): string {
  if (rows.length === 0) return "Ninguém marcou a conversa (com esses filtros).";
  const out = [`${rows.length} pessoa(s) toparam conversar:`, ""];
  for (const r of rows) {
    out.push(`${r.data}  ${r.email}${r.enviou ? "" : "  (não enviou)"}`);
    out.push(`  nome:         ${r.nome ? `${r.nome} (${r.nome_fonte})` : ""}`);
    out.push(`  apoiador:     ${apoioLabel(r)}`);
    out.push(`  uso de IA:    ${r.uso_ia}`);
    out.push(`  situação:     ${r.situacao}`);
    out.push(`  área:         ${r.area}`);
    out.push(`  objetivo:     ${r.motivacao}`);
    out.push(`  atrapalha:    ${r.dificuldades}`);
    out.push(`  maior gasto:  ${r.maior_gasto}`);
    if (r.relato_falha) out.push(`  relato:       ${r.relato_falha.replace(/\n+/g, " / ")}`);
    if (r.apoio_independente) out.push(`  já apoiou:    ${r.apoio_independente}`);
    if (r.apoio_decisao) out.push(`  o que pesa:   ${r.apoio_decisao.replace(/\n+/g, " / ")}`);
    out.push("");
  }
  return out.join("\n");
}

/** `AAAA-MM-DD` que existe no calendário (a comparação com a data da resposta é por texto). */
function isIsoDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export function parseConversaArgs(argv: readonly string[]): { filters: ConversaFilters; json: boolean; help?: true } {
  const filters: ConversaFilters = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (f === "--help" || f === "-h") return { filters, json, help: true };
    if (f === "--json") json = true;
    else if (f in FILTER_FLAGS) {
      const v = argv[++i];
      if (v == null) throw new Error(`${f} sem valor`);
      if (f === "--desde" && !isIsoDate(v)) throw new Error(`--desde precisa de uma data AAAA-MM-DD válida (veio "${v}")`);
      filters[FILTER_FLAGS[f]] = v;
    } else throw new Error(`flag desconhecida: ${f}`);
  }
  return { filters, json };
}

async function main(): Promise<void> {
  let args: ReturnType<typeof parseConversaArgs>;
  try {
    args = parseConversaArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[onboarding-form-conversas] ${(e as Error).message}\n`);
    throw new CliExit(2);
  }
  if (args.help) {
    process.stdout.write(CONVERSA_USAGE);
    return;
  }
  loadProjectEnv();
  const raw = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as { onboarding?: { followup?: FollowupConfigRaw } };
  const cfg = resolveFollowupConfig(raw.onboarding?.followup);
  const responses = await fetchFormResponsesReal(cfg);
  // #12504: rascunhos com "Sim, topo" entram marcados "não enviou"; sem eles
  // (leitura falhou) a lista sai só das respostas enviadas, com aviso.
  let drafts: FormDraft[] = [];
  try {
    drafts = await fetchFormDraftsReal(cfg);
  } catch (e) {
    process.stderr.write(`[onboarding-form-conversas] ⚠ rascunhos não lidos (${(e as Error).message}): a lista sai só com quem enviou.\n`);
  }
  const base = conversaRows(responses, args.filters, drafts);
  const kit = resolveKitConfig();
  if (!kit.ok) process.stderr.write(`[onboarding-form-conversas] ⚠ ${kit.reason} Nomes ficam vazios.\n`);
  let contacts: ApoioContact[] = [];
  try {
    contacts = loadContacts(ROOT);
  } catch (e) {
    process.stderr.write(`[onboarding-form-conversas] ⚠ contacts.jsonl não lido (${(e as Error).message}): só o e-mail do formulário conta.\n`);
  }
  const month = readMonthCacheDetailed(defaultCacheDir("diaria"), competenceMonth());
  const monthExists = existsSync(resolve(defaultCacheDir("diaria"), `${competenceMonth()}.json`));
  if (!monthExists || month.corrupted) process.stderr.write(`[onboarding-form-conversas] ⚠ sem retrato de ${competenceMonth()} em data/apoia-se/diaria: apoiador fica "sem retrato".\n`);
  const rows = await enrichConversaRows(base, {
    kitFirstName: kit.ok ? async (email) => (await findSubscriberByEmail(email, kit.config))?.first_name ?? null : undefined,
    contacts,
    monthStatuses: monthExists && !month.corrupted ? month.cache : null,
  });
  console.log(args.json ? JSON.stringify(rows, null, 2) : renderConversaTable(rows));
}

if (isMainModule(import.meta.url)) {
  void runCli(main, { onError: (e) => process.stderr.write(`[onboarding-form-conversas] erro: ${(e as Error).message}\n`) });
}
