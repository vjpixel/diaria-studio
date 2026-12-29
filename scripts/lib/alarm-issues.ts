/**
 * scripts/lib/alarm-issues.ts (#5112)
 *
 * Helper COMPARTILHADO que fecha o loop "achado de alarme agendado vira
 * issue automaticamente, e o e-mail linka a issue" — hoje todo alarme deste
 * repo (#4320/#4382/#4485/#4557/#4750/#4910/etc.) é sensor puro: detecta
 * drift, manda e-mail, avança o cursor de idempotência e para aí. Nenhum
 * cria issue, nenhum comenta em nada — o achado morre na caixa de entrada
 * do editor e, se ele não agir na hora, o guard de idempotência garante que
 * NUNCA MAIS chega outro e-mail sobre o MESMO drift.
 *
 * Escopo desta unidade: implementar só pra `home-meta-check.ts`
 * (ver wiring em `scripts/home-meta-check.ts`). Os outros 8 alarmes
 * do projeto (`hub-drift-check.ts`, `robots-txt-drift-check.ts`,
 * `worker-drift-check.ts`, `apoios-diff-alarm.ts`, `clarice-envio-alarm.ts`,
 * `clarice-guardrail-alarm.ts`, `clarice-opens-catchup-alarm.ts`,
 * `cursos-error-alarm.ts`, `geo-citation-staleness-alarm.ts`) ficam de fora
 * — follow-up futuro — mas a API nasce genérica de propósito (recebe
 * `{check, fingerprint, title, body, labels}`, devolve `{issueNumber, url,
 * action}`) pra não precisar de reescrita quando algum desses migrar.
 *
 * ─── Design: pure decision + I/O injetável (mesmo padrão do resto do repo) ──
 *
 * `planAlarmReconciliation` é PURA — decide o que fazer (ensure/comment/
 * close) só olhando pending findings + estado local, sem tocar rede.
 * `applyAlarmReconciliation` faz o I/O (chama `gh` via `GhRunFn` injetável,
 * mesmo padrão de `scripts/lib/shared/gh-run.ts`) e devolve o próximo estado
 * + o outcome por achado (pro e-mail citar a issue).
 *
 * ─── Dedup em 2 camadas (#5112 item 2) ──────────────────────────────────────
 *
 *   1. MAPA LOCAL (`AlarmIssuesState`, `data/{check}/alarm-issues.json` —
 *      path decidido pelo script chamador): fingerprint -> {issueNumber,
 *      url, missingStreak, closedAt}. Cache RÁPIDO pra família `"evento"` e
 *      pra `"estado"` já com `closedAt` setado — reusa a entry sem round-trip
 *      pro GitHub. `"estado"` com `closedAt: null` paga 1 round-trip extra
 *      (`gh issue view`) no cache-hit desde o #5989, pra confirmar que a
 *      issue não foi fechada por fora deste módulo — ver `fetchAlarmIssueState`
 *      e a docstring de `ensureAlarmIssue`.
 *   2. MARCADOR no corpo da issue (`<!-- alarm-finding: {check}:{fingerprint} -->`,
 *      `alarmFindingMarker`), buscado via `gh issue list --search` — usado
 *      SÓ quando o cache local não tem a entry (cache perdido/apagado,
 *      1ª execução depois de um `git clone` fresco, etc.). É a fonte de
 *      verdade que sobrevive à perda do cache: `data/` é local/gitignored,
 *      o marcador vive no GitHub.
 *
 * ─── Fail-soft (#5112 item 6) ───────────────────────────────────────────────
 *
 * Se `gh issue create` falhar (sem `gh` autenticado, rate limit, offline),
 * `ensureAlarmIssue` retorna `action: "failed"` com `error` — NUNCA fabrica
 * issueNumber/url. `applyAlarmReconciliation` deixa o estado daquele achado
 * INALTERADO nesse caso (não avança como se tivesse sido tratado — próxima
 * execução tenta de novo). O caller (script) é responsável por incluir o
 * motivo no e-mail mesmo assim — o e-mail NUNCA é suprimido por falha de
 * criação de issue, só perde a citação da issue pra aquele achado.
 *
 * ─── Allowlist de achados aceitos como limitação permanente (#5364) ────────
 *
 * Alguns achados nunca vão parar de reproduzir por design — não são bug,
 * são limitação de PLATAFORMA sem alavanca do lado do código (ex: #5364 —
 * merge tag nativo da Beehiiv que não localiza, sem fix possível no plano
 * Launch/free). O mecanismo de auto-close (`missingStreak`/
 * `CLOSE_ALARM_ISSUE_AFTER_RUNS` acima) só cobre o caso OPOSTO — achado que
 * PARA de reproduzir — então um achado permanente nunca fecha sozinho, e
 * fechar a issue manualmente sem mais nada faz o achado seguinte recriá-la
 * (mesmo fingerprint, sem issue aberta -> `ensureAlarmIssue` cria de novo).
 *
 * `AlarmAllowlist` resolve isso: uma lista, declarada em código pelo script
 * chamador (`check`/`fingerprint`/`reason`/`accepted_at`/`ref_issue` — nunca
 * um array de strings sem contexto, cf. requisito de auditabilidade), que
 * `planAlarmReconciliation` consulta pra pular TODA ação (`ensure`,
 * `comment_resolved`, `advance_streak`, `close`) sobre um fingerprint
 * aceito — tanto do lado `pending` (nunca cria/reabre) quanto do lado
 * `state` (uma entry de issue já existente pra esse fingerprint fica
 * congelada, sem mais comentário/fechamento automático). Isso já cobre
 * "reabrir issue fechada manualmente" sem lógica extra: o achado nunca
 * tenta criar/reabrir issue pra um fingerprint aceito, então fechar a
 * issue manualmente (ou via `Closes #NNNN` no PR que adiciona a entry) é
 * definitivo.
 *
 * Match é sempre EXATO (`check` + `fingerprint` iguais, nunca prefixo/regex)
 * — fail-safe: se o texto do achado mudar (o `message` que compõe o
 * fingerprint em checks como `home-meta-check.ts` muda), o
 * fingerprint muda, e a entry da allowlist para de casar automaticamente.
 * Silenciar por acidente um achado NOVO/diferente por causa de um match
 * frouxo seria pior que o problema que este mecanismo resolve.
 *
 * ─── Família ESTADO × EVENTO (#5553) ────────────────────────────────────────
 *
 * `AlarmFinding.family` (obrigatório, ver docstring do tipo) resolve um
 * problema estruturalmente igual ao da allowlist acima, mas na direção
 * OPOSTA: um achado de `family: "evento"` (ex: `campaign-{id}` em
 * `clarice-guardrail-alarm.ts`) desaparece de `pending` assim que o script
 * PARA de reavaliar aquele ID específico — não porque alguém consertou nada.
 * Sem tratamento, isso aciona o MESMO streak de ausência que fecha achados
 * `"estado"` de verdade resolvidos, fechando a issue sozinha com o problema
 * intocado (#5525). `planAlarmReconciliation` trata uma entry `"evento"`
 * exatamente como uma allowlisted: congelada, sem `comment_resolved`/
 * `advance_streak`/`close` — só um humano fecha. Isso também resolve de
 * graça a preocupação de "reabrir depois de fechado": como a entry nunca
 * ganha `closedAt` setado por este módulo (só um `gh issue close` manual do
 * lado de fora), e `ensureAlarmIssue` sempre confere o cache/marcador ANTES
 * de criar, o pior caso de um achado de evento reaparecer em `pending` é
 * `action: "reused"` apontando pra uma issue que já pode estar fechada — o
 * mesmo comportamento (documentado acima) que já existe pro caso "issue
 * fechada manualmente + fingerprint ainda casa" da allowlist, nunca uma
 * issue nova duplicada. `classifyExecTrack` (`scripts/lib/issue-exec-track.ts`)
 * usa a label companheira `ALARM_EVENT_LABEL` pra rotear esses achados pro
 * `overnight` (revisão humana) em vez de `fora-de-rodada`.
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { spawnGhSync, type GhSpawnResult } from "./shared/gh-run.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { maskEmailsForPublic, maskPersonalForPublic, publicAlarmFingerprint } from "./shared/email-mask.ts";
import { isNodeTestContext, isTestSuite, testContextRefusalMessage, testSuiteRefusalMessage } from "./test-context-guard.ts";
import { MANUAL_ROUTING_LABELS, parseWaitUntil } from "./issue-exec-track.ts";
import { parseRouteIssueMarkerAtStart } from "./issue-route.ts";
import { isTrustedCommentAuthor } from "./trusted-comment-author.ts";
import { COMMENTS_JQ, parseCommentLines } from "./issue-comments.ts";
import { isTrustedCliAuthor, isTrustedItemAuthor, itemAuthorFromRest } from "./trusted-item-author.ts";

/** Label que este módulo aplica a toda issue de alarme (#5338: precisa
 * existir no repo — nunca existiu antes desta unidade, então `gh issue
 * create` falhava em TODA execução com "'alarm' not found" e zero achado
 * virava issue desde o #5112). Usada tanto pelo self-heal em
 * `ensureLabelExists` (chamado ao detectar o erro "not found" pra essa
 * label especificamente) quanto pelo setup manual documentado. */
export const ALARM_LABEL = "alarm";
const ALARM_LABEL_COLOR = "5319e7";
const ALARM_LABEL_DESCRIPTION = "Achado de alarme agendado criou/reusa esta issue automaticamente (#5112)";

/**
 * #5553 — label aplicada SÓ a achados de família `"evento"` (ver `AlarmFamily`
 * abaixo), além de `ALARM_LABEL`. Existe pra `classifyExecTrack`
 * (`scripts/lib/issue-exec-track.ts`) distinguir os dois: `alarm` sozinho
 * classifica `fora-de-rodada` (o achado se auto-resolve); `alarm` +
 * `alarm-evento` classifica `overnight` (precisa de revisão humana — o achado
 * NUNCA se auto-resolve, só sai da janela de observação do alarme com o
 * tempo). Nunca aplicada sozinha — sempre junto de `ALARM_LABEL`, pra
 * convivência com `gh issue list --label alarm`/dashboards existentes que já
 * filtram por ela.
 */
export const ALARM_EVENT_LABEL = "alarm-evento";
const ALARM_EVENT_LABEL_COLOR = "b60205";
const ALARM_EVENT_LABEL_DESCRIPTION =
  // GitHub label description tem teto de 100 chars — validado ao vivo
  // (#5553): a 1ª tentativa (104 chars) deu HTTP 422 "description is too
  // long" tanto no self-heal quanto na criação manual do label real.
  "Alarme de EVENTO PASSADO (#5553) — não se auto-resolve, precisa de revisão humana";

/**
 * #6772 — label aplicada a achados de família `"estado"` cuja condição só
 * normaliza por AÇÃO (armar/desarmar um timer), nunca sozinha — 3ª família,
 * ao lado de `ALARM_LABEL` sozinho (auto-resolve) e `ALARM_EVENT_LABEL`
 * (evento passado). `classifyExecTrack` roteia `alarm` + `alarm-acao` pra
 * `overnight` em vez de `fora-de-rodada`. Emitida hoje só por
 * `toNeverArmedFinding`/`toOrphanTimerFinding`
 * (`scripts/task-never-armed-alarm.ts`). Precisava entrar em
 * `SELF_HEALABLE_LABELS` — sem isso, `gh issue create --label alarm-acao`
 * falha com "not found" na 1ª execução (mesmo modo de falha do #5338 que
 * motivou `ALARM_LABEL` existir aqui) e a label nunca chega na issue.
 */
export const ALARM_ACTION_LABEL = "alarm-acao";
const ALARM_ACTION_LABEL_COLOR = "d93f0b";
const ALARM_ACTION_LABEL_DESCRIPTION =
  // Teto de 100 chars do GitHub (mesma pegadinha do #5553 documentada acima
  // em ALARM_EVENT_LABEL_DESCRIPTION).
  "Alarme de ESTADO que só normaliza por AÇÃO humana/de código (#6772)";

/**
 * #14370 — label da issue de alarme aberta enquanto a credencial de envio de
 * e-mail (`~/.config/diaria/.credentials.json`) falta na máquina que roda o alarme: o
 * e-mail não sai e a issue é o único canal (decisão do editor, briefing
 * 261128). Aplicada hoje pelos timers de Shorts do 300
 * (`scripts/lib/diaria/shorts-timer-email-preflight.ts`). Sem efeito em
 * `classifyExecTrack`.
 */
export const ALARM_EMAIL_NO_CREDENTIAL_LABEL = "email-sem-credencial";
const ALARM_EMAIL_NO_CREDENTIAL_LABEL_COLOR = "fbca04";
const ALARM_EMAIL_NO_CREDENTIAL_LABEL_DESCRIPTION =
  // Teto de 100 chars do GitHub (ver ALARM_EVENT_LABEL_DESCRIPTION).
  "Alarme aberto sem a credencial de e-mail no 300: o e-mail não saiu (#14370)";

/** Metadados de toda label que este módulo sabe AUTO-CRIAR via self-heal
 * (#5338, generalizado no #5553) — usado tanto por `ensureLabelExists` quanto
 * pelo setup manual documentado. Adicionar uma label nova ao mecanismo de
 * self-heal é só adicionar uma entry aqui. */
const SELF_HEALABLE_LABELS: Record<string, { color: string; description: string }> = {
  [ALARM_LABEL]: { color: ALARM_LABEL_COLOR, description: ALARM_LABEL_DESCRIPTION },
  [ALARM_EVENT_LABEL]: { color: ALARM_EVENT_LABEL_COLOR, description: ALARM_EVENT_LABEL_DESCRIPTION },
  [ALARM_ACTION_LABEL]: { color: ALARM_ACTION_LABEL_COLOR, description: ALARM_ACTION_LABEL_DESCRIPTION },
  [ALARM_EMAIL_NO_CREDENTIAL_LABEL]: { color: ALARM_EMAIL_NO_CREDENTIAL_LABEL_COLOR, description: ALARM_EMAIL_NO_CREDENTIAL_LABEL_DESCRIPTION },
};

export type AlarmPriority = "P0" | "P1" | "P2" | "P3";

/**
 * Família do achado (#5553) — decide se o alarme SE AUTO-RESOLVE ou não.
 *
 *   - `"estado"`: condição RE-CHECÁVEL a cada execução (arquivo existe?
 *     drift sumiu? painel voltou a registrar?) — quando a condição observada
 *     muda pra "ok", o achado simplesmente para de aparecer em `pending` e o
 *     mecanismo de streak comenta/fecha a issue sozinho. Comportamento
 *     pré-#5553, inalterado.
 *   - `"evento"`: achado ancorado a um ID IMUTÁVEL (campanha, envio, post)
 *     que descreve um FATO já ocorrido — nunca "para de reproduzir" por
 *     alguém ter consertado algo; a checagem seguinte simplesmente para de
 *     reavaliar aquele ID específico (ex: `markEvaluated` em
 *     `clarice-guardrail-alarm.ts`) e o achado desaparece de `pending` sem
 *     que nada tenha sido resolvido. Sem tratamento especial, isso dispara o
 *     MESMO mecanismo de streak e fecha a issue sozinha com o achado real
 *     intocado (#5525) — daí `planAlarmReconciliation` abaixo nunca gerar
 *     `comment_resolved`/`advance_streak`/`close` pra uma entry `"evento"`.
 *
 * Explícito e OBRIGATÓRIO por decisão do #5553, não derivado do
 * `fingerprint`: a correlação "fingerprint embute um ID imutável → evento"
 * NÃO se sustenta em todos os alarmes já existentes —
 * `linkedin-weekly-staleness-alarm.ts` embute o CICLO (`26w33`, um ID) no
 * fingerprint e ainda assim é `"estado"` (a condição observada é "o artefato
 * existe pra ESTE ciclo?", re-checada toda semana; #5497 é o caso confirmado
 * de auto-close correto). Só quem EMITE o achado sabe se a condição pode
 * voltar a ficar "ok", então a declaração é do script chamador — errar aqui
 * devolve o problema original em silêncio (issue nasce invisível pro
 * classificador E se auto-fecha sozinha).
 */
export type AlarmFamily = "estado" | "evento";

export interface AlarmFinding {
  /** Eixo/categoria do achado (ex: "english-labels", "port-in-url") — o
   * mesmo `check` de uma execução pode ter no máximo 1 finding pendente por
   * fingerprint distinto. */
  check: string;
  /** Identificador estável do achado especifico (independente de quando
   * ele foi detectado) — normalmente `${check}:${detalhe}`. Usado tanto pro
   * marcador quanto pra chave do estado local. */
  fingerprint: string;
  /** Título da issue, usado só quando `action: "created"`. */
  title: string;
  /** Corpo markdown da issue (o marcador de dedup é ANEXADO automaticamente
   * por `ensureAlarmIssue` — não incluir aqui). */
  body: string;
  /** #5553 — `"estado"` (auto-resolve) ou `"evento"` (fato histórico, nunca
   * auto-resolve) — ver `AlarmFamily` acima. Obrigatório: toda issue de
   * alarme precisa desta declaração explícita do script emissor. */
  family: AlarmFamily;
  /** Labels extras além de "alarm" (+ "alarm-evento" se `family === "evento"`)
   * e a prioridade resolvida — tipicamente o tipo (`bug`/`enhancement`). */
  labels?: string[];
  /** Default `"P2"` (CLAUDE.md: toda issue nasce com label de prioridade). */
  priority?: AlarmPriority;
  /** #6572 — chave de agrupamento OPCIONAL pro modo de estreia (ver
   * `aggregateFindingsOnDebut` abaixo). Findings sem `group` nunca são
   * candidatos a agregação, independente do volume — comportamento
   * pré-#6572, inalterado. Generaliza o cap de estreia introduzido no #6564
   * só pra `session-registry-safebackup` (#6562): qualquer check pode optar
   * declarando `group` (tipicamente igual a `check`, mas não precisa ser —
   * fica a critério do emissor). */
  group?: string;
  /** #6798 — assinatura OPCIONAL de conteúdo do achado (ex: lista de
   * arquivos, hash, contador) — quando declarada, `ensureAlarmIssue`
   * compara contra o valor persistido no `state.json` do `cachedEntry`. Se
   * mudou desde a última execução E a issue seria "reused" silenciosamente,
   * comenta com o corpo atualizado (`action: "updated"`) em vez de reusar
   * sem sinal nenhum — mecanismo pra achados AGREGADOS (`group`) que
   * recorrem SEMPRE com o mesmo fingerprint fixo (ver
   * `aggregateNoisyFindings` abaixo): sem isto, um item novo entrando na
   * agregação silenciaria pra sempre depois da 1ª issue, contradizendo o
   * princípio "o sinal 'aconteceu de novo' tem que sobreviver" (#6798).
   * `undefined` (default, todo check pré-existente): comportamento
   * IDÊNTICO ao anterior — nunca compara, nunca comenta em reuse. */
  contentSignature?: string;
  /** #16358 — chaves que este achado usou em versões anteriores. Reconhecidas
   * no estado local (renomeadas para a chave atual) e no marcador de issue já
   * aberta, para a troca de chave não duplicar nem abandonar a issue. */
  legacyFingerprints?: readonly string[];
  /** #16599 — sem issue ABERTA com o marcador exato, adota uma aberta do mesmo
   * `check` cujo fingerprint comece por este prefixo, antes de reabrir uma
   * fechada ou criar outra. Para achado que perdeu o detalhe que separava as
   * issues (ex.: sem a chave do HMAC, só se sabe a conta). */
  openFingerprintPrefix?: string;
}

export interface AlarmIssueResult {
  issueNumber: number | null;
  url: string | null;
  /** `"reopened"` (#5978): a issue localizada (via cache OU marcador) estava
   * `CLOSED` no GitHub — reaberta + comentada em vez de tratada como reuse
   * silencioso (ver docstring de `ensureAlarmIssue`). `"updated"` (#6798):
   * a issue seguia ABERTA (nunca foi "reused" silenciosamente), mas
   * `finding.contentSignature` mudou desde a última execução — comentada
   * com o corpo atualizado. Só ocorre quando o finding declara
   * `contentSignature`; achados sem essa declaração nunca produzem
   * `"updated"`, comportamento pré-#6798 preservado. */
  action: "created" | "reused" | "reopened" | "updated" | "failed";
  error?: string;
  /** #16179 — chave (`routingLabelsKey`) das labels de roteamento do achado
   * que a issue REUSADA comprovadamente já tem (já tinha, ou foram
   * acrescentadas agora). `undefined` quando não houve o que conferir, a
   * issue foi pulada (roteamento manual, fechada) ou a leitura/escrita
   * falhou — nesse caso a próxima execução tenta de novo. Persistida em
   * `AlarmIssueStateEntry.routingLabels` para não repetir a consulta. */
  routingLabels?: string;
}

// ─── Allowlist de achados aceitos como limitação permanente (#5364) ────────
// Ver docstring do módulo, seção "Allowlist de achados aceitos" — mecanismo
// genérico, entries declaradas por script chamador.

export interface AlarmAllowlistEntry {
  /** Eixo/categoria do achado — mesmo valor de `AlarmFinding.check`. */
  check: string;
  /** Fingerprint EXATO aceito — mesmo valor de `AlarmFinding.fingerprint`.
   * Match nunca é prefixo/regex (fail-safe: ver docstring do módulo). */
  fingerprint: string;
  /** Motivo da aceitação (texto livre, obrigatório) — por que este achado é
   * uma limitação permanente/sem-fix, não um bug a corrigir. */
  reason: string;
  /** Data (ISO `YYYY-MM-DD`) em que a decisão de aceitar foi tomada. */
  accepted_at: string;
  /** Issue de referência onde a investigação/decisão está documentada
   * (ex: `"#5364"`). */
  ref_issue: string;
}

export type AlarmAllowlist = readonly AlarmAllowlistEntry[];

/** Pura — `true` se `check`+`fingerprint` casa EXATAMENTE (nunca por
 * prefixo/regex) com alguma entry da allowlist. */
export function isAllowlisted(check: string, fingerprint: string, allowlist: AlarmAllowlist): boolean {
  return allowlist.some((e) => e.check === check && e.fingerprint === fingerprint);
}

// ─── Agrupamento genérico de achados na ESTREIA (#6572) ────────────────────
// Generaliza o cap de estreia introduzido no #6564 exclusivamente pra
// `session-registry-safebackup` (#6562) — qualquer check opta declarando
// `AlarmFinding.group`. Ver docstring de `AlarmFinding.group` acima.

/**
 * Opções de `aggregateFindingsOnDebut` — o script chamador injeta
 * `stateIsEmpty` (o MESMO sinal usado pelo `session-registry-safebackup`
 * original: `Object.keys(alarmIssuesState).length === 0`, ou seja "esta é a
 * 1ª execução deste alarme nesta máquina/checkout") e `threshold` (teto por
 * GRUPO acima do qual agrega). `buildAggregate` é injetado pelo chamador
 * porque o título/corpo agregado é sempre texto de domínio específico do
 * check — não dá pra generalizar sem perder a qualidade da mensagem (mesmo
 * trade-off já aceito por `buildAggregatedSafeBackupFinding`).
 */
export interface AggregateOnDebutOptions {
  /** Teto (exclusivo) por grupo — acima disto, agrega quando `stateIsEmpty`.
   * Um grupo com `threshold` ou menos findings NUNCA agrega, mesmo em
   * estreia — 1 issue por finding continua o padrão pra volume baixo. */
  threshold: number;
  /** `true` só na 1ª execução (estado local de dedup vazio) — mesmo
   * gatilho do #6562/#6564: a partir da 2ª execução (já existe pelo menos
   * 1 entry no estado), a agregação nunca dispara de novo, mesmo que o
   * volume continue acima do teto (o modo granular 1-por-finding volta a
   * valer, e a issue agregada se auto-fecha por não reaparecer mais). */
  stateIsEmpty: boolean;
  /** Constrói o `AlarmFinding` agregado a partir do nome do grupo e da
   * lista de findings originais que caíram nele (já ordenados por
   * fingerprint) — cada check decide seu próprio título/corpo/fingerprint
   * agregado. O `check` retornado deve corresponder ao(s) `check` dos
   * findings originais pra `alarm-issues.ts` conseguir rastrear/fechar a
   * MESMA issue entre execuções (mesmo padrão de
   * `buildAggregatedSafeBackupFinding`). */
  buildAggregate: (group: string, findings: readonly AlarmFinding[]) => AlarmFinding;
}

/**
 * Pura — agrupa `findings` por `AlarmFinding.group` e substitui cada grupo
 * cujo tamanho excede `opts.threshold` por 1 único achado agregado (via
 * `opts.buildAggregate`), quando `opts.stateIsEmpty`. Findings sem `group`
 * (`undefined`) NUNCA são candidatos a agregação — passam direto,
 * preservando o comportamento 1-por-finding de todo check que ainda não
 * declarou `group` (retrocompatível por padrão: nenhum check existente
 * muda de comportamento sem opt-in explícito). Fora de `stateIsEmpty`
 * (regime estacionário) ou com o grupo dentro do teto, também passa direto.
 *
 * Ordem do output não é preservada entre grupos diferentes — o chamador
 * (`planAlarmReconciliation`) trata `pending` como um conjunto, não uma
 * lista ordenada relevante.
 */
export function aggregateFindingsOnDebut(
  findings: readonly AlarmFinding[],
  opts: AggregateOnDebutOptions,
): AlarmFinding[] {
  const ungrouped = findings.filter((f) => !f.group);
  if (!opts.stateIsEmpty) return findings.slice();

  const byGroup = new Map<string, AlarmFinding[]>();
  for (const f of findings) {
    if (!f.group) continue;
    const list = byGroup.get(f.group) ?? [];
    list.push(f);
    byGroup.set(f.group, list);
  }

  const out: AlarmFinding[] = [...ungrouped];
  for (const [group, groupFindings] of byGroup) {
    if (groupFindings.length > opts.threshold) {
      const sorted = [...groupFindings].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
      out.push(opts.buildAggregate(group, sorted));
    } else {
      out.push(...groupFindings);
    }
  }
  return out;
}

// ─── Agrupamento genérico de achados NOISY, sempre (#6798) ─────────────────
// `aggregateFindingsOnDebut` acima só agrega na 1ª execução — de propósito
// (#6562/#6572), mas a auditoria do #6798 mediu a consequência: um check
// como `session-registry-safebackup` cujo volume fica acima do teto em
// TODA execução (não só na estreia) volta ao modo 1-por-finding pra sempre
// depois da 1ª vez, e 15 issues abertas do MESMO alarme (39% do backlog de
// alarme do projeto) foi o resultado medido. `aggregateNoisyFindings`
// resolve o MESMO agrupamento por `AlarmFinding.group`, mas o gatilho é só
// o teto — nunca `stateIsEmpty`. Junto com `AlarmFinding.contentSignature`
// (ver `ensureAlarmIssue`), o achado agregado comenta quando o conjunto
// muda, preservando o sinal "aconteceu de novo" que dedup agressivo
// esconderia.

export interface AggregateNoisyOptions {
  /** Mesmo contrato de `AggregateOnDebutOptions.threshold`. */
  threshold: number;
  /** Mesmo contrato de `AggregateOnDebutOptions.buildAggregate`, mas o
   * retorno EXIGE `contentSignature` no tipo (não só na prosa, review da
   * PR #6851, P3 — type-design-analyzer): sem essa obrigação expressa no
   * tipo, um 2º `buildAggregate` futuro que esquecesse de declarar
   * `contentSignature` compilaria limpo e reintroduziria — 1 issue depois
   * — o exato problema que `aggregateNoisyFindings` existe pra fechar
   * (achado agregado virando "reused" silencioso pra sempre). */
  buildAggregate: (group: string, findings: readonly AlarmFinding[]) => AlarmFinding & { contentSignature: string };
}

/**
 * Pura — agrupa `findings` por `AlarmFinding.group` e substitui cada grupo
 * cujo tamanho excede `opts.threshold` por 1 único achado agregado,
 * INCONDICIONALMENTE (nunca depende de `stateIsEmpty` — diferente de
 * `aggregateFindingsOnDebut`). Findings sem `group` nunca são candidatos,
 * mesmo comportamento retrocompatível da função irmã.
 */
export function aggregateNoisyFindings(findings: readonly AlarmFinding[], opts: AggregateNoisyOptions): AlarmFinding[] {
  const ungrouped = findings.filter((f) => !f.group);
  const byGroup = new Map<string, AlarmFinding[]>();
  for (const f of findings) {
    if (!f.group) continue;
    const list = byGroup.get(f.group) ?? [];
    list.push(f);
    byGroup.set(f.group, list);
  }

  const out: AlarmFinding[] = [...ungrouped];
  for (const [group, groupFindings] of byGroup) {
    if (groupFindings.length > opts.threshold) {
      const sorted = [...groupFindings].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
      out.push(opts.buildAggregate(group, sorted));
    } else {
      out.push(...groupFindings);
    }
  }
  return out;
}

// ─── Marcador de dedup (puro) ───────────────────────────────────────────────

/** Pura — marcador de dedup embutido no corpo da issue (#5112 item 2). */
export function alarmFindingMarker(check: string, fingerprint: string): string {
  return `<!-- alarm-finding: ${maskEmailsForPublic(check)}:${publicAlarmFingerprint(fingerprint)} -->`;
}

// ─── Estado local (cache, NÃO autoritativo — #5112 item 2) ─────────────────

export interface AlarmIssueStateEntry {
  issueNumber: number;
  url: string;
  /** Execuções CONSECUTIVAS em que o achado esteve ausente do conjunto
   * pendente — reseta pra 0 sempre que o achado reaparece. */
  missingStreak: number;
  /** `null` enquanto a issue segue tratada como aberta pelo tracking local;
   * ISO timestamp de quando `closeAlarmIssue` teve sucesso. **`null` não é
   * garantia de estado real "aberta"** — uma issue fechada por fora deste
   * módulo (auto-close alheio, fechamento manual) mantém `closedAt: null`
   * aqui pra sempre; desde o #5989, `ensureAlarmIssue` confirma via
   * `fetchAlarmIssueState` antes de confiar nesse `null` pra achados de
   * família `"estado"` (ver docstring de `fetchAlarmIssueState`). */
  closedAt: string | null;
  /** #5553 — família do achado no momento do último `ensure` (ver
   * `AlarmFamily`). `undefined` em entries persistidas ANTES do #5553 —
   * tratado como `"estado"` em `planAlarmReconciliation` (comportamento
   * pré-existente preservado pro `state.json` já em disco; só entries criadas
   * a partir desta mudança carregam o valor de verdade). */
  family?: AlarmFamily;
  /** #6798 — última `AlarmFinding.contentSignature` vista pra este
   * fingerprint. `undefined` pra toda entry de check que não declara
   * `contentSignature` (comportamento inalterado) ou persistida antes do
   * #6798. Ver docstring de `AlarmFinding.contentSignature`. */
  contentSignature?: string;
  /** #16179 — `routingLabelsKey` já conferida/aplicada nesta issue. Evita
   * uma consulta `gh` por execução: só reconfere quando o emissor passa a
   * pedir outro conjunto de labels de roteamento. */
  routingLabels?: string;
}

/** Chave do mapa de estado — `check:fingerprint` (fingerprint já inclui o
 * check normalmente, mas a chave explícita evita colisão entre eixos
 * diferentes que por acaso gerem o mesmo fingerprint). */
export type AlarmIssuesState = Record<string, AlarmIssueStateEntry>;

export function emptyAlarmIssuesState(): AlarmIssuesState {
  return {};
}

export function alarmIssueStateKey(check: string, fingerprint: string): string {
  return `${check}:${fingerprint}`;
}

// ─── Boilerplate de estado (#7124 — consolidado de 22 arquivos idênticos) ──
//
// As 3 funções abaixo eram redefinidas byte-a-byte em cada alarme deste
// repo (`loadAlarmIssuesState`/`saveAlarmIssuesState` — estado de tracking
// de ISSUE; `saveState` — estado próprio de idempotência de cada check,
// genérico sobre o tipo `T` de cada alarme). O `statePath` é OBRIGATÓRIO e
// SEM DEFAULT de propósito: os ~26 paths de estado são genuinamente
// distintos (1 por alarme), e um default aqui seria a porta de entrada
// para um alarme acidentalmente ler/escrever o estado de outro.
//
// Nem todo alarme do repo migrou pra estas 3 funções — alguns divergem
// (log de diagnóstico extra no catch de parse, ausência do `mkdirSync`)
// e ficaram de fora de propósito, documentado no PR #7124 que introduziu
// este bloco: uniformizar uma divergência intencional introduz bug em lote.

export function loadAlarmIssuesState(statePath: string): AlarmIssuesState {
  if (!existsSync(statePath)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch {
    return emptyAlarmIssuesState();
  }
}

export function saveAlarmIssuesState(state: AlarmIssuesState, statePath: string): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

/** Estado PRÓPRIO de idempotência de cada alarme (não o de tracking de
 * issue acima) — genérico sobre `T` porque cada alarme tem seu shape de
 * estado (`EnvioAlarmState`, `HubDriftAlarmState`, etc.), mas a mecânica de
 * persistência (mkdir + write atômico) é idêntica em todos. */
export function saveState<T>(state: T, statePath: string): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

// ─── `gh` CLI (I/O, injetável — reusa scripts/lib/shared/gh-run.ts) ─────

export type GhRunFn = (args: string[], cwd: string) => GhSpawnResult;

/**
 * #16358 — barreira central: todo argumento que este módulo entrega ao `gh`
 * (título, corpo, marcador, comentário, termo de busca) sai sem endereço de
 * e-mail nem de IP (#16482), independente de o alarme emissor ter lembrado de mascarar. O
 * repositório é público.
 */
export function maskingGhRun(run: GhRunFn): GhRunFn {
  return (args, cwd) => run(args.map((a) => maskPersonalForPublic(a)), cwd);
}

/** Produção: `gh` de verdade, com o mesmo teto de tempo de
 * `scripts/lib/shared/gh-run.ts` (nunca trava o event loop indefinidamente
 * se `gh auth` expirou ou a API do GitHub degradou).
 *
 * #8290: recusa rodar sob contexto de teste (`isTestSuite`, que desde a
 * #16618 também cobre o neto com `env` próprio: ele herda a marca da suíte, não
 * o `NODE_TEST_CONTEXT`, e o `gh` não é Node para a barreira alcançar) — este é
 * o `GhRunFn` default que `ensureAlarmIssue`/`planAlarmReconciliation`/
 * `applyAlarmReconciliation` usam sempre que o caller não injeta um mock,
 * e foi exatamente essa lacuna (chamar `main()` de um `*-alarm.ts` de
 * dentro de um teste, sem `--dry-run` nem `run` injetado) que abriu uma
 * issue real no incidente #8287. Fail-soft (nunca lança — mesmo contrato
 * de `GhSpawnResult`): devolve `status: 1` com o motivo em `stderr`, que
 * `ensureAlarmIssue` já trata como falha normal (`action: "failed"`),
 * então nenhuma issue é criada/atualizada e — como
 * `shouldEmailForIssueOutcome` também recusa e-mail pra `action: "failed"`
 * — o e-mail nunca chega a ser tentado. Log visível via `console.error`
 * além do `stderr` estruturado, pra nunca falhar em silêncio. */
export function defaultAlarmGhRun(args: string[], cwd: string): GhSpawnResult {
  if (isTestSuite()) {
    const detail = `gh ${args.join(" ")}`;
    const message = isNodeTestContext() ? testContextRefusalMessage(detail) : testSuiteRefusalMessage(detail);
    console.error(`[alarm-issues] ${message}`);
    return { status: 1, stdout: "", stderr: message };
  }
  return spawnGhSync(args.map((a) => maskPersonalForPublic(a)), cwd);
}

/** Teto de resultados de uma busca no GitHub. */
export const ALARM_SEARCH_LIMIT = 1000;

/**
 * Busca (fallback do cache local, #5112 item 2) uma issue — aberta OU
 * fechada, `--state all` — que já carregue o marcador exato deste
 * check+fingerprint. A query de busca do GitHub é best-effort (full-text
 * search pode não indexar bem pontuação de comentário HTML) — o filtro
 * EXATO acontece client-side via `body.includes(marker)`, então um miss no
 * server-side search no pior caso custa uma issue nova (não uma adoção
 * errada). `run.status !== 0` (gh indisponível/erro) vira "não encontrado"
 * — o caller decide se cria (fail-soft já cobre falha de criação
 * separadamente).
 */
export function findExistingAlarmIssue(
  check: string,
  fingerprint: string,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
  includeLabels = false,
  legacyFingerprints: readonly string[] = [],
  openFingerprintPrefix?: string,
): { issueNumber: number; url: string; state: "OPEN" | "CLOSED"; body?: string; labels?: string[] } | null {
  const safeRun = maskingGhRun(run);
  const marker = alarmFindingMarker(check, fingerprint);
  // Marcadores de antes da #16358/da troca de chave: casados só no cliente,
  // nunca enviados ao `gh`.
  const legacyMarkers = [fingerprint, ...legacyFingerprints]
    .map((fp) => `<!-- alarm-finding: ${check}:${fp} -->`)
    .filter((m) => m !== marker);
  type Listed = { number: number; url: string; body: string; state?: string; labels?: unknown; author?: unknown };
  // #16399: a busca leva só o `check`, nunca o fingerprint. Consulta com mais
  // de 256 caracteres não é atendida pelo GitHub, e o `gh issue list --search`
  // devolve `[]` com exit 0 (visto com fingerprints de 340 e 681 caracteres):
  // https://docs.github.com/en/search-github/getting-started-with-searching-on-github/troubleshooting-search-queries#limitations-on-query-length
  // O marcador completo é filtrado aqui. 1000 é o teto de resultados da busca
  // do GitHub: um limite baixo esconderia a issue certa num `check` com muitas.
  const res = safeRun(
    [
      "issue",
      "list",
      "--search",
      `"${check}" in:body`,
      "--state",
      "all",
      "--json",
      includeLabels ? "number,url,body,state,author,labels" : "number,url,body,state,author",
      "--limit",
      String(ALARM_SEARCH_LIMIT),
    ],
    cwd,
  );
  if (res.status !== 0) return null;
  let issues: Listed[];
  try {
    issues = JSON.parse(res.stdout) as Listed[];
  } catch {
    return null;
  }
  const matches = issues.filter((i) => [marker, ...legacyMarkers].some((m) => (i.body ?? "").includes(m)));
  // Com mais de uma, a aberta vence: reabrir uma fechada duplicaria o alarme.
  // #16481: o marcador é texto que qualquer conta escreve; só adota issue de
  // autor com vínculo. A conferência segue a ordem e para na primeira aceita.
  // #16599: entre a exata aberta e a exata fechada, as abertas do prefixo.
  const prefixMarker = openFingerprintPrefix && `<!-- alarm-finding: ${check}:${openFingerprintPrefix}`;
  const byPrefix = prefixMarker
    ? issues.filter((i) => i.state !== "CLOSED" && !matches.includes(i) && (i.body ?? "").includes(prefixMarker))
    : [];
  const ordered = [
    ...matches.filter((i) => i.state !== "CLOSED"),
    ...byPrefix,
    ...matches.filter((i) => i.state === "CLOSED"),
  ];
  const match = ordered.find((i) => isTrustedAlarmAuthor(i, cwd, safeRun));
  if (!match) return null;
  // `state` ausente (mock antigo/gh degradado) trata como OPEN — nunca
  // fabrica um "CLOSED" que dispararia reopen sem necessidade.
  const state: "OPEN" | "CLOSED" = match.state === "CLOSED" ? "CLOSED" : "OPEN";
  const labels = parseLabelNames(match.labels);
  // `body`/`labels` só com `includeLabels` (#16179): quem não pede continua
  // recebendo exatamente o shape antigo.
  return {
    issueNumber: match.number,
    url: match.url,
    state,
    ...(includeLabels ? { body: match.body ?? "", ...(labels ? { labels } : {}) } : {}),
  };
}

/**
 * #16481: dono e bot do Actions saem do próprio `--json author`. Outro login
 * (colaborador) é conferido pelo REST, que traz `author_association`; falha da
 * consulta não adota (o pior caso é uma issue de alarme a mais).
 */
function isTrustedAlarmAuthor(issue: { number: number; author?: unknown }, cwd: string, run: GhRunFn): boolean {
  if (isTrustedCliAuthor(issue.author)) return true;
  const res = run(["api", `repos/{owner}/{repo}/issues/${issue.number}`], cwd);
  if (res.status === 0) {
    try {
      if (isTrustedItemAuthor(itemAuthorFromRest(JSON.parse(res.stdout)))) return true;
    } catch {
      // resposta ilegível: cai no aviso abaixo
    }
  }
  console.error(`[alarm-issues] #${issue.number} tem o marcador mas o autor não tem vínculo verificado, ignorada (#16481)`);
  return false;
}

/** Nomes de label do JSON do `gh` (`[{name}]`; aceita `string[]`). `null` =
 * campo ausente/ilegível, ou seja "não sei" — NUNCA vira lista vazia, que
 * seria lida como "sem roteamento manual" (#16179). */
function parseLabelNames(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const names: string[] = [];
  for (const l of raw) {
    if (typeof l === "string") names.push(l);
    else if (l && typeof l === "object" && typeof (l as { name?: unknown }).name === "string") names.push((l as { name: string }).name);
    else return null;
  }
  return names;
}

/** Erro de `gh issue create`/`gh label create` quando uma label passada em
 * `--label` não existe no repo — formato observado ao vivo (#5338):
 * `could not add label: 'alarm' not found`. Captura o nome entre aspas
 * simples; `g` pra achar todas as ocorrências se `gh` reportar mais de uma
 * label ausente na mesma mensagem. */
const LABEL_NOT_FOUND_PATTERN = /could not add label: '([^']+)' not found/gi;

/** Nomes de label extraídos de uma mensagem de erro "not found" do `gh` —
 * lista vazia se o erro não é dessa classe (caller distingue "falha por
 * label ausente, retentável" de qualquer outra falha, que não deve mascarar
 * o motivo real). */
function extractMissingLabels(stderr: string): string[] {
  const names: string[] = [];
  const re = new RegExp(LABEL_NOT_FOUND_PATTERN);
  let match: RegExpExecArray | null;
  while ((match = re.exec(stderr)) !== null) names.push(match[1]);
  return names;
}

/** Self-heal (#5338 item 1, generalizado no #5553) — best-effort, nunca
 * lança: tenta criar `labelName` no repo (`--force` o torna idempotente caso
 * já exista com cor/descrição diferentes de uma criação manual). `false` sem
 * tocar `gh` se `labelName` não é uma das `SELF_HEALABLE_LABELS` conhecidas —
 * só `alarm`/`alarm-evento` são auto-criáveis por este módulo. Chamada só no
 * caminho de retry (vale a pena tentar 1x quando `gh issue create` já falhou
 * por essa label especificamente) — não em toda execução, pra não gastar uma
 * chamada `gh` extra quando a label já existe (caso comum após a 1ª
 * auto-criação). */
function ensureLabelExists(labelName: string, cwd: string, run: GhRunFn): boolean {
  const meta = SELF_HEALABLE_LABELS[labelName];
  if (!meta) return false;
  const res = run(["label", "create", labelName, "--color", meta.color, "--description", meta.description, "--force"], cwd);
  return res.status === 0;
}

function parseIssueCreateUrl(res: GhSpawnResult): { issueNumber: number; url: string } | { error: string } {
  const url = res.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  const numMatch = url.match(/\/issues\/(\d+)\s*$/);
  if (!numMatch) {
    return {
      error: `não foi possível extrair o número da issue da URL retornada por 'gh issue create': "${url}"`,
    };
  }
  return { issueNumber: Number(numMatch[1]), url };
}

/**
 * Cria a issue via `gh issue create` — com retry não-fatal (#5338 item 2)
 * quando a falha é EXATAMENTE "label não encontrada": tenta self-heal de
 * toda label ausente que este módulo sabe auto-criar (`ensureLabelExists`,
 * generalizado no #5553 — hoje `alarm`/`alarm-evento`) e retenta mantendo
 * cada uma que curou com sucesso, ou sem ela (e sem qualquer outra label que o
 * `gh` também tenha acusado como ausente) caso contrário. Perder um rótulo é
 * aceitável; perder o rastreio do achado inteiro não é — nunca deixa uma
 * falha de label genuína, sem retry, virar o único motivo de a issue nunca
 * existir. Qualquer outra classe de falha (rate limit, offline, `gh` não
 * autenticado) passa direto pro fail-soft de sempre, sem retry.
 */
function createAlarmIssueWithLabelRetry(
  title: string,
  body: string,
  labels: string[],
  cwd: string,
  run: GhRunFn,
): AlarmIssueResult {
  const attempt = (attemptLabels: string[]) =>
    run(
      attemptLabels.length > 0
        ? ["issue", "create", "--title", title, "--body", body, "--label", attemptLabels.join(",")]
        : ["issue", "create", "--title", title, "--body", body],
      cwd,
    );

  const res = attempt(labels);
  if (res.status === 0) {
    const parsed = parseIssueCreateUrl(res);
    if ("error" in parsed) return { issueNumber: null, url: null, action: "failed", error: parsed.error };
    return { issueNumber: parsed.issueNumber, url: parsed.url, action: "created" };
  }

  const missing = extractMissingLabels(res.stderr);
  if (missing.length === 0) {
    // Falha que não é (só) de label ausente — nunca mascarar com retry.
    return {
      issueNumber: null,
      url: null,
      action: "failed",
      error: res.stderr.trim() || `gh issue create falhou (status ${res.status})`,
    };
  }

  const healed = missing.filter((l) => ensureLabelExists(l, cwd, run));
  const stillMissing = missing.filter((l) => !healed.includes(l));
  const retryLabels = labels.filter((l) => !stillMissing.includes(l));

  const retryRes = attempt(retryLabels);
  if (retryRes.status !== 0) {
    return {
      issueNumber: null,
      url: null,
      action: "failed",
      error: `label(s) ausente(s) no repo (${missing.join(", ")}) — retry sem ela(s) também falhou: ${retryRes.stderr.trim() || `status ${retryRes.status}`}`,
    };
  }
  const parsed = parseIssueCreateUrl(retryRes);
  if ("error" in parsed) return { issueNumber: null, url: null, action: "failed", error: parsed.error };
  return { issueNumber: parsed.issueNumber, url: parsed.url, action: "created" };
}

/**
 * #5989 — consulta o estado REAL de uma issue via `gh issue view --json
 * state`, usada pelo caminho de CACHE-HIT de `ensureAlarmIssue` (ver
 * docstring lá) pra achados de família `"estado"`: `cachedEntry.closedAt`
 * só é setado por `closeAlarmIssue` (auto-close DESTE módulo) — uma issue
 * fechada por fora dele (ex: PR merge com `Closes #N`) nunca passa por lá,
 * então o cache nunca aprende que ela fechou e `closedAt` fica `null` pra
 * sempre, mesmo com a issue já `CLOSED` no GitHub. Devolve `"OPEN"` |
 * `"CLOSED"` | `null` — `null` sempre que `gh` falhar (offline, rate limit,
 * JSON malformado, campo ausente): fail-soft, "não sei", NUNCA "assumo
 * fechado" sem confirmação positiva.
 */
export function fetchAlarmIssueState(
  issueNumber: number,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): "OPEN" | "CLOSED" | null {
  const res = maskingGhRun(run)(["issue", "view", String(issueNumber), "--json", "state"], cwd);
  if (res.status !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout) as { state?: string };
    if (parsed.state === "OPEN" || parsed.state === "CLOSED") return parsed.state;
    return null;
  } catch {
    return null;
  }
}

/** #16179 — leitura de estado + labels + corpo numa chamada só
 * (`gh issue view --json labels,body,state`). `null` em qualquer falha ou
 * campo ilegível: o chamador trata como "não sei", nunca como "sem labels". */
export function fetchAlarmIssueSnapshot(
  issueNumber: number,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): { state: "OPEN" | "CLOSED"; labels: string[]; body: string } | null {
  const res = run(["issue", "view", String(issueNumber), "--json", "labels,body,state"], cwd);
  if (res.status !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout) as { state?: string; labels?: unknown; body?: unknown };
    const labels = parseLabelNames(parsed.labels);
    if ((parsed.state !== "OPEN" && parsed.state !== "CLOSED") || !labels) return null;
    return { state: parsed.state, labels, body: typeof parsed.body === "string" ? parsed.body : "" };
  } catch {
    return null;
  }
}

/** #16179 — labels de ROTEAMENTO que o emissor pede para o achado: a de
 * família `evento` e `alarm-acao`. São as que `classifyExecTrack` lê para
 * tirar o alarme de `fora-de-rodada`. `alarm` e as de tipo/prioridade ficam
 * de fora: não mudam o roteamento e uma issue criada por este módulo já as
 * tem. Vazio = nada a conferir, nenhuma chamada `gh` extra. */
export function routingLabelsFor(finding: AlarmFinding): string[] {
  const out: string[] = [];
  if (finding.family === "evento") out.push(ALARM_EVENT_LABEL);
  if ((finding.labels ?? []).includes(ALARM_ACTION_LABEL)) out.push(ALARM_ACTION_LABEL);
  return out;
}

function routingLabelsKey(labels: readonly string[]): string {
  return [...labels].sort().join(",");
}

/** `true` se a issue tem roteamento posto à mão (label da lista exportada
 * por `issue-exec-track.ts` ou marcador `aguardando-ate:` com data FUTURA,
 * como no classificador; data vencida não segura mais nada, #16197) — nunca
 * mexemos. */
function hasManualRouting(labels: readonly string[], body: string, now: Date = new Date()): boolean {
  if (labels.some((l) => MANUAL_ROUTING_LABELS.has(l))) return true;
  const waitUntil = parseWaitUntil(body);
  return waitUntil !== null && waitUntil.getTime() > now.getTime();
}

/**
 * #16197 — track do ÚLTIMO comentário `<!-- route-issue: track=X -->` de autor
 * com vínculo ao repo (item 30 das regras de dispatch), ou `null` se a issue
 * nunca foi roteada à mão. `"unknown"` = a leitura dos comentários falhou:
 * quem chama NÃO escreve (estado desconhecido nunca vira "sem roteamento").
 * REST `GET /repos/{owner}/{repo}/issues/{n}/comments` (ordem ascendente por
 * id; `author_association` ausente = não confiável, fail-closed).
 */
function lastManualRouteTrack(issueNumber: number, cwd: string, run: GhRunFn): string | null | "unknown" {
  const res = run(
    ["api", "--paginate", `repos/{owner}/{repo}/issues/${issueNumber}/comments?per_page=100`, "--jq", COMMENTS_JQ],
    cwd,
  );
  if (res.status !== 0) return "unknown";
  let comments;
  try {
    comments = parseCommentLines(res.stdout);
  } catch {
    return "unknown";
  }
  let track: string | null = null;
  for (const c of comments) {
    if (!isTrustedCommentAuthor({ authorAssociation: c.authorAssociation })) continue;
    const t = parseRouteIssueMarkerAtStart(c.body);
    if (t !== null) track = t;
  }
  return track;
}

/**
 * #16179 — ao REUSAR uma issue aberta, acrescenta as labels de roteamento do
 * achado que faltam (nunca remove nenhuma). Não toca issue fechada nem com
 * roteamento manual. Fail-soft e NÃO silencioso: falha de leitura ou escrita
 * vira `console.error` e devolve `undefined` (a próxima execução tenta de
 * novo), sem derrubar o alarme nem mudar o `action: "reused"`. Estado
 * desconhecido (leitura falhou) nunca é tratado como "sem roteamento manual".
 * `snapshot` reaproveita a leitura que o fluxo de reuso já fez.
 * Devolve a chave a persistir quando as labels estão comprovadamente na issue.
 */
function syncRoutingLabelsUnsafe(
  issueNumber: number,
  finding: AlarmFinding,
  snapshot: { state?: string; labels?: string[]; body?: string } | null | undefined,
  cwd: string,
  run: GhRunFn,
): string | undefined {
  const wanted = routingLabelsFor(finding);
  if (wanted.length === 0) return undefined;
  const tag = `[alarm-issues] #${issueNumber} (${finding.check})`;
  let snap: { state?: string; labels?: string[]; body?: string } | null | undefined = snapshot;
  if (!snap || !snap.labels) snap = fetchAlarmIssueSnapshot(issueNumber, cwd, run);
  if (!snap || !snap.labels || (snap.state !== "OPEN")) {
    if (snap && snap.state === "CLOSED") return undefined;
    console.error(`${tag}: não foi possível ler labels/estado; labels de roteamento (${wanted.join(", ")}) não conferidas.`);
    return undefined;
  }
  const missing = wanted.filter((l) => !snap!.labels!.includes(l));
  if (missing.length === 0) return routingLabelsKey(wanted);
  if (hasManualRouting(snap.labels, snap.body ?? "")) return undefined;
  // #16197: roteamento manual por `route-issue` (ex.: `fora-de-rodada --motivo
  // alarme-estado`) deixa só o marcador no comentário, sem label de roteamento.
  // Lido só aqui, quando há label a acrescentar (1 chamada `gh` por issue).
  const routed = lastManualRouteTrack(issueNumber, cwd, run);
  if (routed === "unknown") {
    console.error(`${tag}: não foi possível ler os comentários; labels de roteamento (${missing.join(", ")}) não aplicadas.`);
    return undefined;
  }
  // `agendada` não segura por si: `route-issue --track agendada --until D` grava
  // o marcador no comentário E a data no corpo, e quem segura é a data FUTURA,
  // já tratada em `hasManualRouting` acima. Chegando aqui a data venceu (ou o
  // marcador do corpo foi removido à mão): `classifyExecTrack` só dá `agendada`
  // com data futura, então o track é overnight e a issue está liberada (#16197).
  // #16204: `bloqueada` segue a mesma regra — quem segura é a label de
  // bloqueio (`MANUAL_ROUTING_LABELS`, já conferida acima). Sem label, a
  // dependência fechou (`reconcile-issue-dependencies.ts` não grava marcador
  // novo) ou alguém desbloqueou à mão.
  if (routed !== null && !["overnight", "agendada", "bloqueada"].includes(routed)) return undefined;

  // Self-heal (#5338): garante a label no repo antes; o POST em /labels também
  // cria label desconhecida, mas sem cor/descrição nossas.
  for (const l of missing) ensureLabelExists(l, cwd, run);
  const args = ["api", "-X", "POST", `repos/{owner}/{repo}/issues/${issueNumber}/labels`];
  for (const l of missing) args.push("-f", `labels[]=${l}`);
  const res = run(args, cwd);
  if (res.status !== 0) {
    console.error(`${tag}: falha ao acrescentar label(s) ${missing.join(", ")}: ${res.stderr.trim() || `status ${res.status}`}`);
    return undefined;
  }
  let applied: string[] | null = null;
  try {
    applied = parseLabelNames(JSON.parse(res.stdout));
  } catch {
    applied = null;
  }
  if (!applied || missing.some((l) => !applied!.includes(l))) {
    console.error(`${tag}: label(s) ${missing.join(", ")} não confirmadas na resposta do GitHub.`);
    return undefined;
  }
  return routingLabelsKey(wanted);
}

/** `syncRoutingLabelsUnsafe` nunca derruba o alarme: `run` é injetável e um
 * `GhRunFn` que lança (fake, bug) vira warn, como qualquer outra falha. */
function syncRoutingLabels(
  issueNumber: number,
  finding: AlarmFinding,
  snapshot: { state?: string; labels?: string[]; body?: string } | null | undefined,
  cwd: string,
  run: GhRunFn,
): string | undefined {
  try {
    return syncRoutingLabelsUnsafe(issueNumber, finding, snapshot, cwd, run);
  } catch (err) {
    console.error(`[alarm-issues] #${issueNumber} (${finding.check}): erro ao sincronizar labels de roteamento: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * #17611 — `bloqueio-execucao` descreve o impedimento de UM episódio do alarme:
 * sai quando a issue fecha e não volta junto na reabertura. Os bloqueios que
 * atravessam episódios (`external-blocker`, `dependencia-aberta`, etc.) não
 * passam por aqui.
 */
const EPISODE_BLOCK_LABEL = "bloqueio-execucao";

/** Fail-soft: nunca lança nem muda o resultado do fechamento/reabertura. */
function removeEpisodeBlockLabel(issueNumber: number, cwd: string, run: GhRunFn): void {
  const warn = (why: string) =>
    console.error(`[alarm-issues] #${issueNumber}: label ${EPISODE_BLOCK_LABEL} não removida: ${why}`);
  try {
    const res = run(["api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${issueNumber}/labels/${EPISODE_BLOCK_LABEL}`], cwd);
    // 404 "Label does not exist" = a issue já não tinha a label.
    if (res.status !== 0 && !/label does not exist/i.test(`${res.stderr} ${res.stdout}`)) {
      warn(res.stderr.trim() || `status ${res.status}`);
    }
  } catch (err) {
    warn((err as Error).message);
  }
}

/** Fail-soft, como a remoção. */
function restoreEpisodeBlockLabel(issueNumber: number, cwd: string, run: GhRunFn): void {
  const warn = (why: string) =>
    console.error(`[alarm-issues] #${issueNumber}: label ${EPISODE_BLOCK_LABEL} não reposta: ${why}`);
  try {
    const res = run(
      ["api", "-X", "POST", `repos/{owner}/{repo}/issues/${issueNumber}/labels`, "-f", `labels[]=${EPISODE_BLOCK_LABEL}`],
      cwd,
    );
    if (res.status !== 0) warn(res.stderr.trim() || `status ${res.status}`);
  } catch (err) {
    warn((err as Error).message);
  }
}

/**
 * Na reabertura: remove a label aplicada ANTES do último fechamento (issue
 * fechada por fora deste módulo, que não passou por `closeAlarmIssueWithComment`).
 * Aplicada depois dele, é do episódio atual e fica. Sem conseguir ler os
 * eventos, não remove.
 */
function dropEndedEpisodeBlock(issueNumber: number, cwd: string, run: GhRunFn): void {
  const warn = (why: string) =>
    console.error(`[alarm-issues] #${issueNumber}: eventos não lidos, ${EPISODE_BLOCK_LABEL} não conferida: ${why}`);
  try {
    const res = run(
      [
        "api",
        `repos/{owner}/{repo}/issues/${issueNumber}/events`,
        "--paginate",
        "--jq",
        '.[] | [.event, .created_at, (.label.name // "")] | join("\\t")',
      ],
      cwd,
    );
    if (res.status !== 0) return warn(res.stderr.trim() || `status ${res.status}`);
    let labeledAt: string | null = null;
    let closedAt: string | null = null;
    // Os eventos vêm do mais antigo ao mais novo.
    for (const line of res.stdout.split("\n")) {
      const [event, at, label] = line.trim().split("\t");
      if (event === "closed") closedAt = at;
      else if (label === EPISODE_BLOCK_LABEL && event === "labeled") labeledAt = at;
      else if (label === EPISODE_BLOCK_LABEL && event === "unlabeled") labeledAt = null;
    }
    if (labeledAt && closedAt && labeledAt <= closedAt) removeEpisodeBlockLabel(issueNumber, cwd, run);
  } catch (err) {
    warn((err as Error).message);
  }
}

/**
 * Caminho comum de fechamento de issue de alarme: fecha com comentário e, só
 * se o fechamento deu certo, tira o bloqueio do episódio encerrado (#17611).
 */
export function closeAlarmIssueWithComment(
  issueNumber: number,
  comment: string,
  reason: "completed" | "not planned",
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): ReturnType<GhRunFn> {
  const masked = maskingGhRun(run);
  const res = masked(["issue", "close", String(issueNumber), "--comment", comment, "--reason", reason], cwd);
  if (res.status === 0) removeEpisodeBlockLabel(issueNumber, cwd, masked);
  return res;
}

/**
 * Reabre (#5978) uma issue de achado localizada `CLOSED` — via `gh issue
 * reopen --comment`, nunca silenciosamente tratada como "reused". Fail-soft
 * na mesma linha do resto do módulo: se `gh issue reopen` falhar, devolve
 * `action: "failed"` (NUNCA fabrica `issueNumber`/`url` de sucesso) pra que
 * `applyAlarmReconciliation` não avance o estado local como se a issue
 * estivesse reaberta quando na verdade continua fechada no GitHub — a
 * próxima execução tenta de novo.
 */
function reopenAlarmIssue(
  issueNumber: number,
  url: string,
  finding: AlarmFinding,
  cwd: string,
  run: GhRunFn,
): AlarmIssueResult {
  // #15404: o corpo da issue é o do achado que a ABRIU e nunca é reescrito.
  // Sem o achado atual no comentário, quem lê a reabertura vê o motivo
  // antigo (em #7478-#7481, a lacuna de 23/08-03/09) e diagnostica errado.
  const comment =
    `Achado voltou a reproduzir (fingerprint \`${publicAlarmFingerprint(finding.fingerprint)}\`) — ` +
    "reabrindo automaticamente em vez de tratar como registrado (#5978).\n\n" +
    `Achado atual (o corpo da issue pode ser de uma ocorrência anterior):\n\n${finding.body}`;
  const res = run(["issue", "reopen", String(issueNumber), "--comment", comment], cwd);
  if (res.status !== 0) {
    return {
      issueNumber: null,
      url: null,
      action: "failed",
      error: `gh issue reopen falhou pra #${issueNumber}: ${res.stderr.trim() || `status ${res.status}`}`,
    };
  }
  // #17611: achado que declara o bloqueio como SEU o quer no episódio novo (o
  // fechamento o tirou); os demais não herdam o do episódio encerrado.
  if (finding.labels?.includes(EPISODE_BLOCK_LABEL)) restoreEpisodeBlockLabel(issueNumber, cwd, run);
  else dropEndedEpisodeBlock(issueNumber, cwd, run);
  return { issueNumber, url, action: "reopened" };
}

/** #6798 — comenta o corpo ATUALIZADO do achado numa issue que segue aberta
 * (nunca fechada, nunca reaberta) porque `contentSignature` divergiu do
 * persistido. Fail-soft: `gh` falhando vira `action: "failed"`, estado NÃO
 * avança (próxima execução tenta de novo com o mesmo `contentSignature`
 * antigo persistido, mesma disciplina do resto do módulo). */
function commentAlarmIssueUpdated(
  issueNumber: number,
  url: string,
  finding: AlarmFinding,
  cwd: string,
  run: GhRunFn,
): AlarmIssueResult {
  const comment = `Achado atualizado (fingerprint \`${publicAlarmFingerprint(finding.fingerprint)}\`):\n\n${finding.body}`;
  const res = run(["issue", "comment", String(issueNumber), "--body", comment], cwd);
  if (res.status !== 0) {
    return {
      issueNumber: null,
      url: null,
      action: "failed",
      error: `gh issue comment falhou pra #${issueNumber}: ${res.stderr.trim() || `status ${res.status}`}`,
    };
  }
  return { issueNumber, url, action: "updated" };
}

/**
 * Garante que existe uma issue pro achado `finding` — reusa via `cachedEntry`
 * (fast path pra família `"evento"`, sem tocar rede; família `"estado"`
 * confirma o estado real via `fetchAlarmIssueState` antes de reusar, ver
 * #5989 abaixo) OU via busca por marcador (`findExistingAlarmIssue`,
 * fallback quando o cache não tem a entry) OU cria uma nova (com retry
 * fail-soft de label ausente — ver `createAlarmIssueWithLabelRetry`).
 * **NUNCA** fabrica `issueNumber`/`url` — se toda tentativa de `gh issue
 * create` falhar, devolve `action: "failed"` com `error` populado.
 *
 * **#5978 — issue localizada `CLOSED` nunca é "reused" silenciosamente.**
 * Achado #5978: `ensureAlarmIssue` tratava uma issue fechada (por auto-close
 * do próprio mecanismo, OU fechada manualmente e o achado voltou a
 * reproduzir) exatamente como uma aberta — o achado ficava "registrado" num
 * lugar que ninguém olha. Duas fontes de "está fechada" são checadas: (1)
 * `cachedEntry.closedAt` (o tracking local já sabe, porque foi este módulo
 * quem fechou via `closeAlarmIssue`), (2) `findExistingAlarmIssue(...).state`
 * (fallback por marcador — cobre fechamento manual/fora do tracking local).
 * Qualquer uma das duas dispara `reopenAlarmIssue` em vez do caminho de
 * reuse — a issue é reaberta + comentada, preservando o histórico do achado
 * (razão de existir do marcador), nunca uma issue nova duplicada.
 *
 * **#5989 — cache-hit com `closedAt: null` NÃO é garantia de "aberta".**
 * O #5978/#5982 cobriu as duas fontes acima, mas `cachedEntry.closedAt` só é
 * setado por `closeAlarmIssue` (auto-close DESTE módulo) — uma issue fechada
 * por fora dele (PR merge com `Closes #N`, fechamento manual sem o achado
 * ter reproduzido de novo antes) nunca passa por lá, então o cache nunca
 * aprende que ela fechou e `closedAt` fica `null` pra sempre mesmo com a
 * issue já `CLOSED` no GitHub — reproduzindo o bug original do #5978 pelo
 * caminho de cache-hit. O fix é escopado ao sub-caso `closedAt: null`: pra
 * achados de família `"estado"` (única família que se auto-fecha —
 * `"evento"` nunca fecha sozinha, sempre um humano, ver `AlarmFamily`) COM
 * `cachedEntry.closedAt` falsy, o cache-hit agora confirma o estado real via
 * `fetchAlarmIssueState` antes de decidir `"reused"` vs `"reopened"`. O
 * sub-caso `closedAt` truthy (setado pelo #5978/#5982) continua reabrindo
 * direto, sem essa confirmação — `cachedEntry.closedAt` deixa de ser,
 * sozinho, a fonte de verdade só no `null`; onde já está setado, segue
 * sendo (assimetria aceita: um `closedAt` truthy só existe se este módulo o
 * escreveu, então já é confiável por construção). Custo aceito: 1 chamada
 * `gh` extra por achado pendente com cache-hit `closedAt: null` de família
 * `"estado"` — preço de fechar o silêncio real que já causou 2 dias de
 * rampa Clarice parada (#5989). Família `"evento"` segue sem checagem
 * nenhuma no cache-hit (comportamento intocado, nunca reabre sozinha).
 *
 * **#6798 — `contentSignature` divergente vira comentário, nunca reuse
 * silencioso.** Auditoria da camada de alarmes mediu 15 issues abertas
 * simultâneas do MESMO check (`session-registry-safebackup`) porque o
 * design "1 finding por arquivo" não tinha teto — cada arquivo novo virava
 * issue nova, sem nunca consolidar. A correção estrutural
 * (`aggregateNoisyFindings`) faz o CHECK emitir 1 finding agregado com
 * fingerprint FIXO sempre que o volume passa do teto — mas um fingerprint
 * fixo, sozinho, faria a issue virar "reused" pra sempre depois da 1ª vez,
 * silenciando exatamente o "aconteceu de novo" que #6798 pede pra
 * preservar. Por isso: toda vez que o cache-hit chegaria a `"reused"`
 * (issue segue aberta, nada mudou de estado), se `finding.contentSignature`
 * está definido E diverge do `cachedEntry.contentSignature` persistido,
 * comenta com o corpo atualizado do achado (`commentAlarmIssueUpdated`) e
 * devolve `action: "updated"` em vez de `"reused"`. Achados sem
 * `contentSignature` (todo check pré-#6798) não mudam de comportamento —
 * a comparação nunca dispara pra `undefined`.
 */
export function ensureAlarmIssue(
  finding: AlarmFinding,
  cachedEntry:
    | { issueNumber: number; url: string; closedAt?: string | null; contentSignature?: string; routingLabels?: string }
    | undefined,
  cwd: string,
  rawRun: GhRunFn = defaultAlarmGhRun,
): AlarmIssueResult {
  const run = maskingGhRun(rawRun);
  if (cachedEntry) {
    if (cachedEntry.closedAt) {
      return reopenAlarmIssue(cachedEntry.issueNumber, cachedEntry.url, finding, cwd, run);
    }
    // #16179 — só consulta labels quando há roteamento a conferir E a
    // chave ainda não foi comprovada para esta issue.
    const wanted = routingLabelsFor(finding);
    const needsRouting = wanted.length > 0 && cachedEntry.routingLabels !== routingLabelsKey(wanted);
    let snapshot: ReturnType<typeof fetchAlarmIssueSnapshot> | undefined;
    if (finding.family === "estado") {
      let realState: "OPEN" | "CLOSED" | null;
      if (needsRouting) {
        // Uma leitura só serve ao estado (#5989) e ao roteamento (#16179).
        snapshot = fetchAlarmIssueSnapshot(cachedEntry.issueNumber, cwd, run);
        realState = snapshot?.state ?? fetchAlarmIssueState(cachedEntry.issueNumber, cwd, run);
      } else {
        realState = fetchAlarmIssueState(cachedEntry.issueNumber, cwd, run);
      }
      if (realState === "CLOSED") {
        return reopenAlarmIssue(cachedEntry.issueNumber, cachedEntry.url, finding, cwd, run);
      }
      // realState === "OPEN", ou null (gh falhou/indisponível) -> fail-soft,
      // nunca reabre às cegas sem confirmação POSITIVA de CLOSED.
    }
    const routingLabels = needsRouting
      ? syncRoutingLabels(cachedEntry.issueNumber, finding, snapshot, cwd, run)
      : cachedEntry.routingLabels;
    const extra = routingLabels !== undefined ? { routingLabels } : {};
    if (finding.contentSignature !== undefined && finding.contentSignature !== cachedEntry.contentSignature) {
      const upd = commentAlarmIssueUpdated(cachedEntry.issueNumber, cachedEntry.url, finding, cwd, run);
      return upd.action === "updated" ? { ...upd, ...extra } : upd;
    }
    return { issueNumber: cachedEntry.issueNumber, url: cachedEntry.url, action: "reused", ...extra };
  }

  const wantedRouting = routingLabelsFor(finding);
  const existing = findExistingAlarmIssue(
    finding.check,
    finding.fingerprint,
    cwd,
    rawRun,
    wantedRouting.length > 0,
    finding.legacyFingerprints,
    finding.openFingerprintPrefix,
  );
  if (existing) {
    if (existing.state === "CLOSED") {
      return reopenAlarmIssue(existing.issueNumber, existing.url, finding, cwd, run);
    }
    // Cache local perdido (1ª execução pós-clone) mas issue já achada por
    // marcador — sem `cachedEntry.contentSignature` pra comparar, então
    // nunca dispara "updated" por esse caminho (não é regressão: sem cache,
    // a única alternativa seria comparar contra o corpo já postado, custo
    // de rede que este fallback já evita por design, ver `findExistingAlarmIssue`).
    const routingLabels = syncRoutingLabels(existing.issueNumber, finding, existing, cwd, run);
    return {
      issueNumber: existing.issueNumber,
      url: existing.url,
      action: "reused",
      ...(routingLabels !== undefined ? { routingLabels } : {}),
    };
  }

  const priority = finding.priority ?? "P2";
  // #5553 — `ALARM_EVENT_LABEL` ANEXADA (nunca substitui `ALARM_LABEL`): a
  // issue de evento continua achável por `gh issue list --label alarm`, e
  // `classifyExecTrack` checa `alarm-evento` ANTES de tratar `alarm` como
  // "se auto-resolve" (ver docstring de `RESOLVED_BY_PROSE_LABELS` lá).
  const familyLabels = finding.family === "evento" ? [ALARM_EVENT_LABEL] : [];
  const labels = [...new Set([...(finding.labels ?? []), ALARM_LABEL, ...familyLabels, priority])];
  const marker = alarmFindingMarker(finding.check, finding.fingerprint);
  const body = `${finding.body}\n\n${marker}\n`;

  return createAlarmIssueWithLabelRetry(finding.title, body, labels, cwd, run);
}

/** Comenta "não reproduz mais" numa issue — `true` em sucesso, `false` se
 * `gh` falhar (caller não avança o streak nesse caso, fail-soft). */
export function commentAlarmIssueResolved(
  issueNumber: number,
  resolvedAt: Date,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): boolean {
  const body = `Não reproduz mais desde ${resolvedAt.toISOString()}.`;
  const res = maskingGhRun(run)(["issue", "comment", String(issueNumber), "--body", body], cwd);
  return res.status === 0;
}

/** Fecha a issue com um comentário explicando o motivo automático — `true`
 * em sucesso, `false` se `gh` falhar.
 *
 * `--reason "not planned"` (#6798, pré-requisito da regra de aposentadoria):
 * este auto-close nunca é uma correção real — é o alarme deixando de VER o
 * sintoma por N execuções consecutivas (`closeAfterRuns`), o que pode ser um
 * fix genuíno, mas pode igualmente ser o backup órfão sumindo por GC, o
 * journal saindo da janela, ou qualquer outra causa que não passou por PR
 * nenhum. Sem essa distinção o `stateReason` fica sempre `COMPLETED` — a
 * auditoria do #6798 precisou cruzar 117 issues de alarme com PRs mergeados
 * à mão porque o estado do GitHub sozinho não separa "corrigido" de "jogado
 * fora". `gh issue close` aceita `{completed|not planned|duplicate}`; uma
 * issue fechada de verdade por `Closes #NNNN` num PR mergeado continua
 * `COMPLETED` (esse caminho não passa por esta função) — só o auto-close
 * MECÂNICO deste módulo vira `not_planned`. */
export function closeAlarmIssue(
  issueNumber: number,
  closeAfterRuns: number,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): boolean {
  const comment = `Fechada automaticamente: achado não reproduz há ${closeAfterRuns} execuções consecutivas.`;
  return closeAlarmIssueWithComment(issueNumber, comment, "not planned", cwd, run).status === 0;
}

// ─── Fechamento de issues superadas — alarmes de fingerprint-de-conjunto ────
//
// #10062 itens 3 e 5. Alarmes que chamam `notifyEditor` direto (sem
// `applyAlarmReconciliation`) e derivam o fingerprint do CONJUNTO de achados
// (`on-hold-vencimento-alarm.ts`, `route-marker-staleness-alarm.ts`,
// `check-acquisition-health.ts`) nunca fechavam a própria issue: o caminho
// "nenhum achado" dava `return` antes de qualquer `gh`, e um conjunto novo
// abria issue nova sem tocar a anterior. Achado ao vivo: #9555 ficou 6 dias
// aberta depois de todas as on-hold terem `Vencimento:` (fechada à mão em
// 12/10); #10034 só abria. Sem estado local de propósito — a fonte é o
// próprio GitHub (issues abertas com a label `alarm` cujo marcador é deste
// check), então também limpa issues anteriores a esta mudança.

/** Pura — fingerprint embutido num corpo de issue pelo marcador deste
 * `check` (`null` se o corpo não carrega marcador deste check). Match
 * exato do prefixo `check:` — `foo` nunca casa o marcador de `foo-bar`. */
export function extractAlarmFingerprintForCheck(body: string, check: string): string | null {
  const prefix = `<!-- alarm-finding: ${check}:`;
  const start = body.indexOf(prefix);
  if (start === -1) return null;
  const rest = body.slice(start + prefix.length);
  const end = rest.indexOf(" -->");
  if (end === -1) return null;
  return rest.slice(0, end);
}

export interface CloseSupersededResult {
  /** Issues fechadas nesta chamada. */
  closed: number[];
  /** Issues que deveriam fechar mas o `gh issue close` falhou (retry na
   * próxima execução — nada é persistido). */
  failed: number[];
  /** `false` quando a listagem via `gh` falhou — nada foi avaliado. */
  listed: boolean;
}

/**
 * Issues de alarme ABERTAS deste `check`, com o fingerprint do marcador e o
 * corpo. `null` = a listagem falhou (nunca confundir com "nenhuma aberta").
 */
export function listOpenAlarmIssuesForCheck(
  check: string,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): { number: number; fingerprint: string; body: string }[] | null {
  const res = run(
    ["issue", "list", "--label", ALARM_LABEL, "--state", "open", "--json", "number,body", "--limit", "200"],
    cwd,
  );
  if (res.status !== 0) return null;
  let issues: { number: number; body?: string | null }[];
  try {
    issues = JSON.parse(res.stdout) as { number: number; body?: string | null }[];
    if (!Array.isArray(issues)) return null;
  } catch {
    return null;
  }
  const out: { number: number; fingerprint: string; body: string }[] = [];
  for (const issue of issues) {
    const body = issue.body ?? "";
    const fingerprint = extractAlarmFingerprintForCheck(body, maskEmailsForPublic(check));
    if (fingerprint !== null) out.push({ number: issue.number, fingerprint, body });
  }
  return out;
}

/**
 * Fecha toda issue ABERTA deste `check` que não é a atual: com
 * `currentIssueNumber`, todas menos ela; sem, as de fingerprint diferente do
 * `currentFingerprint` (`null` = nenhum achado nesta execução → fecha
 * todas). O conjunto de achados mudou ou zerou: a issue antiga descreve um
 * estado que não existe mais. Fail-soft: falha de listagem/fechamento
 * nunca lança, só volta no resultado.
 *
 * Só para alarmes cujo fingerprint é derivado deterministicamente de dado
 * reavaliado por inteiro a cada execução (nenhum ruído de leitura que faça
 * o achado "piscar") — por isso fecha na 1ª execução em que não reproduz,
 * sem streak.
 *
 * ATENÇÃO: passar `currentIssueNumber` fecha TODAS as outras issues abertas
 * do mesmo `check`. Alarme que abre uma issue por achado não deve passá-lo.
 */
export function closeSupersededAlarmIssues(
  check: string,
  currentFingerprint: string | null,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
  /** Issue que descreve o estado atual — citada no comentário de fechamento. */
  currentIssueNumber?: number | null,
): CloseSupersededResult {
  const open = listOpenAlarmIssuesForCheck(check, cwd, run);
  if (open === null) return { closed: [], failed: [], listed: false };
  const closed: number[] = [];
  const failed: number[] = [];
  for (const issue of open) {
    const fp = issue.fingerprint;
    const sameSet =
      currentFingerprint !== null && (fp === currentFingerprint || fp === publicAlarmFingerprint(currentFingerprint));
    // #16399: sabendo qual é a atual, só ela fica — duplicata de mesmo
    // fingerprint também fecha. Sem o número, o fingerprint é o que a protege.
    if (currentIssueNumber ? issue.number === currentIssueNumber : sameSet) continue;
    const where = currentIssueNumber ? `na #${currentIssueNumber}` : "em outra issue deste alarme";
    const comment =
      currentFingerprint === null
        ? "Fechada automaticamente: o alarme rodou e não encontrou nenhum achado (#10062)."
        : sameSet
          ? `Fechada automaticamente: duplicada — o mesmo conjunto de achados está ${where} (#16399).`
          : `Fechada automaticamente: o conjunto de achados mudou — o estado atual está ${where} (#10062).`;
    const closeRes = closeAlarmIssueWithComment(issue.number, comment, "not planned", cwd, run);
    (closeRes.status === 0 ? closed : failed).push(issue.number);
  }
  return { closed, failed, listed: true };
}

// ─── Reconciliação (plan = puro, apply = I/O) ───────────────────────────────

export type AlarmReconcileAction =
  | { kind: "ensure"; finding: AlarmFinding }
  | { kind: "comment_resolved"; key: string; issueNumber: number }
  | { kind: "advance_streak"; key: string }
  | { kind: "close"; key: string; issueNumber: number };

/**
 * Pura (#16358) — renomeia a entry de estado gravada com uma chave antiga
 * (`legacyFingerprints`) para a chave atual do achado, para a troca de chave
 * não ser lida como "um achado sumiu e outro nasceu".
 */
export function migrateLegacyStateKeys(pending: readonly AlarmFinding[], state: AlarmIssuesState): AlarmIssuesState {
  let out = state;
  for (const f of pending) {
    const key = alarmIssueStateKey(f.check, f.fingerprint);
    if (out[key]) continue;
    for (const legacy of f.legacyFingerprints ?? []) {
      const legacyKey = alarmIssueStateKey(f.check, legacy);
      const entry = out[legacyKey];
      if (!entry) continue;
      const { [legacyKey]: _old, ...rest } = out;
      out = { ...rest, [key]: entry };
      break;
    }
  }
  return out;
}

/**
 * Pura — decide as ações necessárias pra reconciliar `pending` (achados
 * DESTA execução) contra `state` (achados rastreados de execuções
 * anteriores):
 *
 *   - todo achado em `pending` ganha uma ação `ensure` (cria ou reusa).
 *   - todo achado em `state` que NÃO está em `pending` e ainda não foi
 *     fechado (`closedAt === null`) teve o streak de ausência incrementado
 *     hipoteticamente: na 1ª ausência (streak chega a 1) vira
 *     `comment_resolved`; ao atingir `closeAfterRuns` vira `close`; entre os
 *     dois (streak > 1 e < closeAfterRuns) vira `advance_streak` — sem I/O,
 *     só avança o contador em `state`, senão `missingStreak` nunca passaria
 *     de 1 e `closeAfterRuns > 2` nunca fecharia nada (#5172: `apply` só
 *     escrevia `missingStreak` dentro dos ramos `comment_resolved`/`close`,
 *     então o meio da faixa ficava sem NENHUMA ação e o streak persistido
 *     travava pra sempre em 1, fazendo `nextStreak` recalcular 2 do zero a
 *     cada execução seguinte).
 *
 * `allowlist` (#5364, default `[]`) remove TODA ação sobre um fingerprint
 * aceito como limitação permanente — nem `ensure` do lado `pending` (nunca
 * cria/reabre issue pra ele), nem `comment_resolved`/`advance_streak`/
 * `close` do lado `state` (uma entry já existente pra esse fingerprint fica
 * congelada, tratada como fora do escopo de reconciliação a partir daqui).
 *
 * **#5553 — achado de família `"evento"` nunca entra no ramo `state` acima.**
 * Pra um achado `"estado"`, sumir de `pending` significa "a condição voltou
 * a ficar ok" — o streak de ausência é o sinal CORRETO de resolução. Pra
 * `"evento"`, sumir de `pending` só significa "o script parou de reavaliar
 * este ID específico" (ex: `markEvaluated` em `clarice-guardrail-alarm.ts`
 * nunca reavalia a MESMA campanha) — não que alguém tenha corrigido nada.
 * Sem esta exceção, o mesmo mecanismo de streak comenta "não reproduz mais"
 * e fecha a issue automaticamente com o achado real intocado (#5525: o
 * guardrail furado da campanha 146 nunca teve fix nem investigação — só
 * "parou de aparecer" porque a campanha já foi avaliada). Uma entry
 * `"evento"` fica CONGELADA (mesmo tratamento da allowlist acima) até um
 * humano fechar a issue manualmente — nunca por streak.
 *
 * `isAbsenceUnmeasured` (#10520, default nunca) — chave de estado cujo sinal
 * NÃO foi medido nesta execução (API em erro, sonda inconclusiva). Ausência
 * de achado aí não é evidência de resolução: a entry fica congelada (sem
 * comentário, sem avançar streak, sem fechar) até o sinal voltar a medir.
 */
export function planAlarmReconciliation(
  pending: readonly AlarmFinding[],
  state: AlarmIssuesState,
  closeAfterRuns: number,
  allowlist: AlarmAllowlist = [],
  isAbsenceUnmeasured: (key: string) => boolean = () => false,
): AlarmReconcileAction[] {
  const actions: AlarmReconcileAction[] = [];
  const activePending = pending.filter((f) => !isAllowlisted(f.check, f.fingerprint, allowlist));
  const pendingKeys = new Set(activePending.map((f) => alarmIssueStateKey(f.check, f.fingerprint)));
  const allowlistedKeys = new Set(allowlist.map((e) => alarmIssueStateKey(e.check, e.fingerprint)));

  for (const finding of activePending) {
    actions.push({ kind: "ensure", finding });
  }

  for (const [key, entry] of Object.entries(migrateLegacyStateKeys(activePending, state))) {
    if (allowlistedKeys.has(key)) continue;
    if (pendingKeys.has(key)) continue;
    if (entry.closedAt) continue;
    // #5553 — entries sem `family` persistida (state.json pré-#5553) tratam
    // como "estado", preservando o comportamento de auto-close de antes.
    if ((entry.family ?? "estado") === "evento") continue;
    if (isAbsenceUnmeasured(key)) continue;
    const nextStreak = entry.missingStreak + 1;
    if (nextStreak >= closeAfterRuns) {
      actions.push({ kind: "close", key, issueNumber: entry.issueNumber });
    } else if (nextStreak === 1) {
      actions.push({ kind: "comment_resolved", key, issueNumber: entry.issueNumber });
    } else {
      actions.push({ kind: "advance_streak", key });
    }
  }

  return actions;
}

/**
 * #10522 — chaves que `planAlarmReconciliation` congela NESTA execução por
 * `isAbsenceUnmeasured` (aberta, família `estado`, fora de `pending` e da
 * allowlist, sinal não medido). O congelamento é silencioso por desenho (não
 * comenta nem fecha) e pode durar indefinidamente — host inalcançável, token
 * ausente. O caller loga cada chave para que fique visível no log da task.
 * Mesmas condições do laço de `planAlarmReconciliation`, na mesma ordem.
 */
export function listFrozenUnmeasuredKeys(
  pending: readonly AlarmFinding[],
  state: AlarmIssuesState,
  isAbsenceUnmeasured: (key: string) => boolean,
  allowlist: AlarmAllowlist = [],
): { key: string; issueNumber: number }[] {
  const activePending = pending.filter((f) => !isAllowlisted(f.check, f.fingerprint, allowlist));
  const pendingKeys = new Set(activePending.map((f) => alarmIssueStateKey(f.check, f.fingerprint)));
  const allowlistedKeys = new Set(allowlist.map((e) => alarmIssueStateKey(e.check, e.fingerprint)));
  const frozen: { key: string; issueNumber: number }[] = [];
  for (const [key, entry] of Object.entries(state)) {
    if (allowlistedKeys.has(key) || pendingKeys.has(key) || entry.closedAt) continue;
    if ((entry.family ?? "estado") === "evento") continue;
    if (isAbsenceUnmeasured(key)) frozen.push({ key, issueNumber: entry.issueNumber });
  }
  return frozen;
}

export interface AlarmFindingOutcome extends AlarmIssueResult {
  check: string;
  fingerprint: string;
}

export interface ApplyAlarmReconciliationOptions {
  cwd: string;
  closeAfterRuns: number;
  run?: GhRunFn;
  now?: Date;
  /** #5364 — achados aceitos como limitação permanente; default `[]`
   * (comportamento inalterado quando o caller não passa nada). */
  allowlist?: AlarmAllowlist;
  /** #10520 — repassado a `planAlarmReconciliation`; default nunca. */
  isAbsenceUnmeasured?: (key: string) => boolean;
}

export interface ApplyAlarmReconciliationResult {
  nextState: AlarmIssuesState;
  /** Um outcome por achado PENDENTE desta execução (pra o e-mail citar a
   * issue) — resolved/closed não entram aqui (não são achados pendentes). */
  findingOutcomes: AlarmFindingOutcome[];
}

/**
 * Aplica `planAlarmReconciliation` — faz o I/O (via `run`) e devolve o
 * próximo estado + outcome por achado pendente. Fail-soft (#5112 item 6):
 * uma falha de `ensure` deixa a entry de estado daquele achado como estava
 * (sem entry nenhuma se nunca existiu) — nunca avança como se tivesse sido
 * tratado. Falha de `comment`/`close` também não avança o streak daquele
 * achado (retry na próxima execução).
 */
export function applyAlarmReconciliation(
  pending: readonly AlarmFinding[],
  state: AlarmIssuesState,
  opts: ApplyAlarmReconciliationOptions,
): ApplyAlarmReconciliationResult {
  const run = opts.run ?? defaultAlarmGhRun;
  const now = opts.now ?? new Date();
  const allowlist = opts.allowlist ?? [];
  const migrated = migrateLegacyStateKeys(pending, state);
  const nextState: AlarmIssuesState = { ...migrated };
  const findingOutcomes: AlarmFindingOutcome[] = [];

  const actions = planAlarmReconciliation(pending, migrated, opts.closeAfterRuns, allowlist, opts.isAbsenceUnmeasured);

  for (const action of actions) {
    if (action.kind === "ensure") {
      const key = alarmIssueStateKey(action.finding.check, action.finding.fingerprint);
      const cachedEntry = migrated[key];
      const result = ensureAlarmIssue(
        action.finding,
        cachedEntry
          ? {
              issueNumber: cachedEntry.issueNumber,
              url: cachedEntry.url,
              closedAt: cachedEntry.closedAt,
              contentSignature: cachedEntry.contentSignature,
              routingLabels: cachedEntry.routingLabels,
            }
          : undefined,
        opts.cwd,
        run,
      );
      findingOutcomes.push({ check: action.finding.check, fingerprint: action.finding.fingerprint, ...result });

      if (result.action === "failed") {
        // Fail-soft: NÃO avança o estado (cursor não marca como tratado).
        continue;
      }
      nextState[key] = {
        issueNumber: result.issueNumber!,
        url: result.url!,
        missingStreak: 0,
        // Reativa o tracking (closedAt: null) mesmo se a entry anterior
        // estava fechada — o achado reapareceu, então voltou a ser
        // pendente do ponto de vista do tracking local. #5978: a issue no
        // GitHub também é reaberta nesse caso (`ensureAlarmIssue` dispara
        // `reopenAlarmIssue` quando `cachedEntry.closedAt` está setado) —
        // aqui só refletimos o resultado; `result.action` já veio
        // "reopened" (ou "failed", que nunca chega aqui, ver acima).
        closedAt: null,
        // #5553 — sempre estampa a família ATUAL do finding, mesmo em
        // reused/cache-hit: se o script chamador algum dia reclassificar o
        // achado, o `state.json` se auto-corrige no próximo `ensure`.
        family: action.finding.family,
        // #6798 — idem pra `contentSignature`: sempre a do finding DESTA
        // execução (inclusive `undefined` pra check que não declara),
        // nunca a antiga do `cachedEntry` — é essa atualização que faz a
        // PRÓXIMA execução comparar contra o valor certo.
        contentSignature: action.finding.contentSignature,
        // #16179 — só persiste quando comprovada nesta execução; reaberta/criada
        // (`undefined`) volta a conferir na próxima.
        ...(result.routingLabels !== undefined ? { routingLabels: result.routingLabels } : {}),
      };
    } else if (action.kind === "comment_resolved") {
      const ok = commentAlarmIssueResolved(action.issueNumber, now, opts.cwd, run);
      if (ok) {
        const entry = nextState[action.key]!;
        nextState[action.key] = { ...entry, missingStreak: entry.missingStreak + 1 };
      }
    } else if (action.kind === "advance_streak") {
      // Sem I/O — só avança o contador local (#5172). Nada pra falhar aqui,
      // então sempre aplica (diferente de comment/close, que só avançam o
      // streak se o `gh` correspondente teve sucesso).
      const entry = nextState[action.key]!;
      nextState[action.key] = { ...entry, missingStreak: entry.missingStreak + 1 };
    } else if (action.kind === "close") {
      const ok = closeAlarmIssue(action.issueNumber, opts.closeAfterRuns, opts.cwd, run);
      if (ok) {
        const entry = nextState[action.key]!;
        nextState[action.key] = { ...entry, missingStreak: entry.missingStreak + 1, closedAt: now.toISOString() };
      }
    }
  }

  return { nextState, findingOutcomes };
}
