/**
 * count-subscriptions-by-utm.ts (#2457)
 *
 * Script de análise read-only: agrega assinantes do Beehiiv por `utm_source`
 * para rastrear quantos chegaram via newsletter mensal Clarice.
 *
 * O link de inscrição da diária que sai DENTRO da mensal deve carregar
 * `?utm_source=clarice` — assim este script consegue identificar os
 * assinantes da diária que vieram por esse canal. Ver seção "Configuração"
 * abaixo sobre onde adicionar o parâmetro.
 *
 * ## Configuração do utm_source na mensal (ação do editor)
 *
 * O link de inscrição da diária que aparece no ENCERRAMENTO da mensal
 * (escrito pelo `writer-monthly`) deve usar:
 *
 *   https://diar.ia.br/?utm_source=clarice
 *
 * Desde 260723 o diar.ia.br está no Cloudflare e o redirect preserva a query
 * string (#2613 — o drop antigo era do redirect Registro.br). diar.ia.br é o
 * href canônico; links antigos com diaria.beehiiv.com continuam válidos.
 * Esse link não está hardcoded no código — o `writer-monthly` o gera via
 * `context/templates/newsletter-monthly.md` (seção ENCERRAMENTO). O editor
 * deve garantir que o rascunho e o template contenham essa URL com o parâmetro.
 * O Beehiiv captura automaticamente `utm_source` quando alguém se inscreve
 * clicando num link com esse parâmetro.
 *
 * ## Uso
 *
 *   npx tsx scripts/count-subscriptions-by-utm.ts
 *   npx tsx scripts/count-subscriptions-by-utm.ts --source clarice
 *   npx tsx scripts/count-subscriptions-by-utm.ts --json
 *
 * Flags:
 *   --source <nome>   Filtra para exibir detalhes só de uma fonte específica.
 *   --json            Emite o resultado como JSON (stdout) para uso em pipelines.
 *   --turma <T>       Conta dos cursos: só a turma T (#16356), o valor de
 *                     `fields.aula` (AAAA-MM-DD) ou `sem-campo`.
 *   --sem-cursos      Não lê a conta Kit dos cursos (#15012, ver abaixo).
 *
 * ## Saída
 *
 * Sem --json: tabela no stderr + total por utm_source.
 * Com --json: {
 *   counts: Record<string, number>,                        // por utm_source
 *   campaignCounts: Record<string, number>,                // por utm_campaign (#4041)
 *   mediumCounts: Record<string, Record<string, number>>,  // utm_source → utm_medium (#12066)
 *   total: number,
 *   fetched_at: string,
 * }
 * Chave `__none__` = valor ausente/vazio, nos três mapas. `--json` ignora
 * `--source`: o resultado sai inteiro (o filtro só vale para a tabela).
 *
 * ## Conta Kit dos cursos (#15012)
 *
 * As inscrições na aula (`/evento/delegueclaude`) vão para a conta Kit dos
 * CURSOS, não para a da diária. Depois da contagem da diária (os campos de
 * topo acima, inalterados), o script lê os forms de `platform.config.json` →
 * `kit_cursos.utm_forms` com a key de `kit_cursos.api_key_env`
 * (`KIT_CURSOS_API_KEY`) e conta cada form À PARTE, com a UTM tirada de
 * `referrer_utm_parameters` (reserva: a query string do `referrer`). No JSON,
 * em `kit_cursos: { status: "ok"|"skipped"|"error", reason?, forms: [{
 * account: "kit-cursos", form_id, label, counts, campaignCounts,
 * mediumCounts, tripleCounts, total, fetched_at }] }`, com `tripleCounts`
 * contando `"{source}/{medium}/{campaign}"` (#15222). Cada form traz também
 * `turma` (o filtro, ou `null`) e `porTurma` (inscritos do form inteiro por
 * turma, #16356: o campo `aula` guarda só o último valor). Conta todo inscrito do form
 * (`status=all`), inclusive quem cancelou depois: o que se mede é inscrição.
 * `--sem-cursos` pula essa leitura. Key ausente = `status: "skipped"` (sai 0);
 * erro de API ou de config = `status: "error"` e exit 1, com a contagem da
 * diária já impressa (`exitCodeForCursos`). O motivo sai na seção dos cursos
 * no modo texto e numa linha de stderr no `--json` (`cursosStderrNotice`).
 *
 * Env:
 *   BEEHIIV_API_KEY           obrigatório
 *   BEEHIIV_PUBLICATION_ID    opcional — fallback p/ platform.config.json
 *   BEEHIIV_API_URL           opcional — override para tests
 *   KIT_CURSOS_API_KEY        opcional — conta Kit dos cursos (#15012)
 *
 * Exit codes: 0=sucesso (inclusive conta dos cursos `skipped`), 1=erro de API
 * ou config inválida em `kit_cursos` (ou `--turma` inválida), 2=credencial Beehiiv da conta da diária
 * ausente (`loadBeehiivConfig`).
 */

import "dotenv/config";
import { loadBeehiivConfig, beehiivApiBase } from "./lib/beehiiv-config.ts";
import { applyCliAction, isMainModule, parseArgs, type CliSpec } from "./lib/cli-args.ts";
import { listAllFormSubscribers, listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import type { KitConfig } from "./lib/kit-config.ts";
import {
  AVISO_TURMA,
  ehTurmaValida,
  extractFormSubscriberUtm,
  turmaDoInscrito,
  loadKitCursosConfig,
  resolveKitCursosApiKey,
  type KitCursosConfig,
  type KitFormSubscriberReferrer,
} from "./lib/kit-cursos-utm.ts";
import { resolveNewsletterSubscriberBackend } from "./lib/shared/newsletter-subscriber-source.ts";

const BEEHIIV_API = beehiivApiBase(); // #2834/#2850: base URL centralizada em lib/beehiiv-config.ts
const PER_PAGE = 100;
const RATE_LIMIT_DELAY_MS = 300;
const MAX_RETRIES = 5;

/** Campos de UTM que o Beehiiv expõe na subscription. */
export interface SubscriptionUtm {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_channel: string | null;
  referring_site: string | null;
}

/** Subscription com apenas os campos de atribuição que nos interessam. */
export interface SubscriptionAttribution {
  id: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_channel: string | null;
  referring_site: string | null;
}

/** Resultado agregado por utm_source (e, desde o #4041, por utm_campaign). */
export interface UtmCountResult {
  counts: Record<string, number>;
  /**
   * #4041: contagem por `utm_campaign` normalizado. Aditivo — os callers
   * antigos (CLI `--source`, `formatCountsTable`) só olham `counts`. A página
   * `/utms` do Studio precisa desta fatia pra cruzar com o registry, já que o
   * sufixo de posição do #4040 vive no campaign, não no source.
   */
  campaignCounts: Record<string, number>;
  /**
   * #12066: contagem por `utm_source` e, dentro dele, por `utm_medium`
   * normalizado (`{ dossiemaster: { topo: 3, rodape: 1 } }`). Aditivo e
   * opcional — fetchers antigos/mocks que não preenchem seguem válidos.
   */
  mediumCounts?: Record<string, Record<string, number>>;
  total: number;
  fetched_at: string;
}

/**
 * Normaliza o valor de um parâmetro UTM (source, medium ou campaign):
 * - null / undefined / "" → "__none__" (sem UTM)
 * - qualquer outro valor → lowercase trimmed
 *
 * @pure testável sem I/O
 */
export function normalizeUtmValue(raw: unknown): string {
  if (raw == null) return "__none__";
  const s = String(raw).trim().toLowerCase();
  return s === "" ? "__none__" : s;
}

/**
 * Agrega um array de subscription objects por utm_source normalizado.
 *
 * @pure testável sem I/O
 *
 * @param subs  Array de objetos com pelo menos `{ utm_source?: unknown }`.
 * @returns     Map com contagem por utm_source (key "__none__" para ausentes).
 */
export function aggregateByUtmSource(subs: Array<Record<string, unknown>>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const sub of subs) {
    const key = normalizeUtmValue(sub["utm_source"]);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * Agrega por `utm_campaign` normalizado (#4041). Mesma normalização de
 * `normalizeUtmValue` — `__none__` pra ausente/vazio.
 *
 * @pure testável sem I/O
 */
export function aggregateByUtmCampaign(subs: Array<Record<string, unknown>>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const sub of subs) {
    const key = normalizeUtmValue(sub["utm_campaign"]);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * Agrega por `utm_source` e, dentro dele, por `utm_medium` (#12066). Mesma
 * normalização de `normalizeUtmValue` nos dois níveis (`__none__` pra ausente).
 *
 * @pure testável sem I/O
 */
export function aggregateByUtmSourceMedium(
  subs: Array<Record<string, unknown>>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const sub of subs) {
    const source = normalizeUtmValue(sub["utm_source"]);
    const medium = normalizeUtmValue(sub["utm_medium"]);
    const bucket = (out[source] ??= {});
    bucket[medium] = (bucket[medium] ?? 0) + 1;
  }
  return out;
}

/**
 * Formata a tabela de contagens para exibição human-friendly.
 *
 * @pure testável sem I/O
 */
export function formatCountsTable(
  counts: Record<string, number>,
  total: number,
  keyLabel = "utm_source", // #15012: a tabela da conta dos cursos rotula o triplo
  countLabel = "assinantes", // #15222: a conta dos cursos conta inscritos, não assinantes
): string {
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) return `(nenhum ${countLabel.replace(/s$/, "")} encontrado)`;

  const maxKeyLen = Math.max(...rows.map(([k]) => k.length), keyLabel.length);
  const header = `${keyLabel.padEnd(maxKeyLen)}  ${countLabel.padStart(10)}  %`;
  const sep = "-".repeat(header.length);
  const lines = [header, sep];

  for (const [key, count] of rows) {
    const pct = total > 0 ? ((count / total) * 100).toFixed(1) : "0.0";
    lines.push(`${key.padEnd(maxKeyLen)}  ${String(count).padStart(10)}  ${pct}%`);
  }
  lines.push(sep);
  lines.push(`${"TOTAL".padEnd(maxKeyLen)}  ${String(total).padStart(10)}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// HTTP helpers (mesmo padrão do backup-beehiiv.ts)
// ---------------------------------------------------------------------------

interface FetchResult<T> {
  ok: boolean;
  status: number;
  body: T | null;
}

interface Page<T> {
  data?: T[];
  total_results?: number;
  limit?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiFetch<T>(path: string, apiKey: string, retries = 0): Promise<FetchResult<T>> {
  await sleep(RATE_LIMIT_DELAY_MS);
  const res = await fetch(`${BEEHIIV_API}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });

  if (res.status === 429 && retries < MAX_RETRIES) {
    await res.body?.cancel().catch(() => {});
    const retryAfter = parseInt(res.headers.get("Retry-After") ?? "60", 10);
    const wait = Math.max(retryAfter * 1000, 30_000);
    process.stderr.write(
      `[count-subscriptions-by-utm] rate-limited — esperando ${Math.round(wait / 1000)}s (tentativa ${retries + 1}/${MAX_RETRIES})\n`,
    );
    await sleep(wait);
    return apiFetch<T>(path, apiKey, retries + 1);
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status, body: null };
  }
  return { ok: true, status: res.status, body: (await res.json()) as T };
}

// ---------------------------------------------------------------------------
// Core: drena todas as páginas de subscriptions e agrega por utm_source
// ---------------------------------------------------------------------------

/**
 * Busca todas as subscriptions do Beehiiv (paginado) e agrega por utm_source.
 *
 * Não exportado como puro porque depende de I/O (fetch); testado via mock
 * da fetch global ou via integração com BEEHIIV_API_URL override.
 */
export async function fetchAndAggregate(
  publicationId: string,
  apiKey: string,
): Promise<UtmCountResult> {
  const allSubs: Array<Record<string, unknown>> = [];
  let page = 1;
  let more = true;
  let totalResults: number | null = null;

  while (more) {
    // Beehiiv v2: `expand[]=utm_params` expõe utm_source/utm_medium/utm_campaign/
    // utm_channel dentro de cada subscription object.
    // Sem esse expand, os campos ficam ausentes na resposta.
    const path =
      `/publications/${publicationId}/subscriptions` +
      `?expand[]=utm_params&limit=${PER_PAGE}&page=${page}`;
    const res = await apiFetch<Page<Record<string, unknown>>>(path, apiKey);

    if (!res.ok) {
      throw new Error(
        `[count-subscriptions-by-utm] Beehiiv API ${res.status} em subscriptions página ${page}`,
      );
    }

    const body = res.body!;
    const chunk = body.data ?? [];
    allSubs.push(...chunk);
    if (body.total_results != null) totalResults = body.total_results;

    // Mesmo guard de anti-truncamento do backup-beehiiv.ts (#1897):
    // prefere total_results; fallback para "got < PER_PAGE" → última página.
    if (chunk.length === 0) {
      more = false;
    } else if (totalResults != null) {
      more = allSubs.length < totalResults;
    } else {
      // #2457 fix: usar o `limit` REPORTADO pela API (Beehiiv capa ~10/página, #1897),
      // não PER_PAGE — senão numa base sem total_results o loop para na 1ª página
      // (undercount silencioso). Página cheia (== limit da API) → há mais.
      const apiLimit =
        typeof body.limit === "number" && body.limit > 0 ? body.limit : PER_PAGE;
      more = chunk.length >= apiLimit;
    }

    process.stderr.write(
      `[count-subscriptions-by-utm] página ${page}: ${chunk.length} subscriptions (${allSubs.length}${totalResults != null ? `/${totalResults}` : ""} total)\n`,
    );
    page++;
  }

  // #2457 fix: guard anti-truncação pós-loop (como backup-beehiiv.ts) — se a API
  // reportou total_results mas não drenamos tudo (página vazia mid-drain, hiccup),
  // é truncamento silencioso → falhar em vez de retornar contagem parcial autoritativa.
  if (totalResults != null && allSubs.length < totalResults) {
    throw new Error(
      `[count-subscriptions-by-utm] truncado: ${allSubs.length}/${totalResults} subscriptions drenadas — contagem incompleta, abortando.`,
    );
  }

  return {
    counts: aggregateByUtmSource(allSubs),
    campaignCounts: aggregateByUtmCampaign(allSubs), // #4041
    mediumCounts: aggregateByUtmSourceMedium(allSubs), // #12066
    total: allSubs.length,
    fetched_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Kit (#6051 — leitura condicional via publishing.newsletter.subscriber_backend,
// ver scripts/lib/shared/newsletter-subscriber-source.ts)
// ---------------------------------------------------------------------------

/**
 * Equivalente Kit de `fetchAndAggregate` — pagina `/v4/subscribers` inteiro
 * (`listAllKitSubscribers`, `includeAttribution: true`) e agrega por
 * `utm_source`/`utm_campaign`, reusando as mesmas funções puras de
 * normalização/agregação (`aggregateByUtmSource`/`aggregateByUtmCampaign` já
 * leem `utm_source`/`utm_campaign` de um `Record<string, unknown>` — o
 * achatamento abaixo projeta a fonte certa pros mesmos 2 campos no nível
 * raiz).
 *
 * **Fonte primária: `fields` (custom fields), não `attribution` (#7359).**
 * Corrigido depois do achado do #7174: o bloco `attribution` nativo do Kit
 * vem SEMPRE presente mas com UTM nulo pra quem se cadastrou via
 * `POST /v4/subscribers` (os workers de assinatura, #6339/#6048 — a origem
 * real de praticamente todo cadastro hoje, incluindo o form da home que
 * chama `POST /jogar/subscribe`). A atribuição real desses cadastros vive
 * nos custom fields `utm_source`/`utm_campaign`
 * (`workers/poll/wrangler.toml` → `KIT_UTM_SOURCE_FIELD`/
 * `KIT_UTM_CAMPAIGN_FIELD`, escritos por `subscribeToKit`,
 * `workers/poll/src/subscribe.ts`) — mesmo contrato documentado em
 * `ingestKitRoster` (`scripts/lib/kit-subscribers-ingest.ts`): "`utm_source`/
 * ... ← `fields` (custom fields), NUNCA `attribution`". `attribution`
 * continua como FALLBACK — cobre o caso legítimo (mas hoje minoritário) de
 * quem se cadastrou pelo formulário nativo hospedado no Kit (ver docstring
 * de `newsletter-subscriber-source.ts`). Ausência dos dois normaliza pra
 * `"__none__"`, igual ao caminho Beehiiv sem UTM.
 */
export async function fetchAndAggregateKit(config?: KitConfig): Promise<UtmCountResult> {
  const subscribers = await listAllKitSubscribers(config, { includeAttribution: true });
  const flattened: Array<Record<string, unknown>> = subscribers.map((s) => {
    const fields = s.fields ?? {};
    return {
      utm_source: fields.utm_source ?? s.attribution?.utm_source ?? null,
      utm_medium: fields.utm_medium ?? s.attribution?.utm_medium ?? null,
      utm_campaign: fields.utm_campaign ?? s.attribution?.utm_campaign ?? null,
    };
  });
  return {
    counts: aggregateByUtmSource(flattened),
    campaignCounts: aggregateByUtmCampaign(flattened),
    mediumCounts: aggregateByUtmSourceMedium(flattened), // #12066
    total: flattened.length,
    fetched_at: new Date().toISOString(),
  };
}

/**
 * Dispatch por `publishing.newsletter.subscriber_backend` (#7395) — usado
 * pelo CLI guard abaixo. `studio-utms.ts` já fazia essa ramificação por
 * conta própria; este helper existe pra o CLI standalone (usado direto pelo
 * editor/agentes pra medir cadastro por UTM) parar de sempre bater na
 * Beehiiv independente da config. Fetchers injetáveis (default os reais)
 * pra ser testável sem rede — mesmo padrão de `studio-utms.ts`
 * (`fetchSubscriptions`/`fetchSubscriptionsKit`).
 */
export function fetchByBackend(
  backend: "beehiiv" | "kit",
  fetchers: {
    fetchBeehiiv?: () => Promise<UtmCountResult>;
    fetchKit?: () => Promise<UtmCountResult>;
  } = {},
): Promise<UtmCountResult> {
  if (backend === "kit") return (fetchers.fetchKit ?? fetchAndAggregateKit)();
  const fetchBeehiiv =
    fetchers.fetchBeehiiv ??
    (() => {
      const cfg = loadBeehiivConfig("[count-subscriptions-by-utm]");
      return fetchAndAggregate(cfg.publicationId, cfg.apiKey);
    });
  return fetchBeehiiv();
}

// ---------------------------------------------------------------------------
// Conta Kit dos cursos (#15012) — inscrições da aula, contadas por form
// ---------------------------------------------------------------------------

/** Contagem de um form: os mapas da diária + o triplo source/medium/campaign. */
export interface FormUtmCountResult extends UtmCountResult {
  /** `"{source}/{medium}/{campaign}"` normalizados → inscritos. */
  tripleCounts: Record<string, number>;
}

/** Contagem de um form da conta dos cursos, rotulada pela conta e pelo form. */
export interface KitCursosFormResult extends FormUtmCountResult {
  account: "kit-cursos";
  form_id: number;
  label: string;
  /** Filtro aplicado (#16356); `null` = todas as turmas. */
  turma: string | null;
  /** Inscritos do form inteiro por turma, mesmo com filtro. */
  porTurma: Record<string, number>;
}

export type KitCursosResult =
  | { status: "ok"; forms: KitCursosFormResult[] }
  | { status: "skipped"; reason: string; forms: KitCursosFormResult[] }
  | { status: "error"; reason: string; forms: KitCursosFormResult[] };

/**
 * Agrega os inscritos de um form pela UTM do `referrer` (#15012), com as
 * mesmas funções e a mesma normalização (`__none__`) da conta da diária.
 *
 * @pure dado `fetchedAt`
 */
export function aggregateFormSubscribers(
  subs: KitFormSubscriberReferrer[],
  fetchedAt: string = new Date().toISOString(),
): FormUtmCountResult {
  const flattened = subs.map((s) => ({ ...extractFormSubscriberUtm(s) }) as Record<string, unknown>);
  const tripleCounts: Record<string, number> = {};
  for (const u of flattened) {
    const k = ["utm_source", "utm_medium", "utm_campaign"].map((f) => normalizeUtmValue(u[f])).join("/");
    tripleCounts[k] = (tripleCounts[k] ?? 0) + 1;
  }
  return {
    tripleCounts,
    counts: aggregateByUtmSource(flattened),
    campaignCounts: aggregateByUtmCampaign(flattened),
    mediumCounts: aggregateByUtmSourceMedium(flattened),
    total: flattened.length,
    fetched_at: fetchedAt,
  };
}

/**
 * Lê os forms de `kit_cursos.utm_forms` e conta cada um. Nunca lança: key
 * ausente sai `skipped`; config inválida ou erro de API saem `error` com o
 * motivo (e os forms que já tinham sido lidos). Dependências injetáveis para
 * teste sem rede.
 */
export async function fetchKitCursosForms(
  deps: {
    loadConfig?: () => KitCursosConfig;
    env?: Record<string, string | undefined>;
    listForm?: (formId: number, apiKey: string) => Promise<KitFormSubscriberReferrer[]>;
    /** Só esta turma (#16356). */
    turma?: string;
  } = {},
): Promise<KitCursosResult> {
  let cfg: KitCursosConfig;
  try {
    cfg = (deps.loadConfig ?? loadKitCursosConfig)();
  } catch (e) {
    return { status: "error", reason: (e as Error).message, forms: [] };
  }
  const key = resolveKitCursosApiKey(cfg, deps.env ?? process.env);
  if (!key.ok) return { status: "skipped", reason: key.reason, forms: [] };
  const listForm =
    deps.listForm ??
    ((formId: number, apiKey: string) => listAllFormSubscribers(formId, { apiKey }, { status: "all" }));
  const forms: KitCursosFormResult[] = [];
  for (const f of cfg.forms) {
    try {
      const subs = await listForm(f.id, key.apiKey);
      const porTurma: Record<string, number> = {};
      for (const s of subs) porTurma[turmaDoInscrito(s)] = (porTurma[turmaDoInscrito(s)] ?? 0) + 1;
      const daTurma = deps.turma === undefined ? subs : subs.filter((s) => turmaDoInscrito(s) === deps.turma);
      forms.push({
        account: "kit-cursos",
        form_id: f.id,
        label: f.label,
        turma: deps.turma ?? null,
        porTurma,
        ...aggregateFormSubscribers(daTurma),
      });
    } catch (e) {
      return { status: "error", reason: `form ${f.id} (${f.label}): ${String(e)}`, forms };
    }
  }
  return { status: "ok", forms };
}

/**
 * Tabela por form da conta dos cursos: `utm_source / utm_medium / utm_campaign`
 * com a contagem, maior primeiro. O triplo é a unidade porque é ele que separa
 * NexTags (`instagram/nextags/aula-delegueclaude`) de anúncio e de e-mail.
 *
 * @pure
 */
export function formatKitCursosSection(result: KitCursosResult): string {
  const lines: string[] = ["", "=== conta Kit dos cursos (separada da diária) ==="];
  if (result.status !== "ok") lines.push(`[${result.status}] ${result.reason}`);
  for (const f of result.forms) {
    const filtro = f.turma === null ? "" : `, turma ${f.turma}`;
    lines.push("", `form ${f.form_id} — ${f.label} (${f.total} inscritos${filtro})`);
    const turmas = Object.entries(f.porTurma).map(([t, n]) => `${t}=${n}`).join(", ");
    if (turmas) lines.push(`por turma no form: ${turmas}. ${AVISO_TURMA}`);
    lines.push(formatCountsTable(f.tripleCounts, f.total, "source/medium/campaign", "inscritos"));
  }
  return lines.join("\n");
}

/**
 * Exit code do CLI pelo resultado da conta dos cursos (#15222): só `error` sai
 * 1; `skipped` (key ausente) e `--sem-cursos` (`null`) saem 0, com a contagem
 * da diária já impressa.
 *
 * @pure
 */
export function exitCodeForCursos(cursos: KitCursosResult | null): 0 | 1 {
  return cursos?.status === "error" ? 1 : 0;
}

/**
 * Linha de aviso no stderr sobre a conta dos cursos (#15222), ou `null`. No
 * modo texto a seção já traz `[status] motivo` no stdout, então o stderr
 * repetiria a mesma mensagem; só o `--json`, cuja saída não é para leitura
 * humana, ganha a linha.
 *
 * @pure
 */
export function cursosStderrNotice(cursos: KitCursosResult | null, jsonMode: boolean): string | null {
  if (!jsonMode || !cursos) return null;
  if (cursos.status === "skipped") return `[count-subscriptions-by-utm] AVISO (conta dos cursos): ${cursos.reason}\n`;
  if (cursos.status === "error") return `[count-subscriptions-by-utm] ERRO (conta dos cursos): ${cursos.reason}\n`;
  return null;
}

// ---------------------------------------------------------------------------
// CLI guard
// ---------------------------------------------------------------------------

export const CLI_SPEC: CliSpec = {
  script: "scripts/count-subscriptions-by-utm.ts",
  booleans: ["json", "sem-cursos"],
  values: ["source", "turma"],
};

/**
 * Lê o argv já aceito por `resolveCliAction(argv, CLI_SPEC)`, nas formas
 * `--flag valor` e `--flag=valor`. Turma fora do formato lança: nunca cai no
 * form inteiro (#16356). @pure
 */
export function parseCountArgs(argv: string[]): {
  jsonMode: boolean;
  semCursos: boolean;
  filterSource: string | null;
  turma: string | undefined;
} {
  const { flags, values } = parseArgs(argv);
  const turma = values["turma"];
  if (turma !== undefined && !ehTurmaValida(turma)) {
    throw new Error(`--turma deve ser AAAA-MM-DD ou sem-campo (recebido: ${turma || "nada"})`);
  }
  return {
    jsonMode: flags.has("json"),
    semCursos: flags.has("sem-cursos"),
    filterSource: values["source"] ?? null,
    turma,
  };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);

  // #7395 — este CLI ficava hardcoded no Beehiiv, sem checar
  // publishing.newsletter.subscriber_backend: com a Beehiiv zerada (#7386),
  // sempre reportava a base errada mesmo depois do switchover pro Kit.
  // studio-utms.ts já ramifica corretamente por resolveNewsletterSubscriberBackend
  // — este bloco passa a seguir o mesmo padrão.
  const backend = resolveNewsletterSubscriberBackend();

  const main = async (): Promise<void> => {
    const argvExit = applyCliAction(args, CLI_SPEC);
    if (argvExit !== null) {
      process.exitCode = argvExit;
      return;
    }
    const { jsonMode, semCursos, filterSource, turma } = parseCountArgs(args);
    const result = await fetchByBackend(backend);
    // #15012: a conta Kit dos cursos (inscrições da aula) vem depois e à parte;
    // nunca entra nos campos de topo, que seguem sendo só a diária.
    const cursos = semCursos ? null : await fetchKitCursosForms({ turma });

    if (jsonMode) {
      const out = cursos ? { ...result, kit_cursos: cursos } : result;
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    } else {
      const counts = filterSource
        ? Object.fromEntries(
            Object.entries(result.counts).filter(([k]) => k === normalizeUtmValue(filterSource)),
          )
        : result.counts;

      process.stderr.write(
        `\n[count-subscriptions-by-utm] Resultado da conta da diária (fetched_at=${result.fetched_at})\n\n`,
      );
      process.stdout.write(formatCountsTable(counts, result.total) + "\n");

      const mensal = result.counts["clarice"] ?? 0;
      const pct = result.total > 0 ? ((mensal / result.total) * 100).toFixed(1) : "0.0";
      process.stderr.write(
        `\n[count-subscriptions-by-utm] via clarice: ${mensal} (${pct}% do total de ${result.total})\n`,
      );
      if (cursos) process.stdout.write(formatKitCursosSection(cursos) + "\n");
    }

    const notice = cursosStderrNotice(cursos, jsonMode);
    if (notice) process.stderr.write(notice);
    const cursosExit = exitCodeForCursos(cursos);
    if (cursosExit !== 0) process.exitCode = cursosExit;
  };

  main().catch((err) => {
    process.stderr.write(`[count-subscriptions-by-utm] ERRO: ${String(err)}\n`);
    // #9911: exitCode, não process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
    process.exitCode = 1;
  });
}
