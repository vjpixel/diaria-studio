/**
 * scripts/lib/linkedin-article-mention-gate.ts (#13286)
 *
 * Trava do registro do artigo semanal do LinkedIn: o
 * `social-schedule-rotation.ts --record` de uma linha `linkedin_article` só
 * grava quando a conferência da menção "@diar.ia.br" do post de feed
 * (`weekly-feed-post-mention-audit.ts`, #13261) existe para o ciclo e
 * aprovou.
 *
 * Por que existe: a conferência é um passo em prosa do
 * `/diaria-linkedin-semanal` (Passo 9, item 4) que a sessão precisa lembrar
 * de rodar. A falha original (#13261) foi justamente um passo manual pulado
 * em silêncio, com o post saindo com o link para o site em vez da menção à
 * página. O `--record` é o passo que a sessão roda logo depois de o editor
 * agendar, então é o ponto mecânico onde a falta da conferência vira erro
 * visível em vez de silêncio.
 *
 * O `--record` recebe a DATA (segunda de publicação), não o ciclo: o ciclo
 * sai de `resolveWeeklyLinkedinCycle` (semana de conteúdo anterior à
 * segunda), a mesma conta que a skill usa para montar `data/weekly/{cycle}`.
 *
 * Status `unverified` (o nome aparece sem "@", mas o DOM não mostra sinal de
 * menção) é recusado por padrão; a skill manda o editor confirmar à vista, e
 * só então a sessão passa `allowUnverified` (`--mention-visual-ok` na CLI).
 * `plain-text`, `site-link` e `missing` nunca passam.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWeeklyLinkedinCycle } from "./weekly-linkedin-cycle.ts";

/** Resultado da conferência, relativo ao diretório do ciclo (`data/weekly/{cycle}`). */
export const FEED_POST_MENTION_REL = "_internal/ln-feed-post-mention.json";

export type LinkedinArticleMentionGate =
  | {
      ok: true;
      cycle: string;
      status: string;
      path: string;
      /** #16099: divergência aceita num post publicado MAIS CURTO que o revisado (`textComplete: false`, origem `published`). */
      textIncomplete?: boolean;
    }
  | { ok: false; cycle: string | null; path: string | null; reason: string };

/** "2026-10-26" ou "261026" → "261026". `null` se não reconhecer. */
function toAAMMDD(date: string): string | null {
  if (/^\d{6}$/.test(date)) return date;
  const m = /^20(\d{2})-(\d{2})-(\d{2})$/.exec(date);
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

/**
 * Confere o resultado da conferência da menção para a segunda de publicação
 * `publishDate`. `weeklyRoot` é o diretório que contém `{cycle}/`
 * (`{repo}/data/weekly` em produção; um diretório temporário nos testes).
 */
export function checkLinkedinArticleMentionGate(opts: {
  publishDate: string;
  weeklyRoot: string;
  allowUnverified?: boolean;
  /**
   * #16091/#16094: aceita a divergência `text-differs` (texto do post de feed diferente do revisado), publicado direto ou agendado.
   * Só com a menção lida boa (`mention`/`not-needed`, ou `unverified` com `allowUnverified`) e a leitura completa (`textComplete` não
   * `false`); #16099: leitura incompleta só passa se a origem gravada é o post publicado (`origin: "published"`), que é o post
   * publicado MAIS CURTO com a divergência aceita (o retorno leva `textIncomplete: true`). No diálogo ou sem origem, recusa.
   * `mention`/`unverified` com `textComplete: false` nunca passam, com ou sem flag.
   */
  allowTextDiffers?: boolean;
}): LinkedinArticleMentionGate {
  const aammdd = toAAMMDD(opts.publishDate);
  const res = aammdd ? resolveWeeklyLinkedinCycle(aammdd) : null;
  if (!res) {
    return { ok: false, cycle: null, path: null, reason: `data '${opts.publishDate}' inválida: não deu para resolver o ciclo do LinkedIn semanal.` };
  }
  const { cycle } = res;
  const path = join(opts.weeklyRoot, cycle, FEED_POST_MENTION_REL);
  const rerun =
    `rode a conferência (weekly-feed-post-mention-audit.ts --cycle ${cycle} --dom-json ...): antes de agendar, com o --snippet no diálogo do post ` +
    `(Passo 9 item 4 do /diaria-linkedin-semanal); com o post já publicado, com o --post-snippet --cycle ${cycle} na página do post, em modo leitura (#14621)`;
  if (!existsSync(path)) {
    return { ok: false, cycle, path, reason: `conferência da menção @diar.ia.br ausente para o ciclo ${cycle} (${path}): ${rerun}.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { ok: false, cycle, path, reason: `${path} não é JSON válido (${(e as Error).message.split("\n")[0]}): ${rerun}.` };
  }
  const o = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const status = typeof o.status === "string" ? o.status : "";
  const origin = o.origin === "published" ? "published" : "dialog"; // sem o campo (arquivo antigo): conservador
  const incompleteRead = o.textComplete === false;
  // #16099: `ok: true` só com o texto completo. Um arquivo `mention`/`unverified` com `textComplete: false` (gravado
  // pelo código anterior ao #16099, que aprovava colagem parcial) nunca passa; `textComplete` ausente segue aceito.
  if (o.ok === true && (status === "mention" || status === "not-needed") && !incompleteRead) {
    return { ok: true, cycle, status, path };
  }
  if (status === "unverified" && opts.allowUnverified && !incompleteRead) {
    return { ok: true, cycle, status, path };
  }
  // #16094/#16099: divergência aceita com a menção boa no texto publicado (`unverified` passa com a confirmação visual).
  // Leitura incompleta (`textComplete: false`) só no post PUBLICADO (leitura estável, mais curto, divergência aceita pelo
  // editor); no diálogo ou sem origem é colagem em andamento e segue recusada.
  if (status === "text-differs" && opts.allowTextDiffers && (!incompleteRead || origin === "published")) {
    const mentionOk =
      o.mentionStatus === "mention" || o.mentionStatus === "not-needed" || (o.mentionStatus === "unverified" && opts.allowUnverified);
    if (mentionOk) return { ok: true, cycle, status, path, ...(incompleteRead ? { textIncomplete: true } : {}) };
  }
  const msg = typeof o.message === "string" ? ` (${o.message})` : "";
  const hint =
    status === "empty-field"
      ? `a leitura pegou o campo vazio: leia de novo (ou confira à vista se o texto está no diálogo) e ${rerun}`
      : status === "incomplete"
      ? `o texto do diálogo ainda está incompleto (colagem em andamento): leia de novo e ${rerun}`
      : incompleteRead && (status === "mention" || status === "unverified" || status === "not-needed")
        ? `o texto lido do post está incompleto (textComplete false), então a menção não vale (conferência anterior ao #16099 ou leitura parcial): leia de novo e ${rerun}`
        : status === "unverified"
      ? "o editor precisa confirmar a menção à vista; confirmada, repita o --record com --mention-visual-ok"
      : status === "text-differs"
        ? incompleteRead && origin !== "published"
          ? `o texto lido do post está incompleto (textComplete false: colagem em andamento ou leitura sem origem registrada): leia de novo e ${rerun}`
          : o.mentionStatus === "mention" || o.mentionStatus === "not-needed"
            ? "o texto do post difere do revisado (#16091): corrija o texto no post e rode a conferência de novo, ou, com a divergência aceita pelo editor, repita o --record com --published-direct (artigo publicado direto) ou --accept-text-differs (artigo agendado)"
            : o.mentionStatus === "unverified"
              ? "o texto do post difere do revisado e a menção neste texto não tem sinal no DOM: o editor confirma a menção à vista e a divergência, e o --record repete com --mention-visual-ok mais --published-direct (publicado direto) ou --accept-text-differs (agendado)"
              : `o texto do post difere do revisado e a menção neste texto também não passou (${String(o.mentionStatus ?? "ausente")}): corrija o post e ${rerun}`
        : `corrija a menção no post e ${rerun}`;
  return {
    ok: false,
    cycle,
    path,
    reason: `conferência da menção @diar.ia.br do ciclo ${cycle} reprovou: status '${status || "ausente"}'${msg}. ${hint}.`,
  };
}
