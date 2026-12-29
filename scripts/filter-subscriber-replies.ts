/**
 * filter-subscriber-replies.ts (#1797)
 *
 * Filtra, de um conjunto de threads capturadas do Gmail (vjpixel@gmail.com via
 * Gmail MCP no playbook §0-replies do Stage 0), quais são **respostas de
 * assinante** à newsletter — pra o orchestrator rascunhar uma resposta pessoal
 * (Gmail `create_draft`, NUNCA enviar).
 *
 * Heurística determinística (testável; a parte MCP fica no playbook, análogo ao
 * §0b-bis de newsletter capture):
 *  - assunto começa com "Re:" (é uma resposta);
 *  - remetente é uma pessoa real — exclui automáticos (no-reply, mailer-daemon,
 *    beehiiv, notifications) e os próprios endereços do editor (não rascunhar
 *    resposta a si mesmo).
 *
 * #4095: cada reply filtrada também é marcada com `trivial: boolean` —
 * `true` quando o corpo, depois de limpo de citação/assinatura
 * (`stripQuotedAndSignature`), não tem substância (saudação/agradecimento
 * isolado, corpo vazio, ou só emoji/pontuação — `isTrivialReply`). A marcação
 * NÃO remove a reply do array: o consumidor (orchestrator §0-replies) decide
 * não criar rascunho pra threads `trivial: true`, mas o caminho de crédito do
 * concurso "ache o erro" (que roda sobre o mesmo array `replies`) continua
 * vendo TODAS — pular o rascunho não pode pular a checagem do erro
 * intencional (decisão explícita da issue).
 *
 * #4324: reply a e-mail de AUTOMAÇÃO da Beehiiv (ex: o boas-vindas, que pede
 * explicitamente "responda com um oi" como truque de entregabilidade) é
 * excluída TOTALMENTE de `replies[]` — diferente de `trivial` acima, aqui não
 * há rascunho pulado nem crédito de concurso a checar: quem responde ao
 * boas-vindas ainda não recebeu edição nenhuma, então atribuí-lo a uma edição
 * seria sempre falso. Detecção por ASSUNTO normalizado (`normalizeSubject`)
 * contra uma lista pequena de assuntos de automação conhecidos
 * (`AUTOMATED_SUBJECTS` — adicionar um novo é uma linha). O total excluído é
 * reportado em `automatedSubjectCount` — nunca some em silêncio (mesmo
 * princípio do #4095).
 *
 * #4509: essa blacklist só bate enquanto a publicação/automação Beehiiv não
 * for renomeada (#4424 rebrand "Diar.ia" → "diar.ia.br") — no dia em que
 * isso acontecer, a comparação exata para de bater SEM erro nem log. Fix:
 * `possibleStaleAutomatedSubjects` (`FilterResult`) sinaliza (nunca exclui)
 * candidatos cujo assunto "parece" o boas-vindas (`WELCOME_SUBJECT_HINT_RE`
 * — contém a palavra "bem-vindo", que sobrevive à troca de marca) mas não
 * bateu a blacklist exata — `main()` emite um warning quando isso acontece.
 *
 * #8997: dois refinamentos adicionais, achados ao vivo na edição 260929:
 *  - `to` (opcional no input): quando presente, a thread só é considerada
 *    resposta de assinante se o `to` capturado bater um dos domínios
 *    DEDICADOS de envio (`DEDICATED_SUBSCRIBER_REPLY_ADDRESSES`, em
 *    `scripts/lib/newsletter-reply-addresses.ts`) — nunca a caixa PESSOAL
 *    do editor (`EDITOR_ADDRESSES` abaixo), que casa qualquer
 *    correspondência endereçada a ele.
 *    `to` ausente (compat com callers/fixtures antigos) pula esta checagem —
 *    comportamento pré-#8997 preservado.
 *    #9313: `to` em `CAMPAIGN_REPLY_TO_ADDRESSES` (reply-to das campanhas
 *    Brevo desde #9186, mas também caixa pessoal) só
 *    passa quando o assunto normalizado casa o assunto de uma campanha
 *    enviada (`campaignSubjects` — no CLI, coletados de
 *    `_internal/brevo-diaria-published.json` + snippets de onboarding +
 *    `--campaign-subjects <json>` opcional).
 *  - `alreadyRepliedByEditor` (opcional no input, passthrough): `true` quando
 *    há mensagem SENT/do editor posterior à do leitor (a captura do §0-replies
 *    calcula isso sobre a thread, fora do escopo puro deste
 *    módulo). Marcado em cada reply que sobra em `replies[]`, análogo a
 *    `trivial` — não remove do array (o crédito de erro intencional ainda
 *    roda), só sinaliza pro consumidor pular a criação de rascunho
 *    duplicado.
 *  - `hasPendingDraft` (#15130, opcional no input, passthrough): `true`
 *    quando a thread já tem rascunho não enviado (o playbook calcula com
 *    `list_drafts`, já que `get_thread` omite rascunhos). Mesmo tratamento
 *    de `alreadyRepliedByEditor`; partição em `partitionRepliesForDrafting`.
 *
 * Uso:
 *   npx tsx scripts/filter-subscriber-replies.ts --in captured-replies.json [--campaign-subjects extra.json] [--exclude-captured a.json[,b.json]]
 *
 * `--annotate` (#16110): grava de volta no `--in` o veredito de CADA thread da
 * busca (`filter_status`, `exclusion_code`, `exclusion_reason`), sem tocar no
 * corpo — é o que deixa `captured-replies.json` auditável no gate (todas as
 * threads, com o motivo de cada exclusão). `--lint-only` só roda o lint da
 * captura (`scripts/lib/captured-replies-lint.ts`: corpo vazio/truncado, view
 * fora de FULL) e sai 1 se houver achado; fora dele o lint avisa no stderr e
 * vai em `captureLint` na saída. Passar `--annotate` antes de outra `--flag`
 * (o parser trata o token seguinte como valor).
 *
 * `--exclude-captured` (#9792): exclui threads já presentes (mesma `thread_id`
 * + `date`) nos arquivos listados (separados por vírgula). O playbook passa SÓ o
 * ledger de tratadas (`captured-replies-late.json`), gravado pelo Passo 1b e
 * pelo Stage 6 depois do rascunho (#16461) — nunca a captura: thread capturada e
 * sem rascunho tem que voltar.
 * `--earlier-capture <captured-replies.json>` (#16461): marca
 * `seenWithoutRecord` (e avisa no stderr) a resposta que já estava na captura
 * anterior e não foi excluída — o rascunho pode ter sido criado sem o registro.
 * A já respondida só é marcada se a captura anterior a trazia com
 * `alreadyRepliedByEditor: false` (conversas respondidas nunca vão ao ledger;
 * sem isso o aviso nomearia todas as dos 14 dias).
 * `--record-processed <ledger.json>` (#9807, substitui o `--accumulate-into` do
 * #9792): modo SEPARADO, rodado DEPOIS do passo 4 de §0-replies (draft +
 * sorteio) — une as threads de `--in` ao ledger indicado (sem duplicar), pra
 * que uma re-execução do Stage 6 as exclua. Não filtra nem imprime o
 * resultado do filtro. `--thread-ids a,b` restringe às threads efetivamente
 * tratadas. Gravar o ledger na hora do FILTRO (o `--accumulate-into` antigo)
 * perdia a reply em silêncio quando a sessão caía entre o filtro e o draft:
 * na retomada, a thread já constava como processada. `--accumulate-into`
 * agora aborta com exit 2 apontando pro modo novo.
 *
 *   npx tsx scripts/filter-subscriber-replies.ts --in pass.json --record-processed ledger.json [--thread-ids a,b]
 *
 * Input: JSON array de { thread_id, from, subject, date?, body? }.
 * Output JSON: { total, replies: CapturedReply[], automatedSubjectCount,
 *   possibleStaleAutomatedSubjects, droppedByToCount, droppedByToSenders,
 *   droppedByToRelevantCount, droppedByToRelevantSenders (#9167), clariceReplies } (cada reply com `trivial`).
 *
 * #15197: o `body` de cada item de `replies[]` sai REDUZIDO ao texto novo do
 * leitor (`compactReplyBody`: sem citação/assinatura, teto
 * `REPLY_BODY_OUTPUT_MAX_CHARS`, `body_chars_captured` com o tamanho
 * original). A saída vai pro contexto do top-level; a captura de entrada não
 * é alterada. Corpo capturado acima de `CAPTURED_BODY_WARN_CHARS` gera aviso
 * no stderr.
 *
 * #12947: resposta à Clarice News (assunto "Notícias do mês sobre IA", reply-to
 * `CAMPAIGN_REPLY_TO_ADDRESSES`) sai em `clariceReplies` (classificada pelas regras de
 * `lib/clarice-replies-classify.ts`), fora de `replies[]` e de `droppedByTo*`;
 * o stderr aponta `clarice-replies-triage.ts` e nomeia os pedidos de saída.
 *
 * #14764: o "quero" cuja confirmação já foi rascunhada sai de
 * `clariceDraftReplies` (`alreadyDrafted: true`), lendo o ledger
 * `data/clarice-replies/drafted.json` (`--clarice-drafted-ledger` troca o
 * caminho). O ledger é gravado DEPOIS do rascunho, num modo separado:
 *
 *   npx tsx scripts/filter-subscriber-replies.ts --in pass.json --record-clarice-drafted data/clarice-replies/drafted.json --thread-ids a,b
 *
 * #15038: o aviso "priority_optin não confirmado" do "quero" também se
 * apaga quando o opt-in já está gravado no store (`clarice-quero-optin.ts`),
 * consultado só para leitura (`--clarice-db` troca o caminho; store ausente =
 * só a triagem conta, como antes).
 *
 * Exit: 0 (sempre — é filtro, não gate; o draft+gate é no playbook).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { canonicalizeGmail, parseFromAddress } from "./lib/canonicalize-gmail.ts";
import { formatCapturedLintReport, lintCapturedReplies } from "./lib/captured-replies-lint.ts";
import {
  CAMPAIGN_REPLY_TO_ADDRESSES,
  DEDICATED_SUBSCRIBER_REPLY_ADDRESSES,
  matchesKnownReplyAddress,
} from "./lib/newsletter-reply-addresses.ts";
import {
  collectBrevoDiariaSubjects,
  collectKitBroadcastSubjects,
  collectKitCursosBroadcastSubjects,
  collectGmailBatchSubjects,
  collectOnboardingSubjects,
} from "./lib/campaign-reply-subjects.ts";
import {
  CLARICE_NEWS_SUBJECT,
  classifyReply,
  type ReplyKind,
  type TriagePlan,
} from "./lib/clarice-replies-classify.ts";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH as CLARICE_DB_DEFAULT, openClariceDbReadOnly } from "./lib/clarice-db.ts";
import { resolveOptinEmail } from "./clarice-optin.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import {
  DEFAULT_DB_PATH as DIARIA_SUBSCRIBERS_DB_DEFAULT,
  findSubscriberIdsByEmail,
  openDiariaSubscribersDbSafe,
} from "./lib/diaria-subscribers-db.ts";
refuseDryRunEntrypoint(import.meta.url, "filter-subscriber-replies.ts"); // #17821

export interface CapturedReply {
  message_id?: string;
  thread_id?: string;
  from?: string;
  subject?: string;
  date?: string;
  body?: string;
  /** #8997: header `To:` bruto da thread capturada (opcional — ausente em
   * callers/fixtures pré-#8997, que pulam a checagem de domínio dedicado).
   * Ver `looksLikeSubscriberReply`. */
  to?: string;
  /** #8997: `true` quando o thread já tem uma resposta SENT do editor —
   * calculado pelo caller (fora do escopo puro deste módulo) a partir de
   * `get_thread`. Passthrough: preservado em `replies[]` pra o consumidor
   * decidir pular a criação de rascunho duplicado (ver docstring do módulo). */
  alreadyRepliedByEditor?: boolean;
  /** #15130: `true` quando a thread já tem um RASCUNHO não enviado na caixa
   * do editor — calculado pelo caller com `list_drafts` (o `get_thread` omite
   * rascunhos, então o `alreadyRepliedByEditor` não os vê). Passthrough, como
   * `alreadyRepliedByEditor`: thread já atendida, sem rascunho novo (ver
   * `partitionRepliesForDrafting`). */
  hasPendingDraft?: boolean;
  /** #4095: `true` quando o corpo (limpo de citação/assinatura) não tem
   * substância — ver docstring do módulo. Ausente no input; preenchido por
   * `filterSubscriberReplies`. */
  trivial?: boolean;
  /** #16426: header `From` ambíguo — sem rascunho nem ação automática, o editor confere. */
  senderUntrusted?: boolean;
  /** #16461: já estava na captura do Passo 1b e não consta como tratada. */
  seenWithoutRecord?: boolean;
  /** #15197: tamanho do `body` CAPTURADO quando a saída de
   * `filterSubscriberReplies` o encurtou (citação/assinatura cortadas ou
   * teto `REPLY_BODY_OUTPUT_MAX_CHARS`). Ausente quando o corpo saiu inteiro. */
  body_chars_captured?: number;
  /** #16110: view do `get_thread` usada na captura (o playbook exige `FULL_CONTENT`); o lint acusa o resto. */
  view?: string;
  /** #16110: trecho do Gmail; o corpo capturado nunca pode ser menor que ele. */
  snippet?: string;
  /** #16110: o subagente de captura marca quando só conseguiu um corpo cortado. */
  body_truncated?: boolean;
  /** #16363: há texto abaixo/intercalado na citação, ou nada antes dela: nunca `trivial`, o gate nomeia. */
  text_after_quote?: boolean;
  /** #16110: gravado por `--annotate`: `reply` (passou no filtro) ou `excluded`. */
  filter_status?: "reply" | "excluded";
  /** #16110: gravado por `--annotate`: código estável do motivo da exclusão. */
  exclusion_code?: ExclusionCode;
  /** #16110: gravado por `--annotate`: motivo legível da exclusão (ausente em `reply`). */
  exclusion_reason?: string;
  [k: string]: unknown;
}

/** #16110: por que o filtro tirou uma thread da lista de respostas de assinante. */
export type ExclusionCode =
  | "already_processed"
  | "subject_not_reply"
  | "sender_missing"
  | "sender_automated"
  | "sender_editor"
  | "clarice_news"
  | "to_outside_dedicated"
  | "automated_subject";

export const EXCLUSION_REASONS: Record<ExclusionCode, string> = {
  already_processed: "já processada numa captura anterior (mesma thread e data)",
  subject_not_reply: "assunto sem prefixo Re:/Res:",
  sender_missing: "remetente sem endereço de e-mail",
  sender_automated: "remetente automático (no-reply, mailer-daemon, plataforma de envio)",
  sender_editor: "remetente é um endereço do próprio editor",
  clarice_news: "resposta à Clarice News (vai para a triagem da Clarice, não para rascunho da diária)",
  to_outside_dedicated: "`to` fora dos domínios dedicados de envio (ex: caixa pessoal do editor)",
  automated_subject: "assunto de e-mail automático da plataforma (ex: boas-vindas)",
};

/** #16110: veredito do filtro sobre UMA thread da busca, na ordem da entrada. */
export interface ThreadDisposition {
  index: number;
  thread_id: string | null;
  from: string;
  subject: string;
  status: "reply" | "excluded";
  code?: ExclusionCode;
  reason?: string;
}

/**
 * Remetentes automáticos / não-humanos que não merecem rascunho de resposta.
 * Testado contra o EMAIL (não o header com display-name) — review #1827: senão
 * um assinante chamado "João Bounceiro" ou hospedado em beehiiv/substack seria
 * excluído pelo nome de exibição.
 */
const AUTOMATED_FROM_RE =
  /(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?@|bounce|beehiiv|mailchimp|substack\.com|sendgrid|unsubscribe@)/i;

/**
 * Endereços do próprio editor — não rascunhar resposta a si mesmo.
 * #1969: comparados via `canonicalizeGmail`, então as variantes Gmail com ponto
 * / `+tag` (`diaria.editor@`, `vj.pixel@`, `diariaeditor+x@`) casam sozinhas —
 * sem precisar listar cada forma na regex (que antes só tinha `diariaeditor@`).
 */
const EDITOR_ADDRESSES = ["vjpixel@gmail.com", "pixel@memelab.com.br", "diariaeditor@gmail.com"];
const EDITOR_CANON = new Set(EDITOR_ADDRESSES.map((a) => canonicalizeGmail(a)));

/** `true` se o e-mail é de remetente automático (mailer-daemon, no-reply, plataforma de envio). */
export function isAutomatedAddress(email: string): boolean {
  return AUTOMATED_FROM_RE.test(email);
}

/** `true` se o e-mail é de um endereço do editor (canonicalizado). */
export function isEditorAddress(email: string): boolean {
  return EDITOR_CANON.has(canonicalizeGmail(email));
}

/**
 * Prefixo de resposta — cobre `Re:`, `RE :`, `Res:` (Outlook PT-BR) e `Re[2]:`
 * (review #1827). NÃO cobre forward (`Enc:`/`Fwd:`) nem replies sem prefixo onde
 * só o header In-Reply-To marca — limitação conhecida (v1 cobre o caso comum).
 */
const REPLY_PREFIX_RE = /^\s*re(s)?\s*(\[\d+\])?\s*:/i;

/** Extrai só o email do header From (`"Nome" <email>` → `email`). */
export function extractEmail(from: string): string {
  return parseFromAddress(from).address.toLowerCase(); // #16426: leitor único
}

/**
 * `true` se a thread parece uma resposta de ASSINANTE à newsletter: assunto com
 * prefixo de resposta + remetente humano (não automático, não o editor). Pura e
 * testável. O match de automático/editor é contra o EMAIL, não o header inteiro.
 *
 * #8997: quando `to` é informado, também exige que bata um dos domínios
 * DEDICADOS de envio (`DEDICATED_SUBSCRIBER_REPLY_ADDRESSES`) — descarta
 * correspondência endereçada à caixa PESSOAL do editor que só casou a
 * query do Gmail por causa do catch-all (ex: notificação de suporte,
 * chamado, e-mail de terceiro respondendo "Re: algo" pro editor). `to`
 * ausente pula esta checagem (compat com callers/fixtures pré-#8997).
 */
export function looksLikeSubscriberReply(
  msg: {
    subject?: string;
    from?: string;
    to?: string;
  },
  opts: { campaignSubjects?: Iterable<string> } = {},
): boolean {
  return (
    passesSenderAndSubjectChecks(msg) &&
    !isClariceNewsReply(msg) && // #12947: é da Clarice News, não da diária
    !isDroppedByTo(msg, normalizeSubjectSet(opts.campaignSubjects))
  );
}

/** #9313: assuntos de campanha normalizados (mesma `normalizeSubject` do assunto da reply). Vazios ignorados. */
function normalizeSubjectSet(subjects: Iterable<string> | undefined): Set<string> {
  const out = new Set<string>();
  for (const s of subjects ?? []) {
    const n = normalizeSubject(s);
    if (n) out.add(n);
  }
  return out;
}

/** Checagens de assunto (`Re:`) + remetente humano — tudo de
 * `looksLikeSubscriberReply` menos o check de `to` (#8997). */
function passesSenderAndSubjectChecks(msg: { subject?: string; from?: string }): boolean {
  return senderSubjectExclusion(msg) === null;
}

/** #16110: o motivo pelo qual `passesSenderAndSubjectChecks` recusa, `null` quando passa. */
function senderSubjectExclusion(msg: { subject?: string; from?: string }): ExclusionCode | null {
  const subject = (msg.subject ?? "").trim();
  if (!REPLY_PREFIX_RE.test(subject)) return "subject_not_reply";
  const email = extractEmail(msg.from ?? "");
  if (!email) return "sender_missing";
  // #16426: remetente ambíguo nunca é descartado pelo endereço — vai pra revisão.
  if (parseFromAddress(msg.from ?? "").untrusted) return null;
  if (AUTOMATED_FROM_RE.test(email)) return "sender_automated";
  if (isEditorAddress(email)) return "sender_editor";
  return null;
}

/**
 * #8997: `to` presente e fora dos domínios dedicados de envio.
 * #9313: exceção — `to` num reply-to de campanha (`CAMPAIGN_REPLY_TO_ADDRESSES`) passa
 * quando o assunto normalizado da thread casa um assunto de campanha enviada.
 */
function isDroppedByTo(msg: { to?: string; subject?: string }, campaignSubjects: ReadonlySet<string>): boolean {
  if (!msg.to) return false;
  if (matchesKnownReplyAddress(msg.to, DEDICATED_SUBSCRIBER_REPLY_ADDRESSES)) return false;
  if (
    campaignSubjects.size > 0 &&
    matchesKnownReplyAddress(msg.to, CAMPAIGN_REPLY_TO_ADDRESSES) &&
    campaignSubjects.has(normalizeSubject(msg.subject))
  ) {
    return false;
  }
  return true;
}

/**
 * #12947: resposta à Clarice News (envio mensal da parceria, reply-to
 * `CAMPAIGN_REPLY_TO_ADDRESSES`), reconhecida pelo trecho fixo do assunto
 * (`CLARICE_NEWS_SUBJECT`). Não é resposta à diária: não entra em `replies[]`
 * (nem rascunho da diária, nem crédito do concurso "ache o erro"), e também
 * não pode cair no balde de descartadas por `to`, onde um pedido de
 * descadastro sumia (achado 261113). Vai para `clariceReplies`, apontando a
 * triagem própria (`scripts/clarice-replies-triage.ts`, #12227).
 *
 * `to` num domínio DEDICADO da diária fica fora (é resposta à diária que
 * por acaso cita o assunto); `to` ausente (callers pré-#8997) entra pelo
 * assunto, que é específico o bastante.
 */
export function isClariceNewsReply(msg: { to?: string; subject?: string }): boolean {
  // Normalizado na chamada, não no topo do módulo: `normalizeSubject` usa
  // `SUBJECT_PREFIX_STRIP_RE`, declarado mais abaixo (TDZ no carregamento).
  if (!normalizeSubject(msg.subject).includes(normalizeSubject(CLARICE_NEWS_SUBJECT))) return false;
  if (msg.to && matchesKnownReplyAddress(msg.to, DEDICATED_SUBSCRIBER_REPLY_ADDRESSES)) return false;
  return true;
}

/** #12947: resumo de uma resposta à Clarice News, já classificada pelas regras de `clarice-replies-classify.ts`. */
export interface ClariceNewsReply {
  message_id?: string;
  displayFrom?: string;
  alreadyRepliedByEditor?: boolean;
  thread_id?: string;
  from: string;
  subject: string;
  date?: string;
  kind: ReplyKind;
  reason: string;
  data_deletion: boolean;
  /**
   * #12984: lote da triagem da Clarice (`clarice-replies-triage.ts --apply`)
   * que já tratou esta resposta. Ausente = ainda não triada. Marcada por
   * `markClariceRepliesTriaged`; o gate agrega as triadas numa linha só em vez
   * de repetir o "PEDIDO DE SAÍDA" por toda a janela de 14 dias.
   */
  triaged_in?: string;
  /**
   * #14764: a confirmação desta resposta já foi rascunhada numa passada
   * anterior (ledger `data/clarice-replies/drafted.json`, mesma
   * `capturedReplyKey`). Fica fora de `clariceDraftReplies`: o rascunho
   * descartado pelo editor não volta a cada edição da janela de 14 dias.
   */
  alreadyDrafted?: boolean;
  /**
   * #15038: o `priority_optin` do remetente já está gravado no store
   * (`clarice-quero-optin.ts` ou `clarice-optin.ts add`), mesmo sem plano de
   * triagem aplicado. Ausente = não consultado ou não gravado: o aviso de
   * opt-in segue (lado seguro).
   */
  priority_optin_recorded?: boolean;
}

/**
 * #15038: o opt-in desta resposta está confirmado — por um plano de triagem
 * aplicado (`triaged_in`) ou pela tabela `priority_optin` do store.
 */
export function hasConfirmedClariceOptin(r: ClariceNewsReply): boolean {
  return Boolean(r.triaged_in) || r.priority_optin_recorded === true;
}

/**
 * #15038: marca `priority_optin_recorded` nos "quero" cujo remetente o
 * `isOptedIn` reconhece. Puro (devolve cópias); só "quero" é consultado.
 */
export function markClariceRepliesOptedIn(
  replies: readonly ClariceNewsReply[],
  isOptedIn: (email: string) => boolean,
): ClariceNewsReply[] {
  return replies.map((r) => {
    if (r.kind !== "quero") return { ...r };
    const email = extractEmail(r.from ?? "").trim().toLowerCase();
    return email && isOptedIn(email) ? { ...r, priority_optin_recorded: true } : { ...r };
  });
}

/**
 * #15038: consulta ao `priority_optin` do store da Clarice, com a mesma
 * resolução Gmail-normalizada que o `add` usa (`resolveOptinEmail`, #2861):
 * o e-mail gravado pode ser a forma canônica do store, não o remetente literal.
 */
export function priorityOptinChecker(db: DatabaseSync): (email: string) => boolean {
  const has = db.prepare("SELECT 1 FROM priority_optin WHERE email = ?");
  return (email) => Boolean(has.get(email)) || Boolean(has.get(resolveOptinEmail(db, email).email));
}

/**
 * #14764: entrada do ledger de rascunhos da Clarice. `key` é a
 * `capturedReplyKey` (thread + data da mensagem do leitor): o leitor que
 * escreve de novo gera chave nova e volta a ser candidato.
 */
export interface ClariceDraftLedgerEntry {
  key: string;
  thread_id: string;
  from?: string;
  recorded_at: string;
}

/** #14764: caminho default do ledger, relativo à raiz do repo. */
export const CLARICE_DRAFT_LEDGER_DEFAULT = "data/clarice-replies/drafted.json";

/**
 * #14764: lê o ledger. Arquivo ausente devolve `[]` (nada rascunhado ainda).
 * JSON inválido lança: o caller decide (o `main()` avisa e segue sem ledger).
 */
export function loadClariceDraftLedger(path: string): ClariceDraftLedgerEntry[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
  if (entries === null) throw new Error("esperado um array JSON de entradas");
  return entries.filter(
    (e: unknown): e is ClariceDraftLedgerEntry =>
      typeof e === "object" && e !== null && typeof (e as ClariceDraftLedgerEntry).key === "string",
  );
}

/**
 * #14764: acrescenta ao ledger as threads `threadIds` da passada `pass`, sem
 * duplicar chave. Thread sem `capturedReplyKey` (sem `thread_id`) não entra.
 * Puro: devolve o ledger novo e os ids pedidos que não estavam na passada.
 */
export function recordClariceDrafted(
  existing: readonly ClariceDraftLedgerEntry[],
  pass: readonly CapturedReply[],
  threadIds: readonly string[],
  now: Date = new Date(),
): { ledger: ClariceDraftLedgerEntry[]; added: number; missing: string[] } {
  const seen = new Set(existing.map((e) => e.key));
  const ledger = [...existing];
  const wanted = new Set(threadIds);
  const found = new Set<string>();
  let added = 0;
  for (const t of pass) {
    if (!t.thread_id || !wanted.has(t.thread_id)) continue;
    found.add(t.thread_id);
    const key = capturedReplyKey(t);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    ledger.push({ key, thread_id: t.thread_id, from: extractEmail(t.from ?? ""), recorded_at: now.toISOString() });
    added++;
  }
  return { ledger, added, missing: threadIds.filter((id) => !found.has(id)) };
}

/**
 * #12984: a resposta já foi tratada por um plano APLICADO da triagem da
 * Clarice (`data/clarice-replies/triage-{lote}.json`)? Devolve o id do lote,
 * ou `null`.
 *
 * - `saida`: só conta se o e-mail está em `applied.saida_store_done` de algum
 *   plano (a supressão no store aconteceu). Vale por e-mail, não por thread:
 *   a captura do §0-replies e o Gmail REST da triagem podem divergir no id.
 * - Outras classes: a mesma `thread_id` aparece num plano já aplicado
 *   (`last_applied_at`), com a ação daquela classe concluída (`quero` precisa
 *   do e-mail em `optin_done`; `suporte`/`ruido` só listam), e a mensagem
 *   capturada não é posterior à aplicação (mensagem nova na thread volta).
 * - `ambiguo` no plano nunca conta: a triagem deixa pendente, sem ação.
 *
 * Pedido de exclusão de DADOS só sai como triado quando a resposta é `saida`
 * suprimida; a exclusão em si é manual e o gate continua lembrando disso.
 */
export function clariceReplyTriagedIn(reply: ClariceNewsReply, plans: readonly TriagePlan[]): string | null {
  const email = reply.from.trim().toLowerCase();
  const replyMs = reply.date ? Date.parse(reply.date) : Number.NaN;
  for (const plan of plans) {
    const applied = plan.applied;
    if (!applied) continue;
    const lower = (xs: readonly string[] | undefined) => (xs ?? []).map((x) => x.toLowerCase());
    if (reply.kind === "saida") {
      if (email && lower(applied.saida_store_done).includes(email)) return plan.batch_id;
      continue;
    }
    if (!applied.last_applied_at || !reply.thread_id) continue;
    const appliedMs = Date.parse(applied.last_applied_at);
    if (!Number.isNaN(replyMs) && !Number.isNaN(appliedMs) && replyMs > appliedMs) continue;
    const item = (plan.items ?? []).find((i) => i.thread_id === reply.thread_id);
    if (!item || item.kind === "ambiguo") continue;
    if (item.kind === "saida" && !lower(applied.saida_store_done).includes(item.email.toLowerCase())) continue;
    if (item.kind === "quero" && !lower(applied.optin_done).includes(item.email.toLowerCase())) continue;
    return plan.batch_id;
  }
  return null;
}

/** #12984: marca `triaged_in` em cada resposta já tratada pela triagem. Puro (devolve cópias). */
export function markClariceRepliesTriaged(
  replies: readonly ClariceNewsReply[],
  plans: readonly TriagePlan[],
): ClariceNewsReply[] {
  return replies.map((r) => {
    const batch = clariceReplyTriagedIn(r, plans);
    return batch ? { ...r, triaged_in: batch } : { ...r };
  });
}

/**
 * #12984: lê os planos da triagem da Clarice (`triage-*.json`). Fail-soft:
 * diretório ausente (clone sem `data/`) devolve `[]`; plano ilegível vira
 * aviso e fica de fora (a resposta segue como não triada, o lado seguro).
 */
export function loadClariceTriagePlans(dir: string, warn: (m: string) => void = console.error): TriagePlan[] {
  if (!existsSync(dir)) return [];
  const out: TriagePlan[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^triage-[0-9a-f]{12}\.json$/.test(n)).sort();
  } catch (err) {
    warn(`⚠️  triagem da Clarice: não deu pra listar ${dir} (${(err as Error).message}) — respostas seguem como não triadas`);
    return [];
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      const plan = JSON.parse(readFileSync(path, "utf8")) as TriagePlan;
      if (!plan || typeof plan.batch_id !== "string" || !plan.applied || !Array.isArray(plan.items)) {
        throw new Error("plano em formato inesperado");
      }
      out.push(plan);
    } catch (err) {
      warn(`⚠️  triagem da Clarice: ${path} ilegível (${(err as Error).message}) — ignorado`);
    }
  }
  return out;
}

function toClariceNewsReply(t: CapturedReply): ClariceNewsReply {
  const from = extractEmail(t.from ?? "");
  // Sem corpo capturado, o classificador diria `ruido` ("resposta vazia") e um
  // pedido de saída sumiria na contagem — fica `ambiguo`, para conferir.
  const base = { thread_id: t.thread_id, message_id: t.message_id, displayFrom: t.from,
    alreadyRepliedByEditor: t.alreadyRepliedByEditor, from, subject: t.subject ?? "", date: t.date };
  if (!(t.body ?? "").trim() || (t.text_after_quote && !stripQuotedAndSignature(t.body))) {
    return { ...base, kind: "ambiguo", reason: "corpo não capturado — conferir no Gmail", data_deletion: false };
  }
  const c = classifyReply({
    message_id: t.thread_id ?? "",
    thread_id: t.thread_id ?? "",
    from,
    subject: t.subject ?? "",
    date: t.date ?? "",
    body: t.body ?? "",
    from_untrusted: parseFromAddress(t.from ?? "").untrusted,
  });
  return {
    ...base,
    kind: c.kind,
    reason: c.reason,
    data_deletion: c.data_deletion,
  };
}

/** #9158: teto da amostra de remetentes descartados pelo check de `to`. */
export const DROPPED_BY_TO_SAMPLE_MAX = 10;

/** Rótulo de cabeçalho do Outlook, com ou sem `*` de negrito (`*De:* x`, `*De*: x`). */
const outlookLabel = (names: string): string => `[ \\t]*\\*?[ \\t]*(?:${names})[ \\t]*\\*?[ \\t]*:`;

/**
 * #8952/#16363: bloco de cabeçalhos do Outlook: `De:` seguido de `Enviado:`/
 * `Enviada em:`/`Sent:`, ou de `Data:` junto com `Para:`/`Assunto:` e com `@`
 * no `De:` ou número no `Data:` (sem isso é texto comum do leitor). Fonte usada também por
 * `capture-subscriber-replies.ts`.
 */
export const OUTLOOK_HEADER_SOURCE =
  `^${outlookLabel("de|from")}(?:` +
  `.*\\n(?:.*\\n){0,4}?${outlookLabel("enviad[ao](?:[ \\t]+em)?|sent")}` +
  `|(?=.*\\n(?:.*\\n){0,4}?${outlookLabel("para|assunto|to|subject")})(?:` +
  `.*@.*\\n(?:.*\\n){0,4}?${outlookLabel("data|date")}` +
  `|.*\\n(?:.*\\n){0,4}?${outlookLabel("data|date")}.*\\d))`;

/**
 * #4095: linha de header que introduz o bloco citado ("Em {data}, {nome}
 * escreveu:" / "No dia {data}, {nome} escreveu:" / Outlook-EN "On {data},
 * {nome} wrote:"). Tudo a PARTIR dessa linha é presumido citação (o corpo
 * original da newsletter, tipicamente sem prefixo `>` quando o cliente cola a
 * citação como texto rico em vez de blockquote) — não só a linha em si.
 */
const QUOTE_HEADER_RE =
  // 2ª forma: atribuição quebrada depois do `<e-mail>`, com "escreveu:" sozinho embaixo.
  /^\s*(?:em|no dia|on)\s+.{0,160}?(?:(?:escreveu|wrote)|<[^<>\n]+@[^<>\n]+>[^\S\n]*\n[^\S\n]*(?:escreveu|wrote))\s*:\s*$/im;

/**
 * #4095: assinatura de app mobile ("Enviado do meu iPhone/Android", "Sent
 * from my iPhone", "Get Outlook for iOS") — tipicamente a ÚLTIMA linha do
 * texto novo do leitor, logo antes do histórico citado começar (às vezes sem
 * header de citação explícito). Tudo a partir dela também é descartado.
 */
const MOBILE_SIGNATURE_RE = /^\s*(?:enviado (?:do|pelo|via) meu \S+|sent from my \S+|get outlook for \S+)\s*$/im;

/** #4095: delimitador de assinatura plain-text convencional ("-- " numa linha própria). */
const PLAIN_SIGNATURE_DELIM_RE = /^--\s*$/m;

/**
 * #8952: bloco de citação do Outlook (desktop/web), que não usa header
 * "Em/No dia/On … escreveu:" nem prefixo `>` — cita a mensagem original
 * inteira sob um bloco de cabeçalhos "De:/Enviado:/Para:/Assunto:" (PT) ou
 * "From:/Sent:/To:/Subject:" (EN). Basta a linha "De:"/"From:" seguida (em
 * até 3 linhas, pra tolerar quebra de linha do cliente) por "Enviado:"/"Sent:"
 * pra reconhecer o boundary — não exige as 4 linhas completas.
 */
const OUTLOOK_HEADER_BLOCK_RE = new RegExp(OUTLOOK_HEADER_SOURCE, "im");

/**
 * #8952: separador visual que o Outlook insere antes do bloco citado quando
 * cola como texto rico (linha só de underscores, 10+ caracteres).
 */
const OUTLOOK_RULE_RE = /^_{10,}\s*$/m;

/**
 * #8952: marcador "-----Original Message-----" (EN) / "-----Mensagem
 * original-----" (PT) que alguns clientes (incl. Outlook mais antigo)
 * inserem antes da citação.
 */
const ORIGINAL_MESSAGE_MARKER_RE = /^-{3,}\s*(?:original message|mensagem original)\s*-{3,}\s*$/im;

/** Corta o texto na assinatura (app mobile ou `--`), se houver. */
export function stripSignature(text: string): string {
  const cut = Math.min(...[MOBILE_SIGNATURE_RE, PLAIN_SIGNATURE_DELIM_RE].map((re) => re.exec(text)?.index ?? Infinity));
  return (cut === Infinity ? text : text.slice(0, cut)).trim();
}

/** #16590: endereço entre `<>` (pode vir com espaço quando o cliente quebra a linha depois do `<`). */
const ATTRIBUTION_EMAIL_RE = /<\s*[^<>\s@]+@[^<>\s@]+\s*>/;
/** #16590: data com ano (`2026`) ou numérica (`23/12/26`). */
const ATTRIBUTION_DATE_RE = /(?<!\d)20\d\d(?!\d)|(?<!\d)\d{1,2}[/.-]\d{1,2}[/.-]\d{2}(?!\d)/;
/** #16590: hora (`10:00`, `10.00`), fora de uma data numérica. */
const ATTRIBUTION_TIME_RE = /(?<![\d/.-])\d{1,2}[:.h]\d{2}(?![\d/.-])/;
/** #16590: quantas linhas uma atribuição quebrada pelo cliente pode ocupar. */
const ATTRIBUTION_MAX_LINES = 3;
/** #16590: tamanho máximo do que vem antes do 1º dígito ("Pada Sel, "), e do 1º dígito até o ano. */
const ATTRIBUTION_PREFIX_MAX_CHARS = 20;
/** #16590: palavras aceitas entre o `>` do endereço e o `:` ("menulis", "a écrit"). */
const ATTRIBUTION_TAIL_MAX_WORDS = 3;
/** #16590: palavras aceitas entre a hora e o endereço (nome do remetente). */
const ATTRIBUTION_NAME_MAX_WORDS = 4;
/** #16590: ponto de abreviação de dia da semana ou mês (`mer.`, `Mi.,`, `déc. 2026`). */
const ATTRIBUTION_ABBR_DOT_RE =
  /(?<!\p{L})(seg|ter|qua|qui|sex|s[aá]b|dom|mon|tue|wed|thu|fri|sat|sun|lun|mar|mi[eé]|jue|vie|mer|jeu|ven|sam|dim|mo|di|mi|do|fr|sa|so|gio|jan|janv|feb|fev|f[eé]vr|m[aä]rz|abr|apr|avr|may|mai|jun|juin|jul|juil|juill|ago|aug|ao[uû]t|sep|sept|set|oct|okt|out|nov|dec|dez|d[eé]c|dic|ene|gen|giu|lug|ott|mei|mrt)\.(?=,|\s+\d)/giu;

const countWords = (s: string): number => s.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;

/**
 * #16590: o bloco tem a FORMA de uma atribuição, não só as peças: data perto
 * do início (prefixo curto, sem `.`, `!`, `?`, salvo o ponto de abreviação de
 * dia e mês), hora e endereço DEPOIS dela, no máximo 4 palavras entre a hora e
 * o endereço e 3 entre o endereço e o `:`. Sem isso, frase do leitor que cita
 * um e-mail e uma data seria apagada.
 */
function hasAttributionForm(rawBlock: string): boolean {
  const block = rawBlock.replace(ATTRIBUTION_ABBR_DOT_RE, "$1");
  const digit = block.search(/\d/);
  if (digit < 0 || digit > ATTRIBUTION_PREFIX_MAX_CHARS || /[.!?。！？]/.test(block.slice(0, digit))) return false;
  const date = ATTRIBUTION_DATE_RE.exec(block);
  if (!date || date.index - digit > ATTRIBUTION_PREFIX_MAX_CHARS) return false;
  const after = block.slice(date.index + date[0].length);
  const time = ATTRIBUTION_TIME_RE.exec(after);
  if (!time) return false;
  const parts = after.slice(time.index + time[0].length).split(ATTRIBUTION_EMAIL_RE);
  if (parts.length < 2 || countWords(parts[0]) > ATTRIBUTION_NAME_MAX_WORDS) return false;
  const tail = parts[parts.length - 1].replace(/[:：][ \t]*$/, "");
  return countWords(tail) <= ATTRIBUTION_TAIL_MAX_WORDS;
}

/**
 * #16590: tira a linha de atribuição de citação em QUALQUER idioma ("Pada …
 * <x@y> menulis:", "Le … <x@y> a écrit :"), pela estrutura, sem lista de
 * verbos. Exige tudo junto: termina em `:`, tem a forma de `hasAttributionForm`
 * e a próxima linha não vazia começa com `>`. Só as linhas da atribuição saem (o
 * `>` é filtrado depois): texto do leitor abaixo da citação fica. Na dúvida,
 * mantém. Atribuição em 2 ou 3 linhas só sai se for um parágrafo próprio.
 *
 * Quando o que sobra sem elas é trivial, só saem as atribuições cujo endereço é
 * um remetente do projeto (`KNOWN_NEWSLETTER_REPLY_ADDRESSES`): apagar a linha
 * de um terceiro faria a resposta do leitor ser descartada como trivial.
 */
function removeStructuralAttribution(text: string): string {
  const lines = text.split("\n");
  const found: { from: number; to: number; fromProject: boolean }[] = [];
  const blank = (i: number): boolean => i < 0 || !lines[i].trim();
  for (let end = 0; end < lines.length; end++) {
    if (!/[:：][ \t]*$/.test(lines[end])) continue;
    const next = lines.slice(end + 1).find((l) => l.trim());
    if (!next || !/^\s*>/.test(next)) continue;
    for (let start = end; start >= 0 && end - start < ATTRIBUTION_MAX_LINES; start--) {
      if (blank(start) || /^\s*>/.test(lines[start])) break;
      const block = lines.slice(start, end + 1).join(" ");
      if (!hasAttributionForm(block)) continue;
      if (start === end || blank(start - 1)) {
        const email = ATTRIBUTION_EMAIL_RE.exec(block)![0];
        found.push({ from: start, to: end, fromProject: matchesKnownReplyAddress(email) });
      }
      break;
    }
  }
  if (found.length === 0) return text;
  const without = (blocks: typeof found): string[] =>
    lines.filter((_, i) => !blocks.some((b) => i >= b.from && i <= b.to));
  const rest = without(found).filter((l) => !/^\s*>/.test(l)).join("\n");
  return without(isTrivialReply(rest) ? found.filter((b) => b.fromProject) : found).join("\n");
}



/**
 * #4095: reduz o corpo bruto de um reply (que vem de `get_thread` com
 * `FULL_CONTENT`, tipicamente = texto novo do leitor + newsletter inteira
 * citada + assinatura/disclaimer) ao texto novo do leitor.
 *
 * Estratégia: corta o texto no primeiro boundary estrutural (header de
 * citação, assinatura mobile, ou delimitador `--`) — o que vier primeiro —
 * pois tudo dali em diante é citação/assinatura, nunca texto novo. Depois
 * remove linhas prefixadas com `>` (1+ níveis de blockquote) que possam
 * aparecer ANTES desse boundary (clientes que blockquote sem header).
 *
 * Pura, nunca lança. `body` ausente/vazio → `""`.
 */
export function stripQuotedAndSignature(body: string | undefined | null): string {
  if (!body) return "";
  let text = body.replace(/\r\n/g, "\n");

  const boundaryIndices = [
    QUOTE_HEADER_RE,
    MOBILE_SIGNATURE_RE,
    PLAIN_SIGNATURE_DELIM_RE,
    OUTLOOK_HEADER_BLOCK_RE,
    OUTLOOK_RULE_RE,
    ORIGINAL_MESSAGE_MARKER_RE,
  ].map((re) => re.exec(text)?.index ?? Infinity);
  const cutAt = Math.min(...boundaryIndices);
  if (cutAt !== Infinity) text = text.slice(0, cutAt);

  text = removeStructuralAttribution(text)
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");

  return text.trim();
}

/**
 * #15197: teto do `body` de cada item de `replies[]` na saída do filtro. A
 * saída vai inteira pro stdout e, de lá, pro contexto do top-level da edição
 * (que depois conduz o gate da Etapa 4): resposta à newsletter trazia a
 * edição inteira citada (60-80 mil caracteres por thread na 261209). O texto
 * novo do leitor, depois de `stripQuotedAndSignature`, cabe folgado; o teto
 * só pega a citação que nenhum boundary reconheceu.
 */
export const REPLY_BODY_OUTPUT_MAX_CHARS = 4000;

/**
 * #15197: corpo de captura acima deste tamanho quase sempre carrega a
 * newsletter citada — `main()` avisa no stderr (a captura do §0-replies
 * deveria ter gravado só o texto novo).
 */
export const CAPTURED_BODY_WARN_CHARS = 20000;

/**
 * #15197: reduz o corpo capturado ao que a saída do filtro precisa mostrar:
 * texto novo do leitor (`stripQuotedAndSignature`), com teto de
 * `REPLY_BODY_OUTPUT_MAX_CHARS` e marcador do quanto foi cortado. Devolve
 * `body_chars_captured` só quando o resultado difere do original. O crédito
 * do concurso (`matchesIntentionalError`) já aplica o mesmo corte, então o
 * corpo reduzido não muda o veredito. Pura, nunca lança.
 */
export function compactReplyBody(
  body: string | undefined | null,
  maxChars: number = REPLY_BODY_OUTPUT_MAX_CHARS,
): { body: string; body_chars_captured?: number } {
  const raw = body ?? "";
  let clean = stripQuotedAndSignature(raw);
  // Sem marcador de citação/assinatura nada foi cortado: o corpo sai inteiro,
  // sem teto (um teto poderia cortar o rodapé onde a triagem da Clarice, que
  // corta na atribuição, o procura). O teto só vale sobre texto já reduzido.
  if (clean === raw.replace(/\r\n/g, "\n").trim()) return { body: raw };
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, maxChars)}\n[… corpo cortado em ${maxChars} de ${clean.length} caracteres (#15197) — ler a thread no Gmail]`;
  }
  return clean === raw ? { body: clean } : { body: clean, body_chars_captured: raw.length };
}

/** #15197: quantas threads capturadas têm `body` acima de `CAPTURED_BODY_WARN_CHARS`. */
export function countOversizedCapturedBodies(threads: readonly CapturedReply[]): number {
  return threads.filter((t) => typeof t.body === "string" && t.body.length > CAPTURED_BODY_WARN_CHARS).length;
}

/** #4095: saudação isolada — pt-BR + variantes comuns em EN, sem substância. */
const GREETING_ONLY_RE = /^(?:oi+|ol[áa]|e a[íi]|opa|bom dia|boa tarde|boa noite|hey|hi|hello)[!.,;\s]*$/iu;

/** #4095: agradecimento isolado. */
const THANKS_ONLY_RE = /^(?:obrigad[oa]s?|(?:muito\s+)?obrigad[oa]o?|brigad[ãa]o|vlw|valeu|show|top|thanks?|thank you|ty)[!.,;\s]*$/iu;

/**
 * #4095: string inteira composta só por emoji (pictográficos, incl.
 * sequências com seletor de variação U+FE0E/U+FE0F, ZWJ U+200D, ou
 * modificador de tom de pele) e/ou pontuação/whitespace — sem NENHUMA letra
 * ou dígito. Casa também string vazia (`""`), mas isso é filtrado antes por
 * `!t` no caller.
 */
const EMOJI_OR_PUNCT_ONLY_RE = new RegExp(
  "^[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\u200d\\ufe0e\\ufe0f\\s!?.,;:()\\-\\u2013\\u2014'\"]*$",
  "u",
);

/** #4095: heurística de tamanho — saudação/agradecimento isolado só conta
 * como trivial em corpo CURTO; evita falso-positivo em pergunta legítima que
 * comece com "Oi" ou "Valeu" seguida de conteúdo real. */
const TRIVIAL_GREETING_MAX_LEN = 40;

/**
 * #4095: `true` quando `cleanBody` (já passado por `stripQuotedAndSignature`)
 * não tem substância — corpo vazio, saudação isolada, agradecimento isolado,
 * ou só emoji/pontuação. `false` pra qualquer outro conteúdo (inclusive
 * pergunta curta de 1 linha). Pura, nunca lança.
 */
export function isTrivialReply(cleanBody: string | undefined | null): boolean {
  const t = (cleanBody ?? "").trim();
  if (!t) return true;
  if (EMOJI_OR_PUNCT_ONLY_RE.test(t)) return true; // só emoji e/ou pontuação, nenhuma letra/dígito
  if (t.length <= TRIVIAL_GREETING_MAX_LEN) {
    if (GREETING_ONLY_RE.test(t)) return true;
    if (THANKS_ONLY_RE.test(t)) return true;
  }
  return false;
}

/**
 * #4324: prefixo de resposta/encaminhamento a remover (repetidamente) do
 * assunto antes de comparar contra a lista de automações. Superset de
 * `REPLY_PREFIX_RE` — inclui `Fwd:`/`Enc:` porque, pra fins de NORMALIZAÇÃO de
 * assunto, um "Fwd: Bem-vindo(a) à Diar.ia!" deve casar igual a um "Re:"
 * (a exclusão aqui é sobre o e-mail de automação em si, não sobre se é
 * resposta ou encaminhamento — `looksLikeSubscriberReply` já decidiu isso
 * antes de `isAutomatedSubject` ser chamado).
 */
const SUBJECT_PREFIX_STRIP_RE = /^\s*(?:re|res|fwd|enc)\s*(?:\[\d+\])?\s*:\s*/i;

/** Remove diacríticos (á→a, ã→a, ç→c, …) preservando o restante do texto. */
function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * #4324: normaliza um assunto pra comparação contra `AUTOMATED_SUBJECTS` —
 * remove prefixos `Re:`/`Res:`/`Fwd:`/`Enc:` repetidos (qualquer quantidade,
 * em qualquer combinação), minúsculas, sem acento, espaços de borda
 * colapsados. Pura, nunca lança; assunto ausente → `""`.
 */
export function normalizeSubject(subject: string | undefined | null): string {
  let s = (subject ?? "").trim();
  let prev: string;
  do {
    prev = s;
    s = s.replace(SUBJECT_PREFIX_STRIP_RE, "").trim();
  } while (s !== prev);
  return stripAccents(s.toLowerCase()).replace(/\s+/g, " ").trim();
}

/**
 * #4324: assuntos de e-mails de AUTOMAÇÃO cuja resposta nunca deve virar
 * rascunho nem entrar na resolução de edição/matcher do concurso "ache o
 * erro" — a exclusão é total (ver docstring do módulo), diferente de
 * `trivial`. Comparados via `normalizeSubject`, então cada entry aqui cobre
 * qualquer variação de prefixo Re:/Res:/Fwd:/Enc:, caixa e acento. Hoje cobre
 * automações da Beehiiv (as duas entradas `Diar.ia` legadas) e do Kit
 * (`Bem-vindo à diar.ia.br: isto é o que vem a seguir`, sequence 2876508,
 * email id 10248813, #7652) — adicionar uma nova é UMA LINHA aqui.
 *
 * Blacklist de propósito (decisão da issue #4324): assuntos de EDIÇÃO variam
 * por teste A/B — uma whitelist descartaria retorno legítimo em silêncio.
 *
 * Adicionar uma nova automação é UMA LINHA aqui.
 */
const AUTOMATED_SUBJECTS = [
  "Bem-vindo(a) à Diar.ia!", // usado até ~2026-07-09, sem o "(a)"
  "Bem-vindo à Diar.ia!", // variantes antigas (Beehiiv, rebrand pré-#4424)
  // Série de boas-vindas do Kit (sequence 2876508), verificada em
  // data/kit-backup/sequence-2876508-boas-vindas.json — #7652 cobria só o
  // e-mail 1, mas os e-mails 2 e 3 também são automação e quem respondeu
  // entrava como reply legítima (falso rascunho). Se o Kit renomear a
  // sequence ou algum e-mail, atualizar esta linha e o snapshot local (o
  // #4509 near-miss sinaliza quando a blacklist para de bater).
  "Bem-vindo à diar.ia.br: isto é o que vem a seguir", // id 10248813
  "Você consegue diferenciar imagem real de imagem gerada?", // id 10248814
  "Por que a diar.ia.br pede apoio (e o que isso muda)", // id 10248815
];
const AUTOMATED_SUBJECTS_NORMALIZED = new Set(AUTOMATED_SUBJECTS.map(normalizeSubject));

/**
 * #4509: sinal ESTRUTURAL de "quase bateu" a blacklist exata acima — o
 * assunto normalizado contém a palavra "bem-vindo" (sobrevive a uma troca
 * de MARCA na publicação/automação Beehiiv, ex: #4424 renomeando "Diar.ia"
 * pra "diar.ia.br" — a saudação de boas-vindas tende a preservar essa
 * palavra mesmo quando o nome da marca no resto do assunto muda), mas o
 * texto INTEIRO não bate nenhuma entry de `AUTOMATED_SUBJECTS`.
 *
 * NUNCA usado pra EXCLUIR nada — a blacklist exata continua sendo a única
 * fonte de verdade pra exclusão de `replies[]` (decisão #4324: inferir por
 * substring arriscaria excluir retorno legítimo, ex: assinante que
 * literalmente escreve "bem-vindo" numa resposta de verdade). Só alimenta
 * `possibleStaleAutomatedSubjects` (`FilterResult`) pra o warning em
 * `main()` — sem isso, o dia em que o rename acontecer (#4424), o filtro do
 * #4324 pararia de bater 100% em silêncio (achado #4509).
 */
const WELCOME_SUBJECT_HINT_RE = /\bbem-?vindo\b/;

/**
 * #4509: `true` quando o assunto (já normalizado por `normalizeSubject`),
 * despojado de qualquer pontuação/hífen, ainda contém o fragmento "diaria" —
 * tanto "Diar.ia" (marca atual) quanto "diar.ia.br" (marca pós-rebrand
 * #4424) colapsam pra esse mesmo fragmento assim que period/hífen somem.
 * Usado SÓ pra reduzir falso-positivo do near-miss (evita marcar o
 * boas-vindas de OUTRA newsletter na mesma caixa pessoal, ex: "Bem-vindo ao
 * AYA Books", como suspeito — esse assunto não contém "diaria" nenhuma) —
 * nunca pra excluir replies (`isAutomatedSubject`/`AUTOMATED_SUBJECTS`
 * continuam a única fonte de exclusão real).
 */
function hasOwnBrandFragment(normalizedSubject: string): boolean {
  return normalizedSubject.replace(/[^a-z0-9]/g, "").includes("diaria");
}

/**
 * `true` se o assunto (normalizado) casa com um e-mail de automação conhecido
 * da Beehiiv (ex: o boas-vindas). Compara o assunto INTEIRO normalizado —
 * `"Re: Bem-vindo ao AYA Books"` (outra newsletter, mesma caixa) nunca casa
 * porque o texto normalizado difere de qualquer entry de `AUTOMATED_SUBJECTS`
 * (a âncora em "diar.ia" vem de cada entry conhecida já conter o nome da
 * publicação, não de um teste de substring separado).
 */
export function isAutomatedSubject(subject: string | undefined | null): boolean {
  return AUTOMATED_SUBJECTS_NORMALIZED.has(normalizeSubject(subject));
}

export interface FilterResult {
  total: number;
  replies: CapturedReply[];
  /**
   * #4324: quantas threads que passariam no filtro de assinante (Re: +
   * remetente humano) foram excluídas por casar um assunto de automação da
   * Beehiiv (ex: reply ao boas-vindas) — excluídas de `replies[]` por
   * completo, antes de qualquer resolução de edição/matcher do concurso.
   * Reportado agregado pelo consumidor (nunca some em silêncio).
   */
  automatedSubjectCount: number;
  /** #4509: candidatos (Re: + remetente humano) cujo assunto "parece" ser o
   * boas-vindas (contém "bem-vindo" E o fragmento de marca "diaria" —
   * `WELCOME_SUBJECT_HINT_RE` + `hasOwnBrandFragment`) mas NÃO bateu a
   * blacklist exata de `AUTOMATED_SUBJECTS` — sinal indireto de que o
   * rename da publicação/automação Beehiiv (#4424) tornou a blacklist
   * obsoleta. Assuntos brutos (não normalizados), pra o warning de `main()`
   * mostrar o texto real que precisa virar uma nova entry. `[]` no caso
   * comum (nenhum near-miss). NUNCA exclui nada de `replies[]` — só
   * sinaliza.
   */
  possibleStaleAutomatedSubjects: string[];
  /**
   * #9158: quantas threads passariam no filtro de assinante (Re: + remetente
   * humano) mas foram descartadas pelo check de `to` do #8997 (endereçadas a
   * algo fora dos domínios dedicados — ex: o reply-to antigo da era Beehiiv,
   * `vjpixel@gmail.com`). Nunca entram em `replies[]` (nem no crédito do
   * concurso "ache o erro"), então precisam ser reportadas — senão uma
   * resposta real de assinante ao endereço antigo some sem rastro.
   */
  droppedByToCount: number;
  /** #9158: amostra (até `DROPPED_BY_TO_SAMPLE_MAX`, remetentes únicos, na
   * ordem de entrada) dos e-mails dos remetentes descartados pelo check de
   * `to` — pra o editor conferir no Gmail se alguma era assinante real. */
  droppedByToSenders: string[];
  /**
   * #9167: dos `droppedByToCount`, quantas threads vieram de remetente
   * RELEVANTE (assinante conhecido ou quem já apareceu em `replies[]` de
   * edição anterior). É só esta contagem que sobe para o resumo do gate; o
   * resto (`droppedByToCount - droppedByToRelevantCount`, tipicamente suporte
   * de fornecedor endereçado à caixa pessoal) segue no stderr/log. Sem
   * `isKnownSubscriber` nem `knownResponders` (ou com o lookup falhando), todo
   * remetente conta como relevante: fail-open, o alerta aparece como antes.
   */
  droppedByToRelevantCount: number;
  /** #9167: amostra (até `DROPPED_BY_TO_SAMPLE_MAX`, únicos) dos remetentes relevantes. */
  droppedByToRelevantSenders: string[];
  /**
   * #9792: quantas threads foram excluídas por já terem sido processadas numa
   * captura ANTERIOR (`opts.previouslyCaptured` — mesma `thread_id` + mesma
   * `date`). Usado pela 2ª passada de §0-replies no Stage 6 (replies que
   * chegam depois do Passo 1b de `/diaria-edicao`): sem essa exclusão, a
   * reply já rascunhada de manhã ganharia um 2º rascunho. 0 sem
   * `previouslyCaptured`.
   */
  alreadyProcessedCount: number;
  /**
   * #12947: respostas à Clarice News (`isClariceNewsReply`), já classificadas
   * (quero/saída/suporte/ruído/ambíguo). Fora de `replies[]` e de
   * `droppedByToCount`: são encaminhadas à triagem da Clarice
   * (`clarice-replies-triage.ts`), e `main()` destaca os pedidos de saída.
   */
  clariceReplies: ClariceNewsReply[];
  /** #14713: candidatos a rascunho, nunca envio; não depende da triagem do opt-in. */
  clariceDraftReplies: ClariceNewsReply[];
  /**
   * #16110: o veredito sobre CADA thread da entrada (na ordem), com o motivo de
   * cada exclusão. Auditoria do gate: `total === dispositions.length`, e as
   * threads com `status: "reply"` são as de `replies[]`.
   */
  dispositions: ThreadDisposition[];
}

/**
 * #9792: chave de identidade de uma reply capturada — `thread_id` + `date` da
 * mensagem do assinante. Thread nova na mesma conversa (o assinante escreveu
 * de novo) muda a `date` e volta a ser processada. Sem `thread_id`, `null`
 * (nunca excluída — sem identidade, preferimos reprocessar a perder).
 */
export function capturedReplyKey(r: { thread_id?: string; date?: string }): string | null {
  if (!r.thread_id) return null;
  // `date` normalizado via Date.parse: a captura do Passo 1b e a do Stage 6
  // podem gravar a mesma mensagem em formatos diferentes (ISO vs. header RFC
  // 2822) — sem normalizar, a exclusão falharia em silêncio e duplicaria o
  // rascunho. Valor não-parseável cai pro texto cru.
  const raw = r.date ?? "";
  const ms = raw ? Date.parse(raw) : NaN;
  return `${r.thread_id}|${Number.isNaN(ms) ? raw : new Date(ms).toISOString()}`;
}

/**
 * #9792 (fixer PR #9801): une `incoming` ao ledger `existing` sem duplicar
 * (mesma `capturedReplyKey`). Threads sem chave entram sempre (nunca são
 * excluídas mesmo, ver `capturedReplyKey`). Usado por `--record-processed` (#9807):
 * re-executar o Stage 6 não pode perder a captura tardia da execução anterior
 * — senão as replies dela voltariam a gerar rascunho duplicado.
 */
export function mergeCapturedReplies(existing: CapturedReply[], incoming: CapturedReply[]): CapturedReply[] {
  const seen = new Set(existing.map(capturedReplyKey).filter((k): k is string => k !== null));
  const out = [...existing];
  for (const t of incoming) {
    const k = capturedReplyKey(t);
    if (k !== null) {
      if (seen.has(k)) continue;
      seen.add(k);
    }
    out.push(t);
  }
  return out;
}

/**
 * #9807: escolhe, da captura de uma passada, as threads que de fato foram
 * TRATADAS (rascunho criado, número alocado, ou pulada por trivial/já
 * respondida) — só elas podem entrar no ledger `captured-replies-late.json`.
 * Sem `threadIds`, a passada inteira foi tratada (passo 4 concluído pra todas).
 * Com `threadIds`, só as listadas: uma thread cujo draft falhou fica de fora e
 * volta a ser processada na retomada (preferimos reprocessar a perder a reply).
 */
export function selectProcessedThreads(pass: CapturedReply[], threadIds?: Iterable<string>): CapturedReply[] {
  if (threadIds === undefined) return pass;
  const wanted = new Set(threadIds);
  return pass.filter((t) => t.thread_id !== undefined && wanted.has(t.thread_id));
}

function readCapturedFile(path: string): CapturedReply[] {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.threads) ? parsed.threads : [];
}

/**
 * #9167: o remetente descartado pelo check de `to` merece o alerta do gate?
 * Sim quando é assinante conhecido ou já apareceu em `replies[]` de edição
 * anterior. Fail-open: sem nenhuma fonte, ou com o lookup lançando, vale
 * `true` (o alerta aparece como antes do #9167, nunca some por falha).
 */
export function isRelevantDroppedSender(
  email: string,
  isKnownSubscriber?: (email: string) => boolean,
  knownResponders?: Iterable<string>,
): boolean {
  // #15702: o fail-open depende só da store. O main() sempre passa
  // `knownResponders` (array, possivelmente vazio), então sem a store o
  // alerta nunca pode depender dele: todo remetente descartado conta.
  if (!isKnownSubscriber) return true;
  const keys = new Set([email, canonicalizeGmail(email)]);
  if (knownResponders !== undefined) {
    for (const r of knownResponders) {
      const rl = r.trim().toLowerCase();
      if (keys.has(rl) || keys.has(canonicalizeGmail(rl))) return true;
    }
  }
  try {
    for (const k of keys) if (isKnownSubscriber(k)) return true;
  } catch {
    return true;
  }
  return false;
}

/**
 * #9167: e-mails que já apareceram em `replies[]` de edições anteriores,
 * refiltrando o `_internal/captured-replies.json` de cada edição (menos o do
 * `skipPath`, a captura corrente). Fail-soft: arquivo ausente/ilegível não
 * contribui (o lado seguro é subir menos "respondente anterior", e o
 * assinante conhecido ainda cobre).
 */
export function collectPriorRespondentEmails(
  editionsRoot: string,
  campaignSubjects: Iterable<string>,
  skipPath?: string,
): string[] {
  const subjects = [...campaignSubjects];
  const out = new Set<string>();
  for (const dir of enumerateEditionDirs(editionsRoot).values()) {
    const path = join(dir, "_internal", "captured-replies.json");
    if (!existsSync(path) || (skipPath && resolve(path) === resolve(skipPath))) continue;
    try {
      const { replies } = filterSubscriberReplies(readCapturedFile(path), { campaignSubjects: subjects });
      for (const r of replies) {
        const e = extractEmail(r.from ?? "");
        if (e) out.add(e);
      }
    } catch {
      // ilegível: ignora
    }
  }
  return [...out];
}

export function filterSubscriberReplies(
  threads: CapturedReply[],
  opts: {
    campaignSubjects?: Iterable<string>;
    previouslyCaptured?: CapturedReply[];
    /** #16461: captura anterior (não exclui nada; só marca `seenWithoutRecord`). */
    earlierCapture?: CapturedReply[];
    /** #12984: planos da triagem da Clarice (`loadClariceTriagePlans`), para marcar as já triadas. */
    clariceTriagePlans?: readonly TriagePlan[];
    /** #14764: chaves (`capturedReplyKey`) do ledger de rascunhos da Clarice (`loadClariceDraftLedger`). */
    clariceDraftedKeys?: Iterable<string>;
    /** #15038: o remetente já tem `priority_optin` no store (`priorityOptinChecker`). */
    isClariceOptedIn?: (email: string) => boolean;
    /** #9167: o e-mail é assinante conhecido (base da diária). Lançar = lookup falhou: fail-open. */
    isKnownSubscriber?: (email: string) => boolean;
    /** #9167: e-mails que já apareceram em `replies[]` de edição anterior. */
    knownResponders?: Iterable<string>;
  } = {},
): FilterResult {
  const draftedKeys = new Set(opts.clariceDraftedKeys ?? []);
  const campaignSubjects = normalizeSubjectSet(opts.campaignSubjects);
  const seenKeys = new Set(
    (opts.previouslyCaptured ?? []).map(capturedReplyKey).filter((k): k is string => k !== null),
  );
  const isAlreadyProcessed = (t: CapturedReply): boolean => {
    const k = capturedReplyKey(t);
    return k !== null && seenKeys.has(k);
  };
  const alreadyProcessedCount = threads.filter(isAlreadyProcessed).length;
  const earlier = new Map(
    (opts.earlierCapture ?? []).map((t) => [capturedReplyKey(t), t.alreadyRepliedByEditor] as const),
  );
  const isSeenWithoutRecord = (t: CapturedReply): boolean => {
    const k = capturedReplyKey(t);
    if (k === null || !earlier.has(k)) return false;
    // Já respondida: só conta se ainda não estava na captura anterior (campo ausente não conta).
    return t.alreadyRepliedByEditor !== true || earlier.get(k) === false;
  };
  const humanReplies = threads.filter((t) => !isAlreadyProcessed(t) && passesSenderAndSubjectChecks(t));
  // #12947: resposta à Clarice News sai antes do check de `to` — senão o
  // `pixel@` sem assunto de campanha da diária a jogava em droppedByTo.
  const triagedClarice = markClariceRepliesTriaged(
    humanReplies.filter(isClariceNewsReply).map(toClariceNewsReply),
    opts.clariceTriagePlans ?? [],
  );
  const clariceReplies = (
    opts.isClariceOptedIn ? markClariceRepliesOptedIn(triagedClarice, opts.isClariceOptedIn) : triagedClarice
  ).map((r) => {
    const k = capturedReplyKey(r);
    return k !== null && draftedKeys.has(k) ? { ...r, alreadyDrafted: true } : r;
  });
  const baseCandidates = humanReplies.filter((t) => !isClariceNewsReply(t));
  const droppedByTo = baseCandidates.filter((t) => isDroppedByTo(t, campaignSubjects));
  const droppedByToSenders = [...new Set(droppedByTo.map((t) => extractEmail(t.from ?? "")))].slice(
    0,
    DROPPED_BY_TO_SAMPLE_MAX,
  );
  const relevantDropped = droppedByTo.filter((t) =>
    isRelevantDroppedSender(extractEmail(t.from ?? ""), opts.isKnownSubscriber, opts.knownResponders),
  );
  const droppedByToRelevantSenders = [...new Set(relevantDropped.map((t) => extractEmail(t.from ?? "")))].slice(
    0,
    DROPPED_BY_TO_SAMPLE_MAX,
  );
  const candidates = baseCandidates.filter((t) => !isDroppedByTo(t, campaignSubjects));
  const automatedSubjectCount = candidates.filter((t) => isAutomatedSubject(t.subject)).length;
  // #4509: near-miss ANTES do filtro final — roda sobre os mesmos candidatos
  // que alimentam automatedSubjectCount, nunca sobre `replies` (que já
  // excluiu os automáticos exatos).
  const possibleStaleAutomatedSubjects = candidates
    .filter((t) => {
      if (isAutomatedSubject(t.subject)) return false;
      const normalized = normalizeSubject(t.subject);
      return WELCOME_SUBJECT_HINT_RE.test(normalized) && hasOwnBrandFragment(normalized);
    })
    .map((t) => t.subject ?? "");
  const dispositions = threads.map((t, index): ThreadDisposition => {
    const base = {
      index,
      thread_id: typeof t.thread_id === "string" && t.thread_id ? t.thread_id : null,
      from: t.from ?? "",
      subject: t.subject ?? "",
    };
    const excluded = (code: ExclusionCode): ThreadDisposition => ({
      ...base,
      status: "excluded",
      code,
      reason: EXCLUSION_REASONS[code],
    });
    if (isAlreadyProcessed(t)) return excluded("already_processed");
    const senderSubject = senderSubjectExclusion(t);
    if (senderSubject) return excluded(senderSubject);
    if (isClariceNewsReply(t)) return excluded("clarice_news");
    if (isDroppedByTo(t, campaignSubjects)) return excluded("to_outside_dedicated");
    if (isAutomatedSubject(t.subject)) return excluded("automated_subject");
    return { ...base, status: "reply" };
  });
  const replies = candidates
    .filter((t) => !isAutomatedSubject(t.subject))
    .map((t) => {
      // #15197: a saída carrega só o texto novo do leitor (vai pro stdout e
      // pro contexto do top-level); o arquivo de captura segue intacto.
      return {
        ...t,
        ...(t.body === undefined ? {} : compactReplyBody(t.body)),
        trivial: !t.text_after_quote && isTrivialReply(stripQuotedAndSignature(t.body)),
        ...(parseFromAddress(t.from ?? "").untrusted ? { senderUntrusted: true } : {}),
        ...(isSeenWithoutRecord(t) ? { seenWithoutRecord: true } : {}),
      };
    });
  return {
    total: threads.length,
    replies,
    automatedSubjectCount,
    possibleStaleAutomatedSubjects,
    droppedByToCount: droppedByTo.length,
    droppedByToSenders,
    droppedByToRelevantCount: relevantDropped.length,
    droppedByToRelevantSenders,
    alreadyProcessedCount,
    clariceReplies,
    clariceDraftReplies: selectClariceDraftReplies(clariceReplies),
    dispositions,
  };
}

/**
 * #16110: `captured-replies.json` com o veredito do filtro em CADA thread
 * (`filter_status`, `exclusion_code`, `exclusion_reason`). Só acrescenta
 * campos: corpo e demais dados da captura saem intactos, e rodar de novo
 * sobrescreve os mesmos campos (idempotente).
 */
export function annotateCapturedThreads(
  threads: readonly CapturedReply[],
  dispositions: readonly ThreadDisposition[],
): CapturedReply[] {
  return threads.map((t, i) => {
    const d = dispositions[i];
    const { exclusion_code: _c, exclusion_reason: _r, ...rest } = t;
    if (!d) return { ...rest };
    return d.status === "reply"
      ? { ...rest, filter_status: "reply" as const }
      : { ...rest, filter_status: "excluded" as const, exclusion_code: d.code, exclusion_reason: d.reason };
  });
}

/** #16110: contagem de threads excluídas por motivo, para a linha de auditoria do gate. */
export function summarizeExclusions(dispositions: readonly ThreadDisposition[]): Partial<Record<ExclusionCode, number>> {
  const out: Partial<Record<ExclusionCode, number>> = {};
  for (const d of dispositions) if (d.code) out[d.code] = (out[d.code] ?? 0) + 1;
  return out;
}

/** Partição de `replies[]` pelo passo 4.6 de §0-replies. */
export interface RepliesDraftPartition {
  /** Rascunho novo de resposta pessoal. */
  draftable: CapturedReply[];
  /** #4095: corpo sem substância. */
  trivial: CapturedReply[];
  /** #8997: thread com resposta SENT do editor. */
  alreadyReplied: CapturedReply[];
  /** #15130: thread com rascunho não enviado (de uma passada anterior). */
  pendingDraft: CapturedReply[];
  /** #16426: remetente não confiável — revisão humana. */
  needsReview: CapturedReply[];
}

/**
 * #15130: decide quais replies ganham rascunho novo. Grupos mutuamente
 * exclusivos, nessa precedência: rascunho pendente > trivial > já respondida
 * (SENT) > rascunhável. Sem a checagem de rascunho pendente, cada execução
 * de §0-replies criava mais um rascunho na mesma thread (3 rascunhos em
 * "Re: Viu meu pedido?", 01 a 08/12/2026). Rascunho pendente vem PRIMEIRO
 * por causa do sorteio: acerto do erro intencional ganha rascunho mesmo
 * trivial ou já respondido (exceção decidida no playbook); se trivial/SENT
 * viessem antes, a thread com o rascunho do sorteio cairia nesses grupos e a
 * passada seguinte, pela mesma exceção, criaria outro.
 */
export function partitionRepliesForDrafting(replies: readonly CapturedReply[]): RepliesDraftPartition {
  const out: RepliesDraftPartition = { draftable: [], trivial: [], alreadyReplied: [], pendingDraft: [], needsReview: [] };
  for (const r of replies) {
    if (r.senderUntrusted) out.needsReview.push(r);
    else if (r.hasPendingDraft) out.pendingDraft.push(r);
    else if (r.trivial) out.trivial.push(r);
    else if (r.alreadyRepliedByEditor) out.alreadyReplied.push(r);
    else out.draftable.push(r);
  }
  return out;
}

/**
 * #14713: mesma proteção SENT da diária; demais classes seguem só na triagem.
 * #14764: o que o ledger já registra como rascunhado também fica de fora.
 */
export function selectClariceDraftReplies(replies: readonly ClariceNewsReply[]): ClariceNewsReply[] {
  return replies.filter((r) => r.kind === "quero" && r.alreadyRepliedByEditor !== true && r.alreadyDrafted !== true);
}

/**
 * #12947/#12984: linhas de stderr do bloco Clarice News — vazio quando não há
 * resposta. O que não pode depender de alguém abrir o Gmail vem nomeado, um
 * por linha: pedido de saída e TODO pedido de exclusão de dados, de qualquer
 * `kind` (o classificador devolve `ambiguo` com `data_deletion` quando a
 * exclusão vem junto com suporte ou "quero"). Os `ambiguo` restantes saem
 * nomeados pelo remetente. Resposta já tratada por um plano aplicado da
 * triagem (`triaged_in`) sai agregada numa linha só, sem o alarme de saída,
 * exclusão ou ambígua. Exceção (#14713): um `quero` ainda sem resposta do
 * editor (`alreadyRepliedByEditor` diferente de true) ganha uma linha
 * `📝 Rascunhar`, triado ou não, até o rascunho entrar no ledger; daí em
 * diante (#14764) ele sai agregado na linha `🗂️` até a resposta sair.
 */
export function formatClariceRepliesReport(clariceReplies: ClariceNewsReply[]): string[] {
  if (clariceReplies.length === 0) return [];
  const byKind = new Map<ReplyKind, number>();
  for (const r of clariceReplies) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
  const summary = [...byKind.entries()].map(([k, n]) => `${n} ${k}`).join(", ");
  const lines = [
    `  📮 ${clariceReplies.length} resposta(s) à Clarice News (reply-to de campanha, não é a diária — rascunho só para quero não respondido): ${summary}. ` +
      "Triagem: npx tsx scripts/clarice-replies-triage.ts (lista o plano; aplicar com --apply --confirm {lote}).",
  ];
  for (const r of selectClariceDraftReplies(clariceReplies)) {
    lines.push(`  📝 Rascunhar confirmação de prioridade: ${r.from} — ${r.subject}`);
    if (!hasConfirmedClariceOptin(r)) lines.push(
      `  ⚠️ ${r.from}: priority_optin não confirmado (nem pela triagem nem no store); gravar com clarice-quero-optin.ts antes de rascunhar (#15022) e nunca enviar sem ele.`,
    );
  }
  // #14764: rascunho já criado numa passada anterior — sem rascunho novo, numa linha só.
  const drafted = clariceReplies.filter(
    (r) => r.kind === "quero" && r.alreadyRepliedByEditor !== true && r.alreadyDrafted === true,
  );
  if (drafted.length > 0) {
    const untriaged = drafted.filter((r) => !hasConfirmedClariceOptin(r)).length;
    lines.push(
      `  🗂️ ${drafted.length} "quero" com confirmação já rascunhada em passada anterior (${CLARICE_DRAFT_LEDGER_DEFAULT}), sem rascunho novo: ${drafted.map((r) => r.from).join(", ")}` +
        (untriaged > 0 ? ` — ${untriaged} sem priority_optin confirmado (nem pela triagem nem no store): conferir com clarice-optin.ts list antes de enviar` : ""),
    );
  }
  const pending = clariceReplies.filter((r) => !r.triaged_in);
  const triaged = clariceReplies.filter((r) => r.triaged_in);
  const subj = (r: ClariceNewsReply) => `"${r.subject.slice(0, 60)}"`;
  for (const r of pending) {
    if (r.kind === "saida") {
      lines.push(
        `  ⚠️  PEDIDO DE SAÍDA da Clarice News: ${r.from} — ${subj(r)}` +
          (r.data_deletion ? " (pede exclusão de DADOS: o --apply da triagem a registra na lista de esquecimento, #13573)" : ""),
      );
    } else if (r.data_deletion) {
      lines.push(
        `  ⚠️  PEDIDO DE EXCLUSÃO DE DADOS da Clarice News (classificado ${r.kind}: ${r.reason}): ${r.from} — ${subj(r)} — ` +
          `confirmar e registrar com npx tsx scripts/clarice-forget.ts add --email ${r.from} (#13573)`,
      );
    }
  }
  const ambiguous = pending.filter((r) => r.kind === "ambiguo" && !r.data_deletion);
  if (ambiguous.length > 0) {
    lines.push(`  ❓ ${ambiguous.length} ambígua(s) da Clarice News, conferir no Gmail: ${ambiguous.map((r) => `${r.from} (${r.reason})`).join("; ")}`);
  }
  if (triaged.length > 0) {
    const batches = [...new Set(triaged.map((r) => r.triaged_in))].join(", ");
    const dd = triaged.filter((r) => r.data_deletion).length;
    lines.push(
      `  ✅ ${triaged.length} já triada(s) na triagem da Clarice (lote ${batches}), sem ação nova: ${triaged.map((r) => r.from).join(", ")}` +
        (dd > 0 ? ` — inclui ${dd} pedido(s) de exclusão de DADOS: confirmar que foram tratados à mão` : ""),
    );
  }
  return lines;
}

async function main(): Promise<void> {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values, flags } = parseCliArgs(process.argv.slice(2));
  const inArg = values["in"];
  if (!inArg) {
    console.error(
      "Uso: filter-subscriber-replies.ts --in <captured-replies.json> [--annotate] [--lint-only] [--campaign-subjects <extra.json>] [--exclude-captured <a.json>[,<b.json>...]] [--earlier-capture <captured.json>] [--clarice-triage-dir <dir>] [--clarice-drafted-ledger <drafted.json>] [--clarice-db <clarice-users.db>]\n" +
        "     filter-subscriber-replies.ts --in <pass.json> --record-processed <ledger.json> [--thread-ids <a,b>]\n" +
        "     filter-subscriber-replies.ts --in <pass.json> --record-clarice-drafted <drafted.json> --thread-ids <a,b>",
    );
    process.exit(2);
  }
  // #9807: o `--accumulate-into` do #9792 gravava o ledger na hora do filtro,
  // antes do draft — sessão que caísse entre os dois perdia a reply em silêncio
  // na retomada. Abortar (em vez de ignorar) pra um playbook defasado nunca
  // reintroduzir o bug nem pular o ledger sem aviso.
  if (values["accumulate-into"] !== undefined || flags.has("accumulate-into")) {
    console.error(
      "--accumulate-into foi removido (#9807): gravar o ledger antes do draft perde a reply se a sessão cair. " +
        "Filtre sem ele e, DEPOIS do passo 4 (draft + sorteio), rode: " +
        "filter-subscriber-replies.ts --in <pass.json> --record-processed <ledger.json> [--thread-ids <a,b>]",
    );
    process.exit(2);
  }
  const inPath = resolve(ROOT, inArg);
  if (!existsSync(inPath)) {
    console.error(`Arquivo não existe: ${inPath}`);
    process.exit(2);
  }
  let threads: CapturedReply[];
  let parsedInput: unknown;
  try {
    const parsed = JSON.parse(readFileSync(inPath, "utf8"));
    parsedInput = parsed;
    threads = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.threads) ? parsed.threads : [];
  } catch (err) {
    console.error(`Falha ao parsear ${inPath}: ${(err as Error).message}`);
    process.exit(2);
  }

  // #16110: lint da captura (corpo vazio/truncado, view fora de FULL). Roda em
  // todo modo de filtro; `--lint-only` só lint (exit 1 se houver achado).
  const lintIssues = lintCapturedReplies(threads);
  if (flags.has("lint-only")) {
    for (const line of formatCapturedLintReport(threads, lintIssues)) console.error(line);
    console.log(JSON.stringify({ total: threads.length, captureLint: lintIssues }, null, 2));
    process.exit(lintIssues.length > 0 ? 1 : 0);
  }

  // #9807: modo `--record-processed` — roda DEPOIS do passo 4 de §0-replies
  // (draft + sorteio). Só grava o ledger; não filtra nem imprime o filtro.
  const recordArg = values["record-processed"];
  if (recordArg !== undefined || flags.has("record-processed")) {
    if (typeof recordArg !== "string" || !recordArg) {
      console.error("--record-processed exige o caminho do ledger (ex: _internal/captured-replies-late.json)");
      process.exit(2);
    }
    const idsArg = values["thread-ids"];
    if (flags.has("thread-ids")) {
      console.error("--thread-ids exige uma lista separada por vírgula (omita para gravar a passada inteira)");
      process.exit(2);
    }
    const threadIds =
      typeof idsArg === "string" ? idsArg.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
    const ledgerPath = resolve(ROOT, recordArg);
    let existing: CapturedReply[] = [];
    if (existsSync(ledgerPath)) {
      try {
        existing = readCapturedFile(ledgerPath);
      } catch (err) {
        console.error(`Falha ao parsear --record-processed ${ledgerPath}: ${(err as Error).message}`);
        process.exit(2);
      }
    }
    const processed = selectProcessedThreads(threads, threadIds);
    if (threadIds !== undefined) {
      const found = new Set(processed.map((t) => t.thread_id));
      const missing = threadIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        console.error(`⚠️  --thread-ids sem correspondência em ${inPath}: ${missing.join(", ")} — não gravadas no ledger.`);
      }
    }
    const merged = mergeCapturedReplies(existing, processed);
    writeFileSync(ledgerPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
    console.error(
      `📒 ledger ${ledgerPath}: ${merged.length - existing.length} thread(s) nova(s) registrada(s) como processada(s) (total ${merged.length}).`,
    );
    return;
  }

  // #14764: modo `--record-clarice-drafted` — roda DEPOIS de criar (ou
  // reutilizar) os rascunhos do "quero" da Clarice. Grava só as threads
  // listadas; as próximas passadas deixam de selecioná-las.
  const draftedRecordArg = values["record-clarice-drafted"];
  if (draftedRecordArg !== undefined || flags.has("record-clarice-drafted")) {
    const idsArg = values["thread-ids"];
    if (typeof draftedRecordArg !== "string" || !draftedRecordArg || typeof idsArg !== "string" || !idsArg) {
      console.error("--record-clarice-drafted exige o caminho do ledger e --thread-ids <a,b> (as threads rascunhadas)");
      process.exit(2);
    }
    const ledgerPath = resolve(ROOT, draftedRecordArg);
    let existing: ClariceDraftLedgerEntry[];
    try {
      existing = loadClariceDraftLedger(ledgerPath);
    } catch (err) {
      console.error(`Falha ao parsear --record-clarice-drafted ${ledgerPath}: ${(err as Error).message}`);
      process.exit(2);
    }
    const threadIds = idsArg.split(",").map((x) => x.trim()).filter(Boolean);
    const { ledger, added, missing } = recordClariceDrafted(existing, threads, threadIds);
    if (missing.length > 0) {
      console.error(`⚠️  --thread-ids sem correspondência em ${inPath}: ${missing.join(", ")} — não gravadas no ledger.`);
    }
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    console.error(`🗂️ ledger ${ledgerPath}: ${added} rascunho(s) da Clarice registrado(s) (total ${ledger.length}).`);
    return;
  }

  // #9313: assuntos de campanhas com reply-to `CAMPAIGN_REPLY_TO_ADDRESSES` — sem eles,
  // toda resposta de assinante da Brevo diária/onboarding seria descartada.
  const campaignSubjects = [
    ...collectBrevoDiariaSubjects(resolve(ROOT, "data", "editions")),
    ...collectOnboardingSubjects(resolve(ROOT, "data", "snippets")),
  ];
  // #15899/#17352: envios fora da edição diária (Kit diária, Kit cursos, lote
  // pelo Gmail). Cada origem é independente e fail-soft: sem chave/API, só avisa.
  loadProjectEnv();
  const remote = await Promise.all([
    collectKitBroadcastSubjects().then((r) => ["broadcasts do Kit", r] as const),
    collectKitCursosBroadcastSubjects().then((r) => ["broadcasts do Kit dos cursos", r] as const),
    collectGmailBatchSubjects().then((r) => ["envios em lote pelo Gmail", r] as const),
  ]);
  for (const [source, result] of remote) {
    campaignSubjects.push(...result.subjects);
    if (result.skippedReason) {
      console.error(`ℹ️  assuntos de ${source} não coletados ou incompletos (${result.skippedReason}) — respostas a esses envios podem seguir em droppedByTo; use --campaign-subjects (#15899/#17352).`);
    }
  }
  const extraArg = values["campaign-subjects"];
  if (typeof extraArg === "string" && extraArg) {
    const extraPath = resolve(ROOT, extraArg);
    try {
      const parsed = JSON.parse(readFileSync(extraPath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("esperado um array JSON de strings");
      campaignSubjects.push(...parsed.filter((x): x is string => typeof x === "string"));
    } catch (err) {
      console.error(`Falha ao ler --campaign-subjects ${extraPath}: ${(err as Error).message}`);
      process.exit(2);
    }
  }
  // #9792: 2ª passada (Stage 6) exclui o que capturas anteriores já processaram —
  // o Passo 1b E execuções anteriores do próprio Stage 6 (lista separada por vírgula).
  // Arquivo ausente = nada a excluir (a 1ª passada pode ter sido pulada, ex: --no-gates).
  let previouslyCaptured: CapturedReply[] = [];
  const excludeArg = values["exclude-captured"];
  if (typeof excludeArg === "string" && excludeArg) {
    for (const part of excludeArg.split(",").map((x) => x.trim()).filter(Boolean)) {
      const excludePath = resolve(ROOT, part);
      if (!existsSync(excludePath)) {
        console.error(`ℹ️  --exclude-captured ${excludePath} não existe — nenhuma thread excluída por ele.`);
        continue;
      }
      try {
        previouslyCaptured = previouslyCaptured.concat(readCapturedFile(excludePath));
      } catch (err) {
        console.error(`Falha ao parsear --exclude-captured ${excludePath}: ${(err as Error).message}`);
        process.exit(2);
      }
    }
  }
  // #16461: só marca, nunca exclui. Ausente ou ilegível: sem a marca, com aviso.
  let earlierCapture: CapturedReply[] = [];
  const earlierArg = values["earlier-capture"];
  if (typeof earlierArg === "string" && earlierArg) {
    try {
      earlierCapture = readCapturedFile(resolve(ROOT, earlierArg));
    } catch (err) {
      console.error(`⚠️  --earlier-capture ${earlierArg} não lido (${(err as Error).message}) — sem aviso de resposta já vista.`);
    }
  }
  // #12984: planos já aplicados da triagem da Clarice marcam as respostas triadas.
  const triageDirArg = values["clarice-triage-dir"];
  const triageDir =
    typeof triageDirArg === "string" && triageDirArg ? resolve(ROOT, triageDirArg) : resolve(ROOT, "data", "clarice-replies");
  const clariceTriagePlans = loadClariceTriagePlans(triageDir);
  // #14764: ledger dos rascunhos da Clarice já criados. Ilegível vira aviso e
  // segue sem ledger (pior caso: um rascunho repetido, que o editor revisa).
  const draftedArg = values["clarice-drafted-ledger"];
  const draftedPath = resolve(
    ROOT,
    typeof draftedArg === "string" && draftedArg ? draftedArg : CLARICE_DRAFT_LEDGER_DEFAULT,
  );
  let clariceDraftedKeys: string[] = [];
  try {
    clariceDraftedKeys = loadClariceDraftLedger(draftedPath).map((e) => e.key);
  } catch (err) {
    console.error(
      `⚠️  ledger de rascunhos da Clarice ilegível (${draftedPath}): ${(err as Error).message} — seguindo sem ele; conferir DRAFT na thread antes de rascunhar.`,
    );
  }
  // #15038: opt-in já gravado no store (clarice-quero-optin.ts) também conta
  // como confirmado. Store ausente/ilegível: segue sem a consulta e o aviso
  // de opt-in continua (lado seguro).
  const clariceDbArg = values["clarice-db"];
  const clariceDbPath =
    typeof clariceDbArg === "string" && clariceDbArg ? resolve(ROOT, clariceDbArg) : CLARICE_DB_DEFAULT;
  let clariceDb: DatabaseSync | null = null;
  let isClariceOptedIn: ((email: string) => boolean) | undefined;
  if (existsSync(clariceDbPath)) {
    try {
      clariceDb = openClariceDbReadOnly(clariceDbPath);
      const check = priorityOptinChecker(clariceDb);
      isClariceOptedIn = (email) => {
        try {
          return check(email);
        } catch {
          return false;
        }
      };
    } catch (err) {
      console.error(
        `⚠️  store da Clarice ilegível (${clariceDbPath}): ${(err as Error).message} — opt-in de "quero" conferido só pela triagem.`,
      );
    }
  }
  // #9167: fontes do alerta de `droppedByTo`: assinante da base da diária e
  // respondente anterior. Store ausente/ilegível: sem `isKnownSubscriber`, e o
  // alerta segue como antes (fail-open). Checar a existência antes de abrir
  // evita criar um store vazio que faria todo remetente parecer desconhecido.
  let subscribersDb: DatabaseSync | null = null;
  let isKnownSubscriber: ((email: string) => boolean) | undefined;
  if (existsSync(DIARIA_SUBSCRIBERS_DB_DEFAULT)) {
    subscribersDb = openDiariaSubscribersDbSafe();
    if (subscribersDb) {
      const sdb = subscribersDb;
      isKnownSubscriber = (email) => findSubscriberIdsByEmail(sdb, email).length > 0;
    }
  }
  if (!isKnownSubscriber) {
    console.error("ℹ️  store de assinantes da diária indisponível — alerta de `to` fora dos domínios sem filtro de assinante (#9167).");
  }
  const knownResponders = collectPriorRespondentEmails(
    resolve(ROOT, "data", "editions"),
    campaignSubjects,
    resolve(ROOT, inArg as string),
  );
  let result: FilterResult;
  try {
    result = filterSubscriberReplies(threads, {
      campaignSubjects,
      previouslyCaptured,
      earlierCapture,
      clariceTriagePlans,
      clariceDraftedKeys,
      isClariceOptedIn,
      isKnownSubscriber,
      knownResponders,
    });
  } finally {
    clariceDb?.close();
    subscribersDb?.close();
  }
  console.log(JSON.stringify({ ...result, captureLint: lintIssues }, null, 2));
  // #16110: auditoria de TODAS as threads da busca, com o motivo de cada exclusão.
  const excludedCount = result.dispositions.filter((d) => d.status === "excluded").length;
  const reasonSummary = Object.entries(summarizeExclusions(result.dispositions))
    .map(([code, n]) => `${n}× ${EXCLUSION_REASONS[code as ExclusionCode]}`)
    .join("; ");
  console.error(
    `🧾 ${result.total} thread(s) na captura: ${result.total - excludedCount} resposta(s) de assinante, ${excludedCount} excluída(s)` +
      (reasonSummary ? ` (${reasonSummary})` : "") +
      " — veredito por thread em `dispositions` / `--annotate` (#16110).",
  );
  for (const line of formatCapturedLintReport(threads, lintIssues)) console.error(line);
  if (flags.has("annotate")) {
    const annotated = annotateCapturedThreads(threads, result.dispositions);
    const out =
      Array.isArray(parsedInput) || !parsedInput || typeof parsedInput !== "object"
        ? annotated
        : { ...(parsedInput as Record<string, unknown>), threads: annotated };
    writeFileSync(inPath, JSON.stringify(out, null, 2) + "\n", "utf8");
    console.error(`📝 ${inPath}: veredito e motivo de exclusão gravados em ${annotated.length} thread(s) (#16110).`);
  }
  // #15197: captura com a newsletter citada inteira — a saída acima já saiu
  // reduzida, mas o aviso aponta a captura que devia ter cortado na origem.
  const oversized = countOversizedCapturedBodies(threads);
  if (oversized > 0) {
    console.error(
      `⚠️  ${oversized} thread(s) capturada(s) com corpo acima de ${CAPTURED_BODY_WARN_CHARS} caracteres ` +
        "(newsletter citada inteira?) — a captura do §0-replies deve gravar só o texto novo do leitor (#15197).",
    );
  }
  if (result.replies.length > 0) {
    // #8997/#15130: contagens mutuamente exclusivas (precedência em
    // partitionRepliesForDrafting) — nunca somam mais que result.replies.length.
    const partition = partitionRepliesForDrafting(result.replies);
    const trivialCount = partition.trivial.length;
    const alreadyRepliedCount = partition.alreadyReplied.length;
    const draftable = partition.draftable;
    console.error(
      `\n📬 ${result.replies.length} de ${result.total} thread(s) são respostas de assinante — rascunhar resposta pessoal (NUNCA enviar):`,
    );
    for (const r of draftable) {
      console.error(`  ${r.from} — "${(r.subject ?? "").slice(0, 60)}"`);
    }
    // #16461: nomeadas — pode já existir rascunho sem registro. As respondidas
    // desde a captura anterior entram: acerto de sorteio geraria rascunho (4.6).
    const unrecorded = [...draftable, ...partition.alreadyReplied].filter((r) => r.seenWithoutRecord);
    if (unrecorded.length > 0) {
      console.error(
        `  ⚠️  ${unrecorded.length} resposta(s) já capturada(s) no Passo 1b sem registro de rascunho — conferir Rascunhos e Enviados antes de rascunhar ou enviar: ` +
          unrecorded.map((r) => `${r.from} — "${(r.subject ?? "").slice(0, 60)}"`).join("; "),
      );
    }
    // #16426: nunca some nem vira rascunho sozinho.
    if (partition.needsReview.length > 0) {
      console.error(
        `  ⚠️ ${partition.needsReview.length} resposta(s) com remetente não confiável — conferir no Gmail (pode conter pedido de saída): ` +
          partition.needsReview.map((r) => `${r.from} — "${(r.subject ?? "").slice(0, 60)}"`).join("; "),
      );
    }
    // #4095: reply trivial (só saudação/agradecimento/emoji, sem substância)
    // aparece agregada numa linha — não gera rascunho, mas não some em
    // silêncio (decisão do editor: recomendação da própria issue #4095).
    if (trivialCount > 0) {
      console.error(`  ⚪ ${trivialCount} resposta(s) trivial(is) ignorada(s) (sem rascunho)`);
    }
    // #8997: thread que já tem resposta SENT do editor — pular rascunho
    // (duplicaria), mas nunca sumir em silêncio.
    if (alreadyRepliedCount > 0) {
      console.error(`  ✅ ${alreadyRepliedCount} resposta(s) já respondida(s) pelo editor ignorada(s) (sem rascunho duplicado)`);
    }
    // #15130: thread com rascunho não enviado — já atendida, nomeada no resumo.
    if (partition.pendingDraft.length > 0) {
      console.error(
        `  🗂️ ${partition.pendingDraft.length} thread(s) com rascunho já existente (sem rascunho duplicado): ` +
          partition.pendingDraft.map((r) => `${r.from} — "${(r.subject ?? "").slice(0, 60)}"`).join("; "),
      );
    }
  }
  // #9792: excluídas por já terem passado pela captura anterior.
  if (result.alreadyProcessedCount > 0) {
    console.error(`  🔁 ${result.alreadyProcessedCount} thread(s) já processada(s) na captura anterior ignorada(s)`);
  }
  // #4324: reply ao e-mail de automação da Beehiiv (ex: boas-vindas) é
  // excluída de replies[] por completo — reportada aqui mesmo quando
  // result.replies está vazio (cenário: toda thread capturada era boas-vindas).
  if (result.automatedSubjectCount > 0) {
    console.error(
      `  📧 ${result.automatedSubjectCount} resposta(s) ao e-mail de boas-vindas ignorada(s)`,
    );
  }
  // #9158: threads descartadas pelo check de `to` do #8997 (endereçadas fora
  // dos domínios dedicados) — nunca somem em silêncio, mesmo com replies vazio.
  if (result.droppedByToCount > 0) {
    // Remetentes são únicos: contagem > amostra não implica truncamento
    // (um remetente pode ter várias threads) — só a amostra cheia implica.
    const extra = result.droppedByToSenders.length >= DROPPED_BY_TO_SAMPLE_MAX ? ", …" : "";
    const lead = result.replies.length === 0 ? "\n" : "";
    console.error(
      `${lead}  🚫 ${result.droppedByToCount} thread(s) "Re:" de remetente humano descartada(s) por \`to\` fora dos ` +
        `domínios dedicados (ex: reply-to antigo) — conferir no Gmail se alguma era assinante: ` +
        `${result.droppedByToSenders.join(", ")}${extra}`,
    );
    // #9167: só os de assinante/respondente anterior sobem ao gate.
    const other = result.droppedByToCount - result.droppedByToRelevantCount;
    console.error(
      `     ↳ ${result.droppedByToRelevantCount} de assinante/respondente anterior (sobem ao gate)` +
        (result.droppedByToRelevantCount > 0 ? `: ${result.droppedByToRelevantSenders.join(", ")}` : "") +
        `; ${other} demais só aqui.`,
    );
  }
  // #12947: respostas à Clarice News — encaminhadas, nunca descartadas em silêncio.
  for (const line of formatClariceRepliesReport(result.clariceReplies)) console.error(line);
  // #4509: near-miss — assunto "parece" boas-vindas mas não bateu a
  // blacklist EXATA. Sinal indireto (não dependente de histórico) de que o
  // rename do workspace/automação Beehiiv (#4424) pode ter tornado
  // AUTOMATED_SUBJECTS obsoleta — nunca deixar essa quebra 100% silenciosa.
  if (result.possibleStaleAutomatedSubjects.length > 0) {
    console.error(
      `  ⚠️  AVISO: ${result.possibleStaleAutomatedSubjects.length} resposta(s) com assunto parecido com o ` +
        "boas-vindas, mas que NÃO bateu a blacklist exata (AUTOMATED_SUBJECTS em filter-subscriber-replies.ts) — " +
        "possível sinal de que o workspace/automação Beehiiv foi renomeado (#4424) e o filtro do #4324 parou de " +
        `bater. Assunto(s): ${result.possibleStaleAutomatedSubjects.map((s) => `"${s}"`).join(", ")}`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
