/**
 * campaign-reply-subjects.ts (#9313)
 *
 * Coleta os ASSUNTOS de campanhas enviadas com reply-to de campanha
 * (`CAMPAIGN_REPLY_TO_ADDRESSES` em `newsletter-reply-addresses.ts`) —
 * usado por `filter-subscriber-replies.ts` pra aceitar uma thread
 * endereçada a esse reply-to SÓ quando o assunto dela (sem `Re:`) casa o assunto de uma
 * campanha nossa. `pixel@` também recebe correspondência pessoal do editor,
 * então aceitar o endereço incondicionalmente reabriria o falso positivo do
 * #8997; descartá-lo incondicionalmente (o que o #9186 fazia) some com as
 * respostas dos assinantes da Brevo diária/onboarding.
 *
 * Fontes (todas fail-soft — ausente/corrompido → contribui nada, nunca lança;
 * `data/` não existe em clone fresco/CI):
 *   - Brevo diária: `{edição}/_internal/brevo-diaria-published.json` →
 *     `subject` (gravado por `publish-daily-brevo.ts`), das últimas
 *     `maxEditions` edições.
 *   - Onboarding Brevo: `{snippets_dir}/onboarding-{1,2,3}.md` → `assunto:`
 *     (mesmo parser de `onboarding-welcome-run.ts`).
 *   - Kit (#15899, #17352): broadcasts `completed` dos últimos 45 dias pela API
 *     v4, nas contas da diária E dos cursos (`collectKitBroadcastSubjects` /
 *     `collectKitCursosBroadcastSubjects`, fail-soft sem a chave).
 *   - Gmail (#17352): envios individuais em lote saídos de um reply-to de
 *     campanha (`collectGmailBatchSubjects`, fail-soft sem credencial Google).
 * Outros canais com reply-to `pixel@` (ex.: Clarice News mensal) entram via
 * `--campaign-subjects <json>` no CLI do filtro.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enumerateEditionDirs } from "./find-current-edition.ts";
import { parseOnboardingSnippet } from "./onboarding-state.ts";
import { KIT_LIST_ALL_BROADCASTS_MAX_PAGES, listAllBroadcasts, type KitBroadcastSummary } from "./kit-client.ts";
import { resolveKitConfig, type KitConfig } from "./kit-config.ts";
import { loadKitCursosConfig } from "./kit-cursos-utm.ts";
import { gFetch, googleCredentialsPresent } from "./google-auth.ts";
import { CAMPAIGN_REPLY_TO_ADDRESSES } from "./newsletter-reply-addresses.ts";

/** Janela default — replies chegam dias depois do envio; 30 edições cobre com folga a janela de 14d da query. */
export const DEFAULT_MAX_EDITIONS = 30;

/** Assuntos da Brevo diária das `maxEditions` edições mais recentes em `editionsRoot`. */
export function collectBrevoDiariaSubjects(editionsRoot: string, maxEditions = DEFAULT_MAX_EDITIONS): string[] {
  const dirs = enumerateEditionDirs(editionsRoot);
  const recent = [...dirs.keys()].sort((a, b) => b.localeCompare(a)).slice(0, maxEditions);
  const out: string[] = [];
  for (const aammdd of recent) {
    const dir = dirs.get(aammdd);
    if (!dir) continue;
    const path = join(dir, "_internal", "brevo-diaria-published.json");
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { subject?: unknown };
      if (typeof parsed.subject === "string" && parsed.subject.trim()) out.push(parsed.subject);
    } catch (e) {
      // corrompido → avisa e segue (#16446; o filtro só perde essa edição)
      process.stderr.write(`[campaign-reply-subjects] AVISO: ${path} ilegível (${(e as Error).message})\n`);
    }
  }
  return out;
}

/** Assuntos dos 3 e-mails de onboarding Brevo (`onboarding-{1,2,3}.md`). */
export function collectOnboardingSubjects(snippetsDir: string): string[] {
  const out: string[] = [];
  for (const n of [1, 2, 3]) {
    const path = join(snippetsDir, `onboarding-${n}.md`);
    if (!existsSync(path)) continue;
    try {
      const snip = parseOnboardingSnippet(readFileSync(path, "utf8"), n);
      if (snip?.assunto && snip.assunto.trim()) out.push(snip.assunto);
    } catch {
      // ilegível → ignora
    }
  }
  return out;
}

/** Janela dos broadcasts do Kit: a query do §0-replies olha 14d; 45d cobre com folga o gap entre envio e resposta. */
export const KIT_SUBJECTS_WINDOW_DAYS = 45;

/**
 * Teto de páginas (×100) lidas do `GET /broadcasts` (#15922). A ordem da lista do
 * Kit não é garantida (docstring de `listAllBroadcasts`), então ler só as
 * primeiras páginas pode perder justamente os envios recentes: usa o teto
 * padrão do kit-client (2.000 broadcasts), como `reconcile-send-audiences.ts`.
 * Se ainda assim truncar, o coletor avisa em `skippedReason`.
 */
export const KIT_SUBJECTS_MAX_PAGES = KIT_LIST_ALL_BROADCASTS_MAX_PAGES;

export interface KitBroadcastSubjectsResult {
  subjects: string[];
  /** Motivo de não ter coletado ou de ter coletado incompleto (sem chave, falha de API, lista truncada). `null` quando a coleta rodou inteira. */
  skippedReason: string | null;
}

/**
 * #15899: assuntos dos broadcasts do Kit já enviados (API v4, nunca o conector
 * MCP, #15273). Respostas a broadcasts fora da edição diária (ex.: "Que tarefa
 * você quer ver automatizada…") chegam no reply-to de campanha e, sem o assunto
 * na lista de campanhas, caíam em `droppedByTo`.
 *
 * Fail-soft como as outras fontes: sem `KIT_API_KEY` ou com falha de API
 * devolve `subjects: []` + `skippedReason` (o CLI avisa no stderr), nunca lança.
 * `listFn` é injetável para teste offline.
 */
export async function collectKitBroadcastSubjects(
  opts: {
    now?: Date;
    windowDays?: number;
    hasKey?: boolean;
    /** Nome da variável da chave, só para o motivo relatado. */
    keyName?: string;
    /** Conta a consultar; ausente = a da diária (`KIT_API_KEY`). */
    config?: KitConfig;
    listFn?: () => Promise<{ broadcasts: Array<Pick<KitBroadcastSummary, "subject" | "send_at" | "published_at" | "created_at">>; truncated?: boolean }>;
  } = {},
): Promise<KitBroadcastSubjectsResult> {
  const hasKey = opts.hasKey ?? resolveKitConfig().ok;
  if (!hasKey) return { subjects: [], skippedReason: `${opts.keyName ?? "KIT_API_KEY"} não definida` };
  const now = (opts.now ?? new Date()).getTime();
  const cutoff = now - (opts.windowDays ?? KIT_SUBJECTS_WINDOW_DAYS) * 86_400_000;
  try {
    const listFn =
      opts.listFn ??
      (() => listAllBroadcasts({ status: "completed", maxPages: KIT_SUBJECTS_MAX_PAGES, config: opts.config }));
    const { broadcasts, truncated } = await listFn();
    const out: string[] = [];
    for (const b of broadcasts) {
      if (typeof b.subject !== "string" || !b.subject.trim()) continue;
      const when = Date.parse(b.send_at ?? b.published_at ?? b.created_at ?? "");
      // Sem data legível, mantém: o filtro só aceita o assunto exato, então sobrar um é inofensivo.
      if (Number.isFinite(when) && when < cutoff) continue;
      out.push(b.subject);
    }
    // #15922: lista truncada pelo teto de páginas pode ter deixado de fora os envios recentes.
    return {
      subjects: out,
      skippedReason: truncated
        ? `lista de broadcasts do Kit truncada no teto de ${KIT_SUBJECTS_MAX_PAGES} páginas; assuntos recentes podem faltar`
        : null,
    };
  } catch (err) {
    return { subjects: [], skippedReason: `falha na API do Kit: ${(err as Error).message}` };
  }
}

/**
 * #17352: mesma coleta na conta Kit dos cursos (`platform.config.json` →
 * `kit_cursos.api_key_env`), de onde saíram os convites do "Delegue ao Claude".
 * Falha aqui não afeta a conta da diária.
 */
export async function collectKitCursosBroadcastSubjects(
  opts: {
    now?: Date;
    env?: Record<string, string | undefined>;
    keyName?: string;
    listFn?: NonNullable<Parameters<typeof collectKitBroadcastSubjects>[0]>["listFn"];
  } = {},
): Promise<KitBroadcastSubjectsResult> {
  let keyName = opts.keyName;
  try {
    keyName ??= loadKitCursosConfig().apiKeyEnv;
  } catch (err) {
    return { subjects: [], skippedReason: `config kit_cursos ilegível: ${(err as Error).message}` };
  }
  const apiKey = (opts.env ?? process.env)[keyName];
  return collectKitBroadcastSubjects({
    now: opts.now,
    hasKey: !!apiKey,
    keyName,
    config: apiKey ? { apiKey } : undefined,
    listFn: opts.listFn,
  });
}

/**
 * Mínimo de mensagens originais com o mesmo assunto para contar como envio em
 * lote. `pixel@` também é a caixa pessoal do editor: um e-mail avulso (1 ou 2
 * mensagens) não pode liberar a resposta como se fosse de campanha (#8997).
 */
export const GMAIL_BATCH_MIN_MESSAGES = 3;

/** Teto de mensagens enviadas lidas (5 páginas de 100). */
export const GMAIL_BATCH_MAX_PAGES = 5;

const GMAIL_REQUEST_TIMEOUT_MS = 15_000;
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const REPLY_OR_FORWARD_RE = /^\s*(re|res|fwd?|enc|aw)\s*:/i;

/**
 * #17352: assuntos de envios feitos direto pelo Gmail, um destinatário por
 * mensagem (ex.: "O Manual de Bolso de dezembro chegou?", agendados pelo
 * editor), que nenhuma API de ESP conhece. Só GET; lê apenas o cabeçalho
 * `Subject` das mensagens SENT saídas de `CAMPAIGN_REPLY_TO_ADDRESSES`.
 * Fail-soft: sem credencial ou com erro, `subjects: []` + `skippedReason`.
 */
export async function collectGmailBatchSubjects(
  opts: {
    windowDays?: number;
    hasCredentials?: boolean;
    fetchFn?: (url: string) => Promise<Response>;
  } = {},
): Promise<KitBroadcastSubjectsResult> {
  if (!(opts.hasCredentials ?? googleCredentialsPresent())) {
    return { subjects: [], skippedReason: "credenciais Google ausentes" };
  }
  // gFetch não tem prazo próprio: sem o sinal, Gmail pendurado travaria o filtro.
  const fetchFn = opts.fetchFn ?? ((url: string) => gFetch(url, { signal: AbortSignal.timeout(GMAIL_REQUEST_TIMEOUT_MS) }));
  const getJson = async <T>(url: string): Promise<T> => {
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const from = CAMPAIGN_REPLY_TO_ADDRESSES.join(" OR ");
  const q = encodeURIComponent(`in:sent from:(${from}) newer_than:${opts.windowDays ?? KIT_SUBJECTS_WINDOW_DAYS}d`);
  try {
    const ids: string[] = [];
    let pageToken = "";
    for (let page = 0; page < GMAIL_BATCH_MAX_PAGES; page++) {
      const list = await getJson<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(
        `${GMAIL_API}?q=${q}&maxResults=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
      );
      ids.push(...(list.messages ?? []).map((m) => m.id));
      pageToken = list.nextPageToken ?? "";
      if (!pageToken) break;
    }
    const counts = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 10) {
      const batch = await Promise.all(
        ids.slice(i, i + 10).map((id) =>
          getJson<{ payload?: { headers?: Array<{ name: string; value: string }> } }>(
            `${GMAIL_API}/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject`,
          ),
        ),
      );
      for (const msg of batch) {
        const subject = msg.payload?.headers?.find((h) => h.name.toLowerCase() === "subject")?.value?.trim();
        if (!subject || REPLY_OR_FORWARD_RE.test(subject)) continue;
        counts.set(subject, (counts.get(subject) ?? 0) + 1);
      }
    }
    return {
      subjects: [...counts].filter(([, n]) => n >= GMAIL_BATCH_MIN_MESSAGES).map(([s]) => s),
      skippedReason: pageToken
        ? `mensagens enviadas truncadas no teto de ${GMAIL_BATCH_MAX_PAGES} páginas; lotes mais antigos podem faltar`
        : null,
    };
  } catch (err) {
    return { subjects: [], skippedReason: `falha na API do Gmail: ${(err as Error).message}` };
  }
}
