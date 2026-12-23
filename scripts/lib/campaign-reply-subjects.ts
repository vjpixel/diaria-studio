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
 *   - Kit (#15899): broadcasts `completed` dos últimos 45 dias pela API v4
 *     (`collectKitBroadcastSubjects`, fail-soft sem `KIT_API_KEY`).
 * Outros canais com reply-to `pixel@` (ex.: Clarice News mensal) entram via
 * `--campaign-subjects <json>` no CLI do filtro.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enumerateEditionDirs } from "./find-current-edition.ts";
import { parseOnboardingSnippet } from "./onboarding-state.ts";
import { KIT_LIST_ALL_BROADCASTS_MAX_PAGES, listAllBroadcasts, type KitBroadcastSummary } from "./kit-client.ts";
import { resolveKitConfig } from "./kit-config.ts";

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
    listFn?: () => Promise<{ broadcasts: Array<Pick<KitBroadcastSummary, "subject" | "send_at" | "published_at" | "created_at">>; truncated?: boolean }>;
  } = {},
): Promise<KitBroadcastSubjectsResult> {
  const hasKey = opts.hasKey ?? resolveKitConfig().ok;
  if (!hasKey) return { subjects: [], skippedReason: "KIT_API_KEY não definida" };
  const now = (opts.now ?? new Date()).getTime();
  const cutoff = now - (opts.windowDays ?? KIT_SUBJECTS_WINDOW_DAYS) * 86_400_000;
  try {
    const listFn =
      opts.listFn ?? (() => listAllBroadcasts({ status: "completed", maxPages: KIT_SUBJECTS_MAX_PAGES }));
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
