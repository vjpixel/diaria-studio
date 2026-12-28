/**
 * apoios-diff-alarm.ts (#4485 item 2)
 *
 * Lógica PURA (sem I/O) do alarme diário de diff pendente do sync de
 * `apoio_nivel` — mesmo molde de `scripts/lib/cursos-error-alarm.ts` /
 * `scripts/lib/clarice-guardrail-alarm.ts`: calcula um fingerprint estável
 * do diff atual, compara contra o último alarme já disparado (idempotência —
 * nunca realarma o MESMO diff 2x enquanto o editor não age), monta o corpo
 * do e-mail. O script `scripts/apoios-diff-alarm.ts` é quem faz o I/O (roda
 * o MESMO cálculo de diff do dry-run de `sync-apoio-nivel-kit.ts`, envia
 * e-mail via Gmail) e usa este módulo pra decidir SE/O-QUE alarmar.
 *
 * Contexto (#4485 item 2, corpo da issue): `/diaria-apoios-sync` é invocação
 * manual — sem nenhuma automação, `apoio_nivel` só fica correto enquanto
 * alguém lembrar de rodar. Opção (a) da issue (recomendada): task agendada
 * que roda só o DRY-RUN e alarma quando há diff, sem `--push` automático — o
 * push continua com gate humano (desenho atual preservado).
 *
 * ─── Idempotência: RE-ARMA quando o diff desaparece ────────────────────────
 *
 * Diferente do cursor de contadores CUMULATIVOS de `cursos-error-alarm.ts`
 * (que só cresce), um diff de sync pode aparecer, ser resolvido (editor
 * rodou `--push`) e reaparecer depois com o MESMO shape (raro, mas possível —
 * alguém cancela e re-assina no mesmo nível). Por isso o cursor
 * (`lastAlarmedFingerprint`) é resetado pro caller sempre que
 * `hasPendingDiff() === false` (diff limpo) — a próxima vez que aquele MESMO
 * diff reaparecer, alarma de novo. Enquanto o diff persistir (editor ainda
 * não agiu), o mesmo fingerprint não gera um novo e-mail a cada rodada diária
 * — só quando o CONTEÚDO do diff muda (alguém novo entrou, outro saiu) ou
 * depois de ele ter sido resolvido e reaparecer.
 */

import { maskEmail, maskEmailForIssue, privateHmac } from "./shared/email-mask.ts";

export interface DiffAlarmEntrySummary {
  email: string;
  contactName: string;
  fromLevel: string | null;
  toLevel: string | null;
}

export interface DiffAlarmInput {
  toApply: DiffAlarmEntrySummary[];
  toRemove: DiffAlarmEntrySummary[];
}

/** Pure: há diff pendente que exigiria uma ação de `--push`? Ignora
 * `skippedUnresolved`/`notSubscribed` de propósito — nenhum dos dois
 * é resolvido por um `--push` (são "sem dado" / "sem vínculo"), então não
 * contam como "trabalho pendente" pra este alarme. */
export function hasPendingDiff(input: DiffAlarmInput): boolean {
  return input.toApply.length > 0 || input.toRemove.length > 0;
}

/** Pure: o conjunto ordenado do diff em texto claro — a chave usada até a
 * #16358. Contém e-mail: só serve para alimentar o HMAC e para reconhecer
 * estado/issue antigos; nunca vai a texto publicado. */
export function computeLegacyDiffFingerprint(input: DiffAlarmInput): string {
  const key = (prefix: "+" | "-", e: DiffAlarmEntrySummary): string =>
    `${prefix}${e.email}:${e.fromLevel ?? "-"}>${e.toLevel ?? "-"}`;
  const applyKeys = input.toApply.map((e) => key("+", e)).sort();
  const removeKeys = input.toRemove.map((e) => key("-", e)).sort();
  return [...applyKeys, ...removeKeys].join("|");
}

/** Pure: chave sem identidade (só as transições de nível) — usada quando o
 * ambiente não tem o segredo do HMAC. */
export function computeAnonymousDiffFingerprint(input: DiffAlarmInput): string {
  const key = (kind: "add" | "rm", e: DiffAlarmEntrySummary): string =>
    `${kind}:${e.fromLevel ?? "nenhum"}~${e.toLevel ?? "nenhum"}`;
  return `sem-chave:${[...input.toApply.map((e) => key("add", e)), ...input.toRemove.map((e) => key("rm", e))].sort().join(",")}`;
}

/** Pure (dado `env`): fingerprint estável (determinístico, independente da
 * ordem de chegada) do diff pendente — usado pra idempotência. HMAC-SHA256 do
 * conjunto ordenado (#16358); sem o segredo, chave sem identidade. */
export function computeDiffFingerprint(input: DiffAlarmInput, env: NodeJS.ProcessEnv = process.env): string {
  return (
    privateHmac("apoios-diff", computeLegacyDiffFingerprint(input), env) ?? computeAnonymousDiffFingerprint(input)
  );
}

export { maskEmailForIssue };

export interface ApoiosDiffAlarmState {
  /** Fingerprint do diff já alarmado (ou `null` — sem diff pendente
   * conhecido, "re-armado"). */
  lastAlarmedFingerprint: string | null;
  /** ISO — só pra REPORTAR ("desde X"), não participa da idempotência. */
  lastCheckedAt: string | null;
  /** Última contagem aceita; ausente em estados anteriores ao #16081. */
  lastKitSubscriberCount?: number;
}

export function emptyApoiosDiffAlarmState(): ApoiosDiffAlarmState {
  return { lastAlarmedFingerprint: null, lastCheckedAt: null };
}

/** Pura: avança o cursor — `fingerprint: null` quando o diff está limpo
 * nesta checagem (re-arma pra próxima ocorrência). */
export function advanceState(fingerprint: string | null, now: Date): ApoiosDiffAlarmState {
  return { lastAlarmedFingerprint: fingerprint, lastCheckedAt: now.toISOString() };
}

/**
 * Pure: `true` quando há diff pendente E o fingerprint é diferente do último
 * já alarmado (diff novo, diff mudou de shape, ou diff reapareceu depois de
 * ter sido resolvido — ver docstring do módulo).
 */
export function shouldAlarm(state: ApoiosDiffAlarmState, input: DiffAlarmInput): boolean {
  if (!hasPendingDiff(input)) return false;
  return computeDiffFingerprint(input) !== state.lastAlarmedFingerprint;
}

/** Self-review finding 5 do PR #4503: o alarme diário calcula `toRemove` sem
 * checar os 2 guards que um `--push` real (`sync-apoio-nivel-kit.ts`)
 * aplicaria — `shouldBlockRemovals` (dados parciais/`sem_dados`) e
 * `evaluateBlastRadiusGuard` (>30% de remoções). Sem isso, o e-mail pode
 * relatar N remoções "pendentes" que na prática seriam recusadas. Avaliado
 * SEM os escape hatches (`--allow-partial`/`--force-blast-radius`) — o pior
 * caso informativo, já que este script nunca sabe se o editor vai usá-los. */
export interface DiffAlarmGuardWarnings {
  /** `shouldBlockRemovals(dataError, diff, allowPartial: false)` — `true`
   * quando um `--push` sem `--allow-partial` recusaria TODAS as remoções
   * calculadas hoje (dados parciais/`sem_dados`). */
  partialDataBlocksRemovals: boolean;
  /** `evaluateBlastRadiusGuard(...).blocked` sem `--force-blast-radius` —
   * `true` quando o `--push` inteiro (adições E remoções) seria recusado por
   * magnitude. */
  blastRadiusBlocked: boolean;
  /** `evaluateBlastRadiusGuard(...).ratio * 100`, arredondado a 1 casa — só
   * informativo, usado no texto quando `blastRadiusBlocked`. */
  blastRadiusRatioPct: number;
}

/** Pure: monta assunto + corpo do e-mail de alarme — texto puro (mesmo
 * padrão de `scripts/lib/gmail-send.ts`, sem HTML). `guardWarnings` é
 * opcional (#4503 finding 5) — quando omitido, o corpo não menciona os
 * guards (mesmo texto de antes, back-compat com chamadas existentes).
 * `issueRef` (#5339, opcional) — `{issueNumber, url, action, error}` de
 * `scripts/lib/alarm-issues.ts` pro diff INTEIRO (não por entry — ver
 * docstring de `maskEmailForIssue` no script pro porquê deste alarme criar
 * 1 issue por RODADA de diff, não 1 por e-mail de assinante). O corpo deste
 * e-mail (canal privado, Gmail do editor) continua citando os e-mails
 * COMPLETOS de sempre — só o corpo da ISSUE (`toApoiosDiffAlarmFinding` no
 * script) mascara. `undefined` omite a citação sem quebrar nada. */
export function buildApoiosDiffAlarmEmail(
  input: DiffAlarmInput,
  guardWarnings?: DiffAlarmGuardWarnings,
  issueRef?: { issueNumber: number | null; url: string | null; action: string; error?: string },
): { subject: string; body: string } {
  const subject = `[diar.ia.br] apoio_nivel: ${input.toApply.length} adição(ões)/troca(s), ${input.toRemove.length} remoção(ões) pendente(s)`;

  const lines: string[] = [
    "O dry-run diário de /diaria-apoios-sync encontrou diff pendente entre",
    "apoia.se e o custom field apoio_nivel no Kit.",
    "",
  ];

  if (input.toApply.length > 0) {
    lines.push(`Adições/trocas de nível (${input.toApply.length}):`);
    for (const e of input.toApply) {
      lines.push(`  + ${e.email} (${e.contactName}): ${e.fromLevel ?? "(nenhum)"} -> ${e.toLevel}`);
    }
    lines.push("");
  }

  if (input.toRemove.length > 0) {
    lines.push(`Remoções (${input.toRemove.length}):`);
    for (const e of input.toRemove) {
      lines.push(`  - ${e.email} (${e.contactName}): ${e.fromLevel} -> (nenhum)`);
    }
    if (guardWarnings?.partialDataBlocksRemovals) {
      lines.push(
        "  aviso: dados parciais hoje bloqueariam estas remoções num --push real " +
          "(sem --allow-partial) — ver shouldBlockRemovals no dry-run.",
      );
    }
    if (guardWarnings?.blastRadiusBlocked) {
      lines.push(
        `  aviso: guard de blast radius bloquearia o --push inteiro ` +
          `(${guardWarnings.blastRadiusRatioPct}% > 30%, sem --force-blast-radius).`,
      );
    }
    lines.push("");
  }

  lines.push(
    "Rode /diaria-apoios-sync: revisa o diff, grava o nível e atualiza as tags de",
    "audiência, que o --push direto de sync-apoio-nivel-kit.ts não atualiza.",
    "",
    "Este alarme NUNCA aplica --push sozinho — só avisa que há diff pendente.",
  );

  if (issueRef) {
    lines.push(
      "",
      issueRef.action === "failed"
        ? `Issue: falha ao criar/reusar (${issueRef.error})`
        : `Issue: #${issueRef.issueNumber} (${issueRef.url})`,
    );
  }

  return { subject, body: lines.join("\n") };
}

// ─── Apoiador pago sem assinante ativo (#16067 item 2) ──────────────────────
//
// `diff.notSubscribed` de `diffApoioTags`: contato do apoia.se cujos e-mails
// não casam por e-mail exato com nenhum assinante ATIVO do Kit. Nenhum
// `--push` resolve (o editor precisa ligar o endereço certo ao contato), então
// fica fora de `hasPendingDiff` e ganha um alarme PRÓPRIO, com fingerprint e
// issue separados. Só entra quem tem nível de apoio (`level !== null`): contato
// sem nível (carência esgotada) sem assinante não perde recompensa nenhuma.
// Sem dado pessoal: a issue (repo público) leva contagem e `contactId` (id do
// contato no apoia.se); o nome vai só no e-mail (canal privado).

export interface NotSubscribedAlarmEntry {
  contactId: string;
  contactName: string;
  level: string;
  /** Quantos candidatos heurísticos o dry-run achou (0 = nenhum confiável). */
  candidateCount: number;
  /** #16067 item 3: assinantes ativos da mesma caixa com `+`. O endereço já
   * chega mascarado: o completo não entra no alarme. Só sugestão. */
  plusAlias?: Array<{ subscriptionId: string; maskedEmail: string }>;
}

/** Pure: reduz `diff.notSubscribed` aos apoiadores COM nível (os que perdem
 * recompensa). Tipo estrutural, para não importar `apoio-nivel-sync.ts`
 * (que já importa este módulo). */
export function summarizeNotSubscribed(
  unmatched: ReadonlyArray<{
    contactId: string;
    contactName: string;
    level: string | null;
    candidates: ReadonlyArray<{ reason: string; subscriptionId: string; email: string }>;
  }>,
): NotSubscribedAlarmEntry[] {
  const out: NotSubscribedAlarmEntry[] = [];
  for (const u of unmatched) {
    if (u.level === null) continue;
    out.push({
      contactId: u.contactId,
      contactName: u.contactName,
      level: u.level,
      candidateCount: u.candidates.length,
      plusAlias: u.candidates
        .filter((c) => c.reason === "plus-alias")
        .map((c) => ({ subscriptionId: c.subscriptionId, maskedEmail: maskEmail(c.email) })),
    });
  }
  return out;
}

/** Pure: fingerprint estável (ordem independente) — só os ids, então trocar o
 * nível ou o nome do mesmo contato não realarma. */
export function computeNotSubscribedFingerprint(entries: readonly NotSubscribedAlarmEntry[]): string {
  return entries
    .map((e) => e.contactId)
    .sort()
    .join("|");
}

/** Pure: e-mail (canal privado) do alarme de apoiador sem assinante ativo. */
export function buildNotSubscribedAlarmEmail(
  entries: readonly NotSubscribedAlarmEntry[],
  issueRef?: { issueNumber: number | null; url: string | null; action: string; error?: string },
): { subject: string; body: string } {
  const subject = `[diar.ia.br] apoio_nivel: ${entries.length} apoiador(es) pago(s) sem assinante ativo no Kit`;
  const lines: string[] = [
    "Apoiador(es) com nível pago no apoia.se cujos e-mails não casam com nenhum",
    "assinante ATIVO do Kit. Sem assinante ativo o apoio_nivel não chega a ninguém e",
    "a pessoa fica fora das audiências de apoio (Retrospectiva, Manual de Bolso,",
    "Claude em Dia, voto do tema).",
    "",
  ];
  for (const e of entries) {
    const cand = e.candidateCount > 0 ? `${e.candidateCount} candidato(s) heurístico(s)` : "nenhum candidato heurístico";
    lines.push(`  - ${e.contactName || e.contactId} (contato ${e.contactId}, ${e.level}): ${cand}`);
    for (const s of e.plusAlias ?? []) {
      lines.push(`      sugestão (mesma caixa com "+"): assinante Kit ${s.subscriptionId} (${s.maskedEmail}), confirmar antes`);
    }
  }
  lines.push(
    "",
    "Para resolver: confirme com a pessoa o endereço que ela lê, adicione-o ao",
    "`emails` do contato (painel Apoios) e rode /diaria-apoios-sync --push. Os",
    "candidatos aparecem no stderr de `sync-apoio-nivel-kit.ts --show-emails` (dry-run).",
    "",
    "Este alarme NUNCA liga e-mails sozinho — só avisa.",
  );
  if (issueRef) {
    lines.push(
      "",
      issueRef.action === "failed"
        ? `Issue: falha ao criar/reusar (${issueRef.error})`
        : `Issue: #${issueRef.issueNumber} (${issueRef.url})`,
    );
  }
  return { subject, body: lines.join("\n") };
}
