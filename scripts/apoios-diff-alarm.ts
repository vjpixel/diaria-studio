#!/usr/bin/env node
/**
 * apoios-diff-alarm.ts (#4485 item 2)
 *
 * Task diária: computa o MESMO diff do dry-run de
 * `scripts/sync-apoio-nivel-kit.ts` (desejado × estado atual no Kit; migrado
 * da Beehiiv no #11225) — reusando `scripts/lib/apoio-nivel-sync.ts`, sem
 * reimplementar a lógica — e, se houver diff pendente (adições/trocas/remoções), envia um
 * e-mail de alarme ao editor via Gmail API. **NUNCA aplica `--push`** — o
 * gate humano de `/diaria-apoios-sync` (Passo 2) continua sendo a única
 * forma de gravar de verdade no Kit.
 *
 * Idempotente por FINGERPRINT do diff (`scripts/lib/apoios-diff-alarm.ts`) —
 * o mesmo diff pendente não gera um novo e-mail a cada rodada diária; só
 * quando o conteúdo muda ou depois de ter sido resolvido e reaparecer (ver
 * docstring do módulo pura).
 *
 * **Reconciliação de promessas pendentes (#4490 causa 4; extraída pra
 * `runApoioReconciliationCycle` no self-review consolidado do PR #4503):**
 * antes de computar o diff, roda a MESMA sequência de
 * `scripts/sync-apoio-nivel-kit.ts::main()` (`scripts/lib/apoio-reconciliation-cycle.ts`)
 * — drena Gmail, importa notificações de PAGAMENTO CONFIRMADO como contato
 * (achado crítico 1), e reconsulta `reconcilePendingPromises` pra cada
 * promessa pendente do store; se confirmar pagamento, promove a contato
 * ANTES do cálculo. Sem isso, esta task diária (a cadência PRETENDIDA pelo
 * #4485 item 2 — registro no Task Scheduler ainda PENDENTE do editor, #4506
 * item 6, ver CLAUDE.md) nunca fecharia o loop da causa 4 sozinha assim que
 * armada — só `/diaria-apoios-sync` rodado manualmente fazia essa
 * reconciliação. Idempotente via o store,
 * fail-soft pra tudo EXCETO `ApoiaSeAuthError` (achado crítico 2) — chave
 * apoia.se rejeitada aborta o alarme (loud, saída não-zero) em vez de
 * "seguindo sem ela".
 *
 * Uso:
 *   npx tsx scripts/apoios-diff-alarm.ts [--dry-run] [--to email@x.com] [--accept-kit-baseline]
 *
 *   --dry-run  computa o diff e avalia se alarmaria, mas NÃO envia e-mail
 *              nem avança o cursor de idempotência — inspeção sem efeito
 *              colateral (mesmo contrato de `cursos-error-alarm.ts`).
 *   --to       override do destinatário (default: resolveEditorEmail).
 *   --accept-kit-baseline  (#16086) aceita a base ativa atual do Kit como nova
 *              referência SÓ nesta execução, mesmo com queda >30%; loga o valor
 *              antigo e o novo. Não aceita leitura vazia/zero nem falha de leitura.
 *              Com --dry-run nada é gravado.
 *
 * Env: mesmas credenciais do `sync-apoio-nivel-kit.ts` dry-run
 * (Kit via `resolveKitConfig`, APOIA_SE_API_KEY/APOIA_SE_API_SECRET/APOIA_SE_CAMPAIGN)
 * + `~/.config/diaria/.credentials.json` com o scope `gmail.send` (mesmo requisito de
 * `clarice-guardrail-alarm.ts`/`cursos-error-alarm.ts`) + o junction `data/`
 * (Google Drive) pra `contacts.jsonl` e o cache apoia.se.
 *
 * Estado (idempotência): `data/apoios-diff-alarm-state.json`.
 */
import { createHash } from "node:crypto";
import { maskForLog, SHOW_EMAILS_FLAG } from "./lib/shared/email-mask.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import { readApoiaSeEnv, defaultCacheDir, competenceMonth } from "./lib/apoia-se.ts";
import { runApoioReconciliationCycle } from "./lib/apoio-reconciliation-cycle.ts";
import { loadApoioOverridesDetailed } from "./lib/apoio-overrides.ts";
import { buildApoiosData, readPastMonthSnapshots, type MonthSnapshot } from "./lib/apoios-data.ts";
import {
  resolveDesiredApoioLevels,
  computeAlarmDiffInput,
} from "./lib/apoio-nivel-sync.ts";
import { fetchCurrentKitState } from "./sync-apoio-nivel-kit.ts";
import { excludeEditorContacts, readEditorContactIdentity } from "./lib/apoio-gate-editor-emails.ts";
import {
  emptyApoiosDiffAlarmState,
  advanceState,
  hasPendingDiff,
  computeDiffFingerprint,
  computeAnonymousDiffFingerprint,
  computeLegacyDiffFingerprint,
  buildApoiosDiffAlarmEmail,
  maskEmailForIssue,
  summarizeNotSubscribed,
  computeNotSubscribedFingerprint,
  buildNotSubscribedAlarmEmail,
  type NotSubscribedAlarmEntry,
  type ApoiosDiffAlarmState,
  type DiffAlarmInput,
} from "./lib/apoios-diff-alarm.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmFindingOutcome,
  type AlarmIssuesState,
} from "./lib/alarm-issues.ts";
import { renovacoesVencendo, type RenovacaoVencendo } from "./lib/apoiador-credenciais.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "apoios-diff-alarm-state.json");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "apoios-diff-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[apoios-diff-alarm]";
/** #5339: task roda diária (09:45) — 2 execuções limpas consecutivas = 48h
 * sem diff pendente antes de fechar a issue automaticamente, mesmo valor de
 * `hub-drift-check.ts`/`robots-txt-drift-check.ts`/`home-meta-check.ts`
 * pra cadência diária. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

export function loadState(statePath: string = STATE_PATH): ApoiosDiffAlarmState {
  if (!existsSync(statePath)) return emptyApoiosDiffAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<ApoiosDiffAlarmState>;
    const fingerprint = typeof raw.lastAlarmedFingerprint === "string" || raw.lastAlarmedFingerprint === null ? raw.lastAlarmedFingerprint : null;
    const checkedAt = typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? raw.lastCheckedAt : null;
    const count = raw.lastKitSubscriberCount;
    return {
      lastAlarmedFingerprint: fingerprint ?? null,
      lastCheckedAt: checkedAt ?? null,
      ...(typeof count === "number" && Number.isSafeInteger(count) && count > 0
        ? { lastKitSubscriberCount: count } : {}),
    };
  } catch {
    return emptyApoiosDiffAlarmState();
  }
}

/** Comando exato citado na mensagem do guard e no doc (#16086). */
export const ACCEPT_KIT_BASELINE_COMMAND = "npx tsx scripts/apoios-diff-alarm.ts --accept-kit-baseline";

/** #16081: leitura suspeita aborta antes de diff, issues, e-mail ou cursor.
 * #16086: `acceptBaseline` (flag `--accept-kit-baseline`, só da execução em
 * que foi passada) dispensa APENAS a checagem de queda >30%. Leitura vazia ou
 * zero segue abortando, e `fetchState` que lança (falha ou leitura incompleta
 * do Kit, como o 0 ativos de `fetchCurrentKitState`) nunca chega aqui. A
 * referência nova só é gravada pelo `saveState` do fim do `main`, nunca aqui. */
export async function fetchValidatedKitState(
  fetchState: () => ReturnType<typeof fetchCurrentKitState>,
  previousCount?: number,
  opts: { acceptBaseline?: boolean; log?: (msg: string) => void } = {},
): ReturnType<typeof fetchCurrentKitState> {
  const current = await fetchState();
  if (current.length === 0) {
    throw new Error(
      `Leitura do Kit suspeita: 0 assinantes ativos (anterior: ${previousCount ?? "desconhecida"}); ` +
      "lista vazia — alarme abortado sem avançar estado. A flag --accept-kit-baseline não aceita leitura vazia.",
    );
  }
  if (previousCount !== undefined && current.length < previousCount * 0.7) {
    if (!opts.acceptBaseline) {
      throw new Error(
        `Leitura do Kit suspeita: ${current.length} assinantes ativos (anterior: ${previousCount}); ` +
        "queda acima de 30% — alarme abortado sem avançar estado. " +
        "Primeiro confirme no Kit que a queda é real (limpeza de inativos, não falha de leitura); " +
        `se for, aceite a nova base com: ${ACCEPT_KIT_BASELINE_COMMAND}`,
      );
    }
    (opts.log ?? console.error)(
      `${LOG_PREFIX} --accept-kit-baseline: base do Kit aceita como nova referência ` +
      `(anterior: ${previousCount}, nova: ${current.length}).`,
    );
  } else if (opts.acceptBaseline) {
    (opts.log ?? console.error)(
      `${LOG_PREFIX} --accept-kit-baseline: sem queda acima de 30% (anterior: ${previousCount ?? "desconhecida"}, ` +
      `atual: ${current.length}); a flag não era necessária e a referência avança normalmente.`,
    );
  }
  return current;
}

export { saveState };

// ─── Estado (dedup/reconciliação de ISSUE, #5339) ──────────────────────────
// Arquivo separado de STATE_PATH de propósito — mesmo racional dos outros
// alarmes deste lote: idempotência do E-MAIL (acima) e tracking de ISSUE
// são preocupações independentes.
// loadAlarmIssuesState/saveAlarmIssuesState: consolidados em
// scripts/lib/alarm-issues.ts (#7124) — importados abaixo.

/** Converte o diff pendente INTEIRO (não cada entry — `vjpixel/diaria-studio`
 * é repo PÚBLICO, e cada entry carrega o e-mail de um assinante/apoiador;
 * ver `maskEmailForIssue`) num único `AlarmFinding` (#5339). `check` fixo
 * ("apoios-diff") e `fingerprint` = `computeDiffFingerprint(input)`, a MESMA
 * fórmula que já alimenta a idempotência do e-mail — reaparece só quando o
 * conjunto de mudanças pendentes muda de shape, igual ao alarme por e-mail.
 * O corpo lista os e-mails MASCARADOS (`maskEmailForIssue`) — só o e-mail
 * (canal privado) mostra o e-mail completo. */
export function toAlarmFinding(input: DiffAlarmInput): AlarmFinding {
  const lines = [
    "Achado automático do alarme `Diaria-Apoios-Diff-Alarm`",
    "(`scripts/apoios-diff-alarm.ts`).",
    "",
    `Adições/trocas de nível pendentes: ${input.toApply.length}`,
    `Remoções pendentes: ${input.toRemove.length}`,
    "",
  ];
  if (input.toApply.length > 0) {
    lines.push("Adições/trocas (e-mail mascarado — detalhe completo só no e-mail de alarme):");
    for (const e of input.toApply) {
      lines.push(`  + ${maskEmailForIssue(e.email)}: ${e.fromLevel ?? "(nenhum)"} -> ${e.toLevel}`);
    }
    lines.push("");
  }
  if (input.toRemove.length > 0) {
    lines.push("Remoções (e-mail mascarado):");
    for (const e of input.toRemove) {
      lines.push(`  - ${maskEmailForIssue(e.email)}: ${e.fromLevel} -> (nenhum)`);
    }
    lines.push("");
  }
  lines.push(
    "Rode /diaria-apoios-sync: revisa o diff, grava o nível e atualiza as tags de",
    "audiência, que o --push direto de sync-apoio-nivel-kit.ts não atualiza.",
    "",
    "Esta issue é criada automaticamente pelo alarme (#5339) e será",
    "comentada/fechada sozinha quando o diff deixar de reproduzir por",
    `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
  );

  const fingerprint = computeDiffFingerprint(input);
  const anonymous = computeAnonymousDiffFingerprint(input);
  // Sem o segredo, a chave não distingue quem entrou/saiu: a assinatura local
  // (nunca enviada ao GitHub) faz a mudança do conjunto virar comentário.
  const coarse = fingerprint === anonymous;

  return {
    check: "apoios-diff",
    fingerprint,
    // #16358: transição da chave em texto claro (e da chave sem identidade).
    legacyFingerprints: [computeLegacyDiffFingerprint(input), ...(coarse ? [] : [anonymous])],
    ...(coarse ? { contentSignature: createHash("sha256").update(computeLegacyDiffFingerprint(input)).digest("hex") } : {}),
    // #5553 — condição RE-CHECÁVEL (o diff pendente é recomputado toda
    // execução); resolve sozinho quando alguém aplica/o diff esvazia.
    family: "estado",
    title: `[diar.ia.br] apoio_nivel: diff pendente (${input.toApply.length} adição(ões)/troca(s), ${input.toRemove.length} remoção(ões))`,
    body: lines.join("\n"),
    labels: ["enhancement"],
    priority: "P2",
  };
}

/** #16067 item 2: apoiador pago sem assinante ativo vira um achado PRÓPRIO
 * (issue + e-mail separados do diff pendente — nenhum `--push` o resolve).
 * Repo público: o corpo leva só contagem, nível e `contactId` (id do contato
 * no apoia.se), nunca nome nem e-mail; o nome vai só no e-mail (privado). */
export function toNotSubscribedFinding(entries: readonly NotSubscribedAlarmEntry[]): AlarmFinding {
  const lines = [
    "Achado automático do alarme `Diaria-Apoios-Diff-Alarm`",
    "(`scripts/apoios-diff-alarm.ts`, #16067).",
    "",
    `Apoiadores pagos sem nenhum e-mail entre os assinantes ativos do Kit: ${entries.length}`,
    "",
    "Sem assinante ativo o `apoio_nivel` não chega a ninguém e a pessoa fica fora das",
    "audiências de apoio. Contatos (id no apoia.se, sem dado pessoal):",
    "",
  ];
  for (const e of [...entries].sort((a, b) => a.contactId.localeCompare(b.contactId))) {
    const plus = e.plusAlias?.length ? `, ${e.plusAlias.length} na mesma caixa com "+" (sugestão, confirmar)` : "";
    lines.push(`  - contato ${e.contactId} (${e.level}), ${e.candidateCount} candidato(s) heurístico(s)${plus}`);
  }
  lines.push(
    "",
    "Nomes e candidatos: e-mail do alarme ou stderr de `sync-apoio-nivel-kit.ts` (dry-run).",
    "Resolver: confirmar com a pessoa o endereço que ela lê, adicionar ao `emails` do",
    "contato (painel Apoios) e rodar /diaria-apoios-sync --push.",
    "",
    "Issue criada automaticamente; comentada/fechada sozinha quando o caso deixar de",
    `reproduzir por ${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas.`,
  );
  // Sugestão por "+" que aparece depois vira comentário na issue já aberta. A
  // assinatura fica só no estado local, nunca no texto publicado.
  const suggested = entries.flatMap((e) => (e.plusAlias ?? []).map((s) => `${e.contactId}:${s.subscriptionId}`)).sort();
  return {
    check: "apoios-sem-assinante",
    fingerprint: computeNotSubscribedFingerprint(entries),
    ...(suggested.length > 0 ? { contentSignature: createHash("sha256").update(suggested.join("|")).digest("hex") } : {}),
    family: "estado",
    title: `[diar.ia.br] apoio_nivel: ${entries.length} apoiador(es) pago(s) sem assinante ativo no Kit`,
    body: lines.join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

/** #16386: entradas token → e-mail de apoiador perto de vencer (o `--push` dos
 *  geradores é manual, então o prazo precisa de aviso). */
export function toTokensRenewalFinding(vencendo: readonly RenovacaoVencendo[]): AlarmFinding {
  const menor = Math.min(...vencendo.map((v) => v.diasRestantes));
  const lines = [
    "Achado automático do alarme `Diaria-Apoios-Diff-Alarm` (#16386).",
    "",
    "Os links de apoiador já enviados param de abrir quando as entradas no KV vencem:",
    "",
    ...vencendo.map((v) => `  - ${v.gerador}: última renovação ${v.renovadoEm.slice(0, 10)}, restam ${v.diasRestantes} dia(s)`),
    "",
    "Resolver: rodar /diaria-apoios-sync e, no Passo 4, apoiador-tokens.ts,",
    "apoio-gate-tokens.ts e apoio-preferencias-tokens.ts com --push.",
  ];
  return {
    check: "apoio-tokens-vencendo",
    fingerprint: vencendo.map((v) => `${v.gerador}:${v.renovadoEm}`).join("|"),
    family: "estado",
    title: `[diar.ia.br] links de apoiador vencem em ${menor} dia(s) sem renovação`,
    body: lines.join("\n"),
    labels: ["bug"],
    priority: menor < 30 ? "P1" : "P2",
  };
}

/** Leitura das datas falhou = sinal não medido: a issue aberta não é comentada
 *  como resolvida nem fechada. */
export function ausenciaNaoMedida(leituraDeTokensFalhou: boolean): (key: string) => boolean {
  return (key) => leituraDeTokensFalhou && key.startsWith("apoio-tokens-vencendo:");
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/apoios-diff-alarm.ts",
  booleans: ["dry-run", "accept-kit-baseline", SHOW_EMAILS_FLAG],
  values: ["to"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  if (!process.env.POLL_SECRET?.trim()) {
    console.error(`${LOG_PREFIX} aviso: POLL_SECRET ausente — a chave da issue usa só as transições de nível, sem identidade.`);
  }
  const argv = process.argv.slice(2);
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");
  const acceptKitBaseline = hasFlag(argv, "accept-kit-baseline");

  const kitConfig = resolveKitConfig();
  if (!kitConfig.ok) {
    console.error(`${LOG_PREFIX} ${kitConfig.reason}`);
    process.exit(1);
  }

  // #4490 causa 4 / self-review consolidado do PR #4503: esta é a task diária
  // PRETENDIDA pelo #4485 item 2 (`Diaria-Apoios-Diff-Alarm`) — o registro
  // (armar via `npx tsx scripts/setup-systemd-timers.ts --task Diaria-Apoios-Diff-Alarm`) +
  // 1ª execução ao vivo ainda são ação PENDENTE do editor (#4506 item 6, ver
  // CLAUDE.md); este script já está pronto pra rodar assim que armado. Sem esta
  // reconciliação, uma promessa que confirma pagamento só é promovida a
  // contato se alguém rodar `/diaria-apoios-sync` manualmente, o que
  // reintroduz a dependência de "alguém lembrar" que a causa 4 deveria
  // eliminar. Mesma sequência de `sync-apoio-nivel-kit.ts::main()`
  // (extraída pra `runApoioReconciliationCycle` — achado alto de duplicação
  // do self-review) — drena Gmail, importa notificações CONFIRMADAS (achado
  // crítico 1) e reconcilia promessas pendentes (achado crítico 2) ANTES do
  // resto do cálculo (buildApoiosData relê contacts.jsonl do disco a seguir,
  // então qualquer contato importado/promovido aqui já entra no diff
  // computado abaixo). Fail-soft pra tudo, EXCETO `ApoiaSeAuthError` (ver
  // `cycle.authError` abaixo).
  const cycle = await runApoioReconciliationCycle(ROOT);
  if (cycle.drainSkipped) {
    console.error(
      `${LOG_PREFIX} aviso: drain de promessas (Gmail) pulado (${cycle.drainSkipReason ?? "erro desconhecido"}) — ` +
        "reconciliação segue só com promessas já no store.",
    );
  }
  if (cycle.promessasDrained > 0) {
    console.error(`${LOG_PREFIX} ${cycle.promessasDrained} promessa(s) nova(s) drenada(s) do Gmail.`);
  }
  if (cycle.notificationsImported > 0) {
    console.error(
      `${LOG_PREFIX} ${cycle.notificationsImported} notificação(ões) de pagamento confirmado importada(s) como contato novo.`,
    );
  }
  if (cycle.promoted.length > 0) {
    console.error(
      `${LOG_PREFIX} ${cycle.promoted.length} promessa(s) confirmada(s) como pagamento — ` +
        `promovida(s) a contato: ${maskForLog(cycle.promoted.map((p) => `${p.name} <${p.email}>`).join(", "))}`,
    );
  }
  if (cycle.remainingPending.length > 0) {
    console.error(
      `${LOG_PREFIX} ${cycle.remainingPending.length} promessa(s) ainda pendente(s) (sem confirmação de pagamento).`,
    );
  }
  if (cycle.stale.length > 0) {
    // #4506 item 2: cada uma já foi logada individualmente dentro de
    // reconcilePendingPromises — este é só o resumo agregado no nível do alarme.
    console.error(
      `${LOG_PREFIX} aviso: ${cycle.stale.length} promessa(s) pendente(s) há mais de 90 dias sem confirmar — ver avisos acima.`,
    );
  }
  if (cycle.warning) {
    console.error(`${LOG_PREFIX} aviso: ${cycle.warning}`);
  }
  if (cycle.authError) {
    // Achado crítico 2 (PR #4503): chave apoia.se rejeitada é LOUD, nunca
    // "seguindo sem ela" — sem isso, toda promessa pendente falharia em
    // silêncio pra sempre, indistinguível de "ainda não pagou". Aborta ANTES
    // de computar/enviar o diff (com a credencial quebrada, `buildApoiosData`
    // também erraria pra todo contato — não há diff confiável pra alarmar).
    console.error(
      `${LOG_PREFIX} ERRO FATAL: chave apoia.se rejeitada durante a reconciliação de promessas pendentes ` +
        `(${cycle.authError}) — verifique APOIA_SE_API_KEY/APOIA_SE_API_SECRET. Alarme abortado sem enviar e-mail.`,
    );
    process.exit(1);
  }

  const data = await buildApoiosData(ROOT);
  if (data.error) {
    console.error(`${LOG_PREFIX} aviso: buildApoiosData reportou erro (dados podem estar incompletos): ${data.error}`);
  }

  const now = new Date();
  const currentMonth = competenceMonth(now);
  let pastSnapshots: MonthSnapshot[] = [];
  try {
    const env = readApoiaSeEnv();
    pastSnapshots = readPastMonthSnapshots(defaultCacheDir(env.campaign), currentMonth);
  } catch (e) {
    console.error(`${LOG_PREFIX} aviso: não foi possível ler snapshots de meses anteriores: ${(e as Error).message}`);
  }

  // #8820: mesmo override do sync, senão o alarme acusaria diff que o sync não aplica.
  const { active: overrides, expired: expiredOverrides } = loadApoioOverridesDetailed(ROOT);
  const desired = resolveDesiredApoioLevels(data.contacts, pastSnapshots, currentMonth, overrides);
  const state = loadState();
  const current = await fetchValidatedKitState(
    () => fetchCurrentKitState(kitConfig.config), state.lastKitSubscriberCount,
    { acceptBaseline: acceptKitBaseline },
  );
  if (acceptKitBaseline && isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: base do Kit NÃO gravada como nova referência.`);
  }
  const { diff, input, guardWarnings } = computeAlarmDiffInput({ desired, current, pastSnapshots, currentMonth, dataError: data.error ?? null, expiredOverrides });

  console.log(
    `${LOG_PREFIX} diff: ${input.toApply.length} adição(ões)/troca(s), ${input.toRemove.length} remoção(ões) ` +
      `(último alarme: ${state.lastCheckedAt ?? "nunca"}).`,
  );

  // #5339 — reconcilia UMA issue pro diff pendente inteiro (ver
  // `toAlarmFinding` — nunca 1 issue por assinante, e-mail é mascarado no
  // corpo por ser repo PÚBLICO) ANTES de montar o e-mail. Roda toda execução
  // não-dry-run, independente de um e-mail novo disparar nesta rodada.
  // #16186: o editor não precisa ser assinante; só os contatos dele saem.
  const unmatched = excludeEditorContacts(diff.notSubscribed, readEditorContactIdentity(ROOT));
  if (unmatched.ignored > 0) console.log(`${LOG_PREFIX} ${unmatched.ignored} contato(s) do editor ignorado(s).`);
  const notSubscribedEntries = summarizeNotSubscribed(unmatched.kept);
  console.log(`${LOG_PREFIX} apoiador(es) pago(s) sem assinante ativo: ${notSubscribedEntries.length}.`);
  let tokensVencendo: RenovacaoVencendo[] = [];
  let leituraDeTokensFalhou = false;
  try {
    tokensVencendo = await renovacoesVencendo();
  } catch (e) {
    leituraDeTokensFalhou = true;
    console.error(`${LOG_PREFIX} aviso: validade dos tokens de apoiador não conferida: ${(e as Error).message}`);
  }
  const alarmFindings = [
    ...(tokensVencendo.length > 0 ? [toTokensRenewalFinding(tokensVencendo)] : []),
    ...(hasPendingDiff(input) ? [toAlarmFinding(input)] : []),
    ...(notSubscribedEntries.length > 0 ? [toNotSubscribedFinding(notSubscribedEntries)] : []),
  ];
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);
  let issueRef: { issueNumber: number | null; url: string | null; action: string; error?: string } | undefined;
  let findingOutcome: AlarmFindingOutcome | undefined;
  let notSubscribedOutcome: AlarmFindingOutcome | undefined;
  let tokensOutcome: AlarmFindingOutcome | undefined;

  if (isDryRun) {
    const actions = planAlarmReconciliation(
      alarmFindings,
      alarmState,
      CLOSE_ALARM_ISSUE_AFTER_RUNS,
      [],
      ausenciaNaoMedida(leituraDeTokensFalhou),
    );
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado.`,
    );
  } else {
    const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
      isAbsenceUnmeasured: ausenciaNaoMedida(leituraDeTokensFalhou),
    });
    saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
    // Os outcomes vêm por achado pendente, não por posição fixa: casar por `check`.
    findingOutcome = findingOutcomes.find((o) => o.check === "apoios-diff");
    notSubscribedOutcome = findingOutcomes.find((o) => o.check === "apoios-sem-assinante");
    tokensOutcome = findingOutcomes.find((o) => o.check === "apoio-tokens-vencendo");
    for (const o of [findingOutcome, notSubscribedOutcome, tokensOutcome]) {
      if (!o) continue;
      if (o.action === "failed") {
        console.error(`${LOG_PREFIX} issue (${o.check}) não criada/reusada: ${o.error}`);
      } else {
        console.log(`${LOG_PREFIX} issue (${o.check}) #${o.issueNumber} (${o.action}): ${o.url}`);
      }
    }
    if (findingOutcome) {
      issueRef = { issueNumber: findingOutcome.issueNumber, url: findingOutcome.url, action: findingOutcome.action, error: findingOutcome.error };
    }
  }

  if (hasPendingDiff(input)) {
    if (isDryRun) {
      const { subject, body } = buildApoiosDiffAlarmEmail(input, guardWarnings, issueRef);
      const to = toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH);
      console.log(maskForLog(`${LOG_PREFIX} --dry-run: enviaria e-mail pra ${to}:\n--- subject ---\n${subject}\n--- body ---\n${body}`));
    } else {
      // #7960: e-mail decidido a partir do OUTCOME de `applyAlarmReconciliation`
      // (`findingOutcome`, calculado acima), não mais do `shouldAlarm(state, input)`
      // próprio — o fingerprint do finding É `computeDiffFingerprint(input)`, o
      // MESMO que `shouldAlarm` comparava contra `lastAlarmedFingerprint`, então
      // `"dedupe-new-occurrences-only"` reproduz a mesma idempotência (só reenvia
      // quando o diff muda de conteúdo, ou reabre depois de resolvido).
      const result = await notifyEditorForOutcomes(
        findingOutcome ? [findingOutcome] : [],
        "acao",
        () => buildApoiosDiffAlarmEmail(input, guardWarnings, issueRef),
        { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
      );
      if (result.qualifying.length === 0) {
        console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário (diff já alarmado antes).`);
      } else if (result.emailSent) {
        console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
      } else {
        console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${result.emailError}`);
      }
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum e-mail necessário (sem diff pendente).`);
  }

  // #16067 item 2: apoiador pago sem assinante ativo, e-mail próprio (a mesma
  // política de dedupe do diff: só reenvia quando o conjunto de contatos muda).
  if (notSubscribedEntries.length > 0) {
    if (isDryRun) {
      const { subject, body } = buildNotSubscribedAlarmEmail(notSubscribedEntries);
      const to = toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH);
      console.log(maskForLog(`${LOG_PREFIX} --dry-run: enviaria e-mail pra ${to}:\n--- subject ---\n${subject}\n--- body ---\n${body}`));
    } else {
      const nsRef = notSubscribedOutcome
        ? { issueNumber: notSubscribedOutcome.issueNumber, url: notSubscribedOutcome.url, action: notSubscribedOutcome.action, error: notSubscribedOutcome.error }
        : undefined;
      const result = await notifyEditorForOutcomes(
        notSubscribedOutcome ? [notSubscribedOutcome] : [],
        "acao",
        () => buildNotSubscribedAlarmEmail(notSubscribedEntries, nsRef),
        { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
      );
      if (result.qualifying.length === 0) {
        console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail de apoiador sem assinante necessário (já alarmado antes).`);
      } else if (result.emailSent) {
        console.log(`${LOG_PREFIX} e-mail de apoiador sem assinante enviado.`);
      } else {
        console.error(`${LOG_PREFIX} falha ao enviar e-mail de apoiador sem assinante: ${result.emailError}`);
      }
    }
  }

  if (tokensOutcome && tokensVencendo.length > 0) {
    const finding = toTokensRenewalFinding(tokensVencendo);
    const result = await notifyEditorForOutcomes(
      [tokensOutcome],
      "acao",
      () => ({ subject: finding.title, body: `${finding.body}\n\n${tokensOutcome?.url ?? ""}` }),
      { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
    );
    if (result.qualifying.length > 0 && !result.emailSent) {
      console.error(`${LOG_PREFIX} falha ao enviar e-mail de validade dos tokens: ${result.emailError}`);
    }
  }

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: cursor NÃO avançado.`);
    return;
  }

  const nextFingerprint = hasPendingDiff(input) ? computeDiffFingerprint(input) : null;
  saveState({ ...advanceState(nextFingerprint, now), lastKitSubscriberCount: current.length }, STATE_PATH);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
