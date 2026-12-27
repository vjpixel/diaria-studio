/**
 * scripts/lib/linkedin-weekly-postpublish.ts (#14421)
 *
 * Conferência pós-publicação do artigo semanal do LinkedIn
 * (`/diaria-linkedin-semanal`, Passo 9), feita por uma task local do app
 * Claude desktop (Claude in Chrome) logo depois do horário de publicação, sem
 * depender de o editor lembrar de avisar a sessão.
 *
 * Por que existe: a conferência da menção @diar.ia.br do post de feed
 * (#13261) e o `--record` do horário (#13286) dependiam do editor avisar antes
 * de agendar. No ciclo 26w48 ele agendou sem passar pela conferência, o
 * `--record` recusou, e o LinkedIn não abre artigo agendado para edição. A
 * conferência passou a ser possível só depois da publicação, e ninguém a
 * fazia. A âncora "diar.ia.br" da abertura do artigo (#10385, href reescrito
 * pelo LinkedIn para o site) também ficava sem verificação depois do ajuste
 * manual. Desde o #15085 (08/12/2026, decisão do editor) o render deixa essa
 * menção em texto puro: com o `ln-{cycle}.html` atual o julgamento da âncora
 * sai `not-applicable`, e a conferência fica como rede de segurança para
 * artigos de render antigo.
 *
 * Este módulo é puro (sem I/O): monta a definição da task de uma vez só
 * (`buildPostPublishTaskSpec`), traz o snippet que lê as âncoras do artigo
 * publicado (`ARTICLE_MENTION_DOM_SNIPPET`), julga a âncora
 * (`auditArticleMentionAnchor`) e formata o e-mail ao editor
 * (`formatPostPublishAlert`). CLI: `scripts/linkedin-weekly-postpublish-check.ts`.
 * Roteiro da task: `.claude/skills/diaria-linkedin-semanal/postpublish-check-task.md`.
 */

import { LINKEDIN_WEEKLY_WORDMARK_URL, WORDMARK } from "./weekly-linkedin-render.ts";

/** Roteiro canônico da task (path POSIX relativo à raiz do repo). */
export const POSTPUBLISH_TASK_PLAYBOOK = ".claude/skills/diaria-linkedin-semanal/postpublish-check-task.md";

/** Minutos depois do horário de publicação em que a task dispara: dá tempo de o post de feed aparecer na atividade do perfil. */
export const POSTPUBLISH_DELAY_MINUTES = 20;

/** Brasil sem horário de verão desde 2019: BRT é UTC-3 o ano todo. */
export const BRT_OFFSET = "-03:00";

/** Resultado da conferência da âncora do artigo, gravado ao lado da conferência do post de feed. */
export const ARTICLE_MENTION_REL = "_internal/ln-article-mention.json";

export interface PostPublishTaskSpec {
  taskId: string;
  title: string;
  description: string;
  /** ISO 8601 com offset de BRT, pro `fireAt` do `create_scheduled_task`. */
  fireAt: string;
  prompt: string;
  /** Campos repetidos pra quem lê o JSON (não vão para o MCP). */
  cycle: string;
  publishMonday: string;
  publishTime: string;
  playbook: string;
}

const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const AAMMDD = /^\d{6}$/;

/** Pure: `taskId` da task de um ciclo. Um por ciclo, então recriar no mesmo ciclo colide (de propósito). */
export function postPublishTaskId(cycle: string): string {
  return `diaria-ln-semanal-conferencia-${cycle}`;
}

/**
 * Pure: `AAMMDD` + `HH:MM` (BRT) + atraso → ISO 8601 com offset `-03:00`.
 * Aritmética em UTC pra não depender do fuso da máquina; virada de dia/mês resolvida pelo `Date`.
 */
export function brtFireAt(publishMonday: string, time: string, delayMinutes = POSTPUBLISH_DELAY_MINUTES): string {
  if (!AAMMDD.test(publishMonday)) throw new Error(`data inválida: '${publishMonday}' (esperado AAMMDD).`);
  if (!HHMM.test(time)) throw new Error(`horário inválido: '${time}' (esperado HH:MM).`);
  const year = 2000 + Number(publishMonday.slice(0, 2));
  const month = Number(publishMonday.slice(2, 4));
  const day = Number(publishMonday.slice(4, 6));
  const civil = new Date(Date.UTC(year, month - 1, day));
  if (civil.getUTCFullYear() !== year || civil.getUTCMonth() !== month - 1 || civil.getUTCDate() !== day) {
    throw new Error(`data inválida (não existe): '${publishMonday}'.`);
  }
  const [hh, mm] = time.split(":").map(Number);
  // BRT = UTC-3: o instante UTC é o horário local + 3h.
  const utc = new Date(Date.UTC(year, month - 1, day, hh + 3, mm + delayMinutes));
  const local = new Date(utc.getTime() - 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${local.getUTCFullYear()}-${p(local.getUTCMonth() + 1)}-${p(local.getUTCDate())}` +
    `T${p(local.getUTCHours())}:${p(local.getUTCMinutes())}:00${BRT_OFFSET}`
  );
}

/** Pure: `AAMMDD` é segunda-feira? (dia civil, sem depender do fuso da máquina) */
export function isMondayAAMMDD(aammdd: string): boolean {
  if (!AAMMDD.test(aammdd)) return false;
  const d = new Date(Date.UTC(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6))));
  return d.getUTCDay() === 1;
}

/** Marcador gravado quando a task é criada (#14421): o alarme server-side confere contra os resultados. */
export const POSTPUBLISH_EXPECTED_REL = "_internal/ln-postpublish-expected.json";

/**
 * #14621: marcador de início gravado pela própria task (Passo 0 do roteiro,
 * `--mark-started`), antes de qualquer ferramenta do Chrome. Com ele, o alarme
 * separa "a task começou e parou no meio" (prompt de permissão, Chrome, erro)
 * de "a task nem começou" (app fechado, Neo desligado, task não criada).
 */
export const POSTPUBLISH_STARTED_REL = "_internal/ln-postpublish-started.json";

/**
 * Pure: definição completa da task de conferência de um ciclo. O prompt
 * aponta para o roteiro versionado (padrão do `DESKTOP_SCHEDULED_TASKS`,
 * #10811): os passos ficam no repo, o prompt leva só o que a execução sem
 * memória precisa (ciclo, datas, checkout, regras duras).
 *
 * Fica fora de `DESKTOP_SCHEDULED_TASKS` de propósito: aquele registro é de
 * tasks RECORRENTES (cron) que existem sempre e podem ser recriadas a partir
 * dele; esta é única por ciclo (`fireAt`, desliga sozinha depois de rodar), e
 * a definição de cada ciclo sai daqui, com o ciclo e o horário daquela semana.
 *
 * Lança se `publishMonday` não for segunda-feira ou se o disparo não estiver
 * no futuro em relação a `now` (o MCP recusaria e a task nunca rodaria).
 */
export function buildPostPublishTaskSpec(opts: {
  cycle: string;
  publishMonday: string;
  publishTime: string;
  /** #17224: checkout da máquina onde a task vai rodar (a CLI passa o próprio; injetado para o teste não depender da máquina). */
  checkoutDir: string;
  delayMinutes?: number;
  /** Instante de referência para a checagem de futuro; omitido = sem checagem. */
  now?: Date;
}): PostPublishTaskSpec {
  const { cycle, publishMonday, publishTime, checkoutDir } = opts;
  const fireAt = brtFireAt(publishMonday, publishTime, opts.delayMinutes);
  if (!isMondayAAMMDD(publishMonday)) {
    throw new Error(`--date ${publishMonday} não é segunda-feira: o artigo semanal publica na segunda.`);
  }
  if (opts.now && new Date(fireAt).getTime() <= opts.now.getTime()) {
    throw new Error(`o disparo ${fireAt} já passou: a task nunca rodaria. Confira --date/--time.`);
  }
  const dd = `${publishMonday.slice(4, 6)}/${publishMonday.slice(2, 4)}`;
  const windows = /^[A-Za-z]:[\\/]/.test(checkoutDir);
  const playbookPath = windows ? POSTPUBLISH_TASK_PLAYBOOK.replace(/\//g, "\\") : POSTPUBLISH_TASK_PLAYBOOK;
  const prompt = [
    `Task única da diar.ia.br (#14421): conferência pós-publicação do artigo semanal do LinkedIn do ciclo ${cycle}, publicado na segunda ${dd} às ${publishTime} BRT.`,
    "",
    `Trabalhe no checkout ${checkoutDir} (todos os comandos a partir dele). Leia o arquivo ${playbookPath} inteiro e siga-o à risca, com CICLO=${cycle}, SEGUNDA=${publishMonday} e HORARIO=${publishTime}. Ele é a fonte canônica dos passos: marcar o início da run (linkedin-weekly-postpublish-check.ts --mark-started), conferir a menção @diar.ia.br do post de feed publicado (weekly-feed-post-mention-audit.ts), conferir o link da âncora "diar.ia.br" da abertura do artigo (linkedin-weekly-postpublish-check.ts), registrar o horário com social-schedule-rotation.ts --record --kind linkedin_article e, se algo reprovar, mandar e-mail ao editor com a correção exata (linkedin-weekly-postpublish-check.ts --alert).`,
    "",
    "Regras: use o Claude in Chrome numa aba nova, nunca numa aba do editor; use só as ferramentas do Chrome do roteiro (abas, navigate, find, read_page, get_page_text e javascript_tool, fora da allowlist do projeto desde o #16363: liberada só por regra local da máquina) e nunca a ferramenta computer nem clique algum (#14621: o prompt de permissão dela trava a task sem ninguém para aprovar; passo que exigir clique vira problema no e-mail); nunca publique, agende, apague nem edite conteúdo no LinkedIn; nunca digite senha; nunca pergunte nada (ninguém está olhando): na dúvida, mande o e-mail ao editor. Termine com um resumo de uma linha: ciclo, menção do post, âncora do artigo, registro do horário e se houve e-mail.",
  ].join("\n");
  return {
    taskId: postPublishTaskId(cycle),
    title: `diar.ia.br: conferência do LinkedIn semanal ${cycle}`,
    description: `Confere menção e link do artigo semanal ${cycle} publicado e registra o horário (#14421)`,
    fireAt,
    prompt,
    cycle,
    publishMonday,
    publishTime,
    playbook: POSTPUBLISH_TASK_PLAYBOOK,
  };
}

// ─── âncora "diar.ia.br" do artigo publicado ────────────────────────────────

/**
 * JavaScript para o `javascript_tool` na página do artigo PUBLICADO. Devolve
 * só origem+caminho de cada âncora (a query é bloqueada pelo filtro do
 * `javascript_tool` e a menção não leva UTM). Procura o corpo do artigo SÓ
 * pelos contêineres conhecidos e devolve em `root` qual casou. Sem nenhum, não
 * cai na página inteira (um link "diar.ia.br" de cabeçalho ou byline apontando
 * para a página daria `ok` falso): devolve `root: null`, e o julgamento sai
 * `inconclusivo`.
 */
export const ARTICLE_MENTION_DOM_SNIPPET = `(() => {
  const sels = [".reader-article-content", "[data-test-id='article-content']", ".article-main__content"];
  const sel = sels.find((s) => document.querySelector(s));
  if (!sel) return JSON.stringify({ url: location.origin + location.pathname, root: null, anchors: [] });
  const root = document.querySelector(sel);
  const base = (h) => { try { const u = new URL(h, location.href); return u.origin + u.pathname; } catch { return null; } };
  return JSON.stringify({
    url: location.origin + location.pathname,
    root: sel,
    anchors: [...root.querySelectorAll("a")].map((a) => ({ text: (a.textContent || "").trim(), base: base(a.getAttribute("href") || "") })),
  });
})()`;

export interface ArticleAnchor {
  text: string;
  base?: string | null;
}

export interface ArticleMentionDom {
  url?: string;
  /** Seletor do corpo que casou; `null` = nenhum (corpo não identificado). */
  root: string | null;
  anchors: ArticleAnchor[];
}

export type ArticleMentionStatus = "ok" | "not-applicable" | "rewritten" | "missing" | "inconclusivo";

export interface ArticleMentionAudit {
  status: ArticleMentionStatus;
  /** Quantas âncoras para a página o `ln-{cycle}.html` tinha. */
  expected: number;
  /** Quantas âncoras "diar.ia.br" do artigo apontam para a página. */
  found: number;
  /** Mensagem para o editor (vazia no ok/not-applicable). */
  message: string;
}

/** Pure: href normalizado (sem protocolo, sem `www.`, sem barra final, minúsculo). */
export function normalizeHrefBase(h: string | null | undefined): string {
  if (!h) return "";
  return h
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

const PAGE_NORM = normalizeHrefBase(LINKEDIN_WEEKLY_WORDMARK_URL);

/** Pure: quantas âncoras do `ln-{cycle}.html` apontam para a página da diar.ia.br no LinkedIn. */
export function countExpectedMentionAnchors(html: string): number {
  let n = 0;
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]*)"/gi)) {
    if (normalizeHrefBase(m[1].replace(/&amp;/g, "&")) === PAGE_NORM) n++;
  }
  return n;
}

/**
 * Pure: julga a âncora "diar.ia.br" do artigo publicado contra o que o render
 * mandou colar. `not-applicable` quando o render não tinha a âncora (abertura
 * sem a marca). `rewritten`: há âncora "diar.ia.br" mas nenhuma aponta para a
 * página (o LinkedIn trocou por `http://diar.ia.br`, #10385). `missing`: nem a
 * âncora existe no corpo lido. `inconclusivo`: o snippet não identificou o
 * corpo do artigo (`root` nulo), então nada foi conferido; a task trata como
 * problema e manda o e-mail ao editor.
 */
export function auditArticleMentionAnchor(dom: ArticleMentionDom, html: string): ArticleMentionAudit {
  const expected = countExpectedMentionAnchors(html);
  const wordmark = dom.anchors.filter((a) => a.text.trim().toLowerCase() === WORDMARK);
  const found = wordmark.filter((a) => normalizeHrefBase(a.base) === PAGE_NORM).length;
  if (expected === 0) return { status: "not-applicable", expected, found, message: "" };
  if (!dom.root) {
    return {
      status: "inconclusivo",
      expected,
      found: 0,
      message:
        `Não deu para conferir a âncora "${WORDMARK}" da abertura: o corpo do artigo publicado não foi identificado na página ` +
        `(nenhum seletor conhecido casou; o LinkedIn pode ter mudado o layout). Conferir à mão que o link de "${WORDMARK}" na abertura ` +
        `aponta para ${LINKEDIN_WEEKLY_WORDMARK_URL}; se não apontar, corrigir como no #10385.`,
    };
  }
  if (found >= expected) return { status: "ok", expected, found, message: "" };
  const fix =
    `Correção: no artigo publicado, abrir Editar, selecionar o texto "${WORDMARK}" da abertura arrastando o mouse (sem clicar no link), ` +
    `abrir o diálogo de link, colar ${LINKEDIN_WEEKLY_WORDMARK_URL} e salvar (#10385).`;
  if (wordmark.length === 0) {
    return {
      status: "missing",
      expected,
      found,
      message: `O artigo publicado não tem nenhuma âncora "${WORDMARK}" no corpo (o render tinha ${expected}). ${fix}`,
    };
  }
  const bases = [...new Set(wordmark.map((a) => a.base ?? "(sem href)"))].join(", ");
  return {
    status: "rewritten",
    expected,
    found,
    message: `A âncora "${WORDMARK}" da abertura aponta para ${bases}, não para a página da diar.ia.br no LinkedIn. ${fix}`,
  };
}

/** Lê o JSON do snippet (aceita a string JSON dentro de JSON que o `javascript_tool` devolve). */
export function parseArticleDomJson(raw: string): ArticleMentionDom {
  let v: unknown = JSON.parse(raw);
  if (typeof v === "string") v = JSON.parse(v);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("--article-dom-json precisa ser um objeto.");
  const o = v as Record<string, unknown>;
  if (typeof o.error === "string") throw new Error(`o snippet falhou: ${o.error}`);
  if (!Array.isArray(o.anchors)) throw new Error("--article-dom-json sem o campo `anchors` (array).");
  return {
    url: typeof o.url === "string" ? o.url : undefined,
    // Ausente ou não-string = corpo não identificado (fail-closed: vira `inconclusivo`).
    root: typeof o.root === "string" && o.root ? o.root : null,
    anchors: (o.anchors as unknown[]).map((a) => {
      const r = (a ?? {}) as Record<string, unknown>;
      return { text: typeof r.text === "string" ? r.text : "", base: typeof r.base === "string" ? r.base : null };
    }),
  };
}

/** Pure: exit code do `--article-dom-json`. Só `ok`/`not-applicable` aprovam; `inconclusivo` é problema (2). */
export function articleAuditExitCode(status: ArticleMentionStatus): 0 | 2 {
  return status === "ok" || status === "not-applicable" ? 0 : 2;
}

// ─── e-mail ao editor ───────────────────────────────────────────────────────

/** Pure: e-mail ao editor quando a conferência pós-publicação reprova algo. */
export function formatPostPublishAlert(opts: { cycle: string; publishMonday: string; problems: string[] }): {
  subject: string;
  body: string;
} {
  const problems = opts.problems.map((p) => p.trim()).filter(Boolean);
  return {
    subject: `[diar.ia.br] LinkedIn semanal ${opts.cycle}: conferência pós-publicação reprovou`,
    body: [
      `Ciclo ${opts.cycle} (artigo de ${opts.publishMonday}). A task de conferência pós-publicação (#14421) encontrou:`,
      "",
      ...(problems.length ? problems.map((p, i) => `${i + 1}. ${p}`) : ["(sem detalhe: a task não descreveu o problema)"]),
      "",
      "O registro do horário (social-schedule-rotation.ts --record) só é gravado com a menção do post de feed aprovada; se ela reprovou, o registro ficou pendente e a task diz isso no resumo dela.",
    ].join("\n"),
  };
}
