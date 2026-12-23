#!/usr/bin/env node
/**
 * clarice-guardrail-alarm.ts (#4064)
 *
 * PARTE 1 (alarme) do ramp Clarice: ~10h após cada envio (`GUARDRAIL_EVAL_WINDOW_MS`
 * — eram 6h originalmente, ajustado em #4475 —
 * `scripts/lib/clarice-guardrail-alarm.ts`), avalia os guardrails do que
 * acabou de sair (reusando `evaluateArmGuardrails`/`thresholds.ts`, sem
 * reimplementar limiar) e, se houver breach, envia e-mail ao editor via Gmail
 * API direta (`scripts/lib/gmail-send.ts` — nenhum MCP disponível fora de uma
 * sessão Claude Code viva, então `create_draft` não serve aqui).
 *
 * Caso concreto que motivou a issue (#4061, ver docstring da lib): o braço B
 * fechou o envio 8 com 11,1% de abertura (limiar 15%) e o envio 9B saiu no
 * dia seguinte mesmo assim. O e-mail SEMPRE nomeia o próximo envio agendado e
 * até quando dá pra cancelar (campanha agendada na Brevo NÃO é imutável —
 * #4935 — dá pra cancelar via API ou painel e recriar; a janela até o
 * disparo é o que importa aqui).
 *
 * Escopo explícito (decisão do editor, 260727): SÓ o alarme. Nada bloqueia
 * nada — a trava no pré-flight do agendamento fica pra depois de ver o
 * alarme rodando.
 *
 * Uso:
 *   npx tsx scripts/clarice-guardrail-alarm.ts [--dry-run] [--to email@x.com]
 *
 *   --dry-run   avalia e imprime o que faria, mas NÃO envia e-mail nem grava
 *               o estado (idempotência) — para inspecionar sem efeito colateral.
 *   --to        override do destinatário (default: resolveEditorEmail(platform.config.json)).
 *
 * Env:
 *   Requer `~/.config/diaria/.credentials.json` com o scope `gmail.send` (rodar
 *   `npx tsx scripts/oauth-setup.ts` novamente se o token foi obtido antes
 *   do #4064 — reconsentir é necessário pra um scope novo entrar em vigor).
 *
 * Estado (idempotência): `data/clarice-guardrail-alarm-state.json` — lista de
 * IDs de campanha já avaliadas. Uma campanha nunca é reavaliada/realarmada.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { brevoGet, assertCampaignQuotaHeadroom, BrevoCampaignQuotaLowError, refreshCampaignQuotaStateFromKv, exitAfterCampaignQuotaKvFlush } from "./lib/brevo-client.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { isExitCodeArmedForUnit } from "./lib/systemd-unit-exit-guard.ts";
import {
  evaluateSendGuardrails,
  isReadyForEvaluation,
  pickCampaignsPendingEvaluation,
  markEvaluated,
  resolveNextScheduledSend,
  buildGuardrailAlarmEmail,
  emptyGuardrailAlarmState,
  type GuardrailAlarmState,
  type CampaignGuardrailInput,
} from "./lib/clarice-guardrail-alarm.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  type AlarmFinding,
  type AlarmFindingOutcome,
  type AlarmIssuesState,
} from "./lib/alarm-issues.ts";

loadProjectEnv();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "clarice-guardrail-alarm-state.json");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "clarice-guardrail-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
/** #5339: campanha avaliada 1x pra sempre (`markEvaluated`, nunca reavalia)
 * — o achado desaparece do pendente já na PRÓXIMA execução após o breach,
 * então 2 execuções consecutivas ausentes fecha rápido; mesmo valor de
 * cadência usado pelos outros alarmes já wired (esta task roda a cada 4h). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

function loadState(): GuardrailAlarmState {
  if (!existsSync(STATE_PATH)) return emptyGuardrailAlarmState();
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    if (Array.isArray(raw?.evaluated)) return { evaluated: raw.evaluated.map(String) };
    return emptyGuardrailAlarmState();
  } catch {
    return emptyGuardrailAlarmState();
  }
}

function saveState(state: GuardrailAlarmState): void {
  writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

// ─── Estado (dedup/reconciliação de ISSUE por achado, #5339) ──────────────
// Arquivo separado de STATE_PATH de propósito — mesmo racional do lote 1/3:
// idempotência do E-MAIL (acima) e tracking de ISSUE são preocupações
// independentes.

function loadAlarmIssuesState(): AlarmIssuesState {
  if (!existsSync(ALARM_ISSUES_STATE_PATH)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(ALARM_ISSUES_STATE_PATH, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch {
    return emptyAlarmIssuesState();
  }
}

function saveAlarmIssuesState(state: AlarmIssuesState): void {
  writeFileAtomic(ALARM_ISSUES_STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

/** Converte um breach num `AlarmFinding` genérico que
 * `scripts/lib/alarm-issues.ts` consome (#5339). `check` fixo
 * ("clarice-guardrail"); `fingerprint` = `campaign-{id}` — cada campanha só
 * é avaliada 1x pra sempre (`markEvaluated`, nunca reavaliada), então o
 * achado some do pendente já na execução seguinte. Sem PII: nome/id de
 * CAMPANHA, não e-mail de assinante — `campaignName` nunca carrega dado de
 * contato individual.
 *
 * `family: "evento"` (#5553) — a campanha nunca é reavaliada, então o achado
 * sumir de `pending` não significa "consertado", só "já avaliado uma vez".
 * Sem esta declaração, `planAlarmReconciliation` trataria a ausência como
 * resolução e fecharia a issue sozinha com o breach real intocado — foi
 * exatamente o que quase aconteceu com #5525 (o editor teve que retirar a
 * label `alarm` à mão pra evitar isso antes deste fix). */
export function toAlarmFinding(
  item: BrevoCampaignListItem,
  guardrail: ReturnType<typeof evaluateSendGuardrails>,
): AlarmFinding {
  return {
    check: "clarice-guardrail",
    fingerprint: `campaign-${item.id}`,
    family: "evento",
    title: `[diar.ia.br] Guardrail furado no envio "${item.name}"`,
    body: [
      "Achado automático do alarme `Diaria-Clarice-Guardrail-Alarm`",
      "(`scripts/clarice-guardrail-alarm.ts`).",
      "",
      `Campanha: "${item.name}" (id ${item.id})`,
      `Abertura: ${guardrail.openRatePct.toFixed(1)}% (contexto, não gatilha o breach — #5166)`,
      `Bounce hard: ${guardrail.hardBounceRatePct.toFixed(2)}% / total: ${guardrail.bounceRatePct.toFixed(2)}%`,
      `Unsub: ${guardrail.unsubRatePct.toFixed(2)}%`,
      `Spam: ${guardrail.spamRatePct.toFixed(3)}%`,
      "",
      "Ver o e-mail de alarme correspondente (Gmail do editor) pro detalhe completo",
      "de qual(is) limiar(es) foram furados e o próximo envio agendado.",
      "",
      "Esta issue é criada automaticamente pelo alarme (#5339) — achado de EVENTO",
      "PASSADO (#5553): a campanha só é avaliada 1x, então esta issue NÃO se",
      "auto-fecha quando o achado sai da checagem seguinte. Fica aberta até um",
      "humano investigar/fechar (rota Overnight na Triagem).",
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

/**
 * #6034 — este alarme faz N `GET /emailCampaigns/{id}` (1 por campanha
 * pendente, em `fetchCampaignStats`, mais 2 `GET /emailCampaigns?status=...`
 * pra sent/scheduled) contra a família `/v3/emailCampaigns*` da Brevo — o
 * MESMO formato de sweep que esgotou a cota horária (100 req/HORA por
 * CONTA, #5215/#5219) e originou o mecanismo de reserva do #5697
 * (`assertCampaignQuotaHeadroom`/`BrevoCampaignQuotaLowError`, ver
 * `scripts/lib/brevo-rate-state.ts` e `scripts/clarice-audit-overlap.ts`,
 * que já chama isso antes de um sweep análogo). Este script nunca foi
 * atualizado pra respeitar essa reserva — quando a cota já estava baixa
 * (writers como `clarice-build-segment.ts` consumindo o balde na mesma
 * hora), `brevoGet` esgotava seu retry-with-backoff em 429 e lançava,
 * derrubando o processo inteiro (`main().catch` -> `process.exit(1)`) —
 * consistente com a unit systemd falhando (#6034, achado 24/08/2026 08:00
 * BRT, horário em que outros jobs Clarice também competem pela mesma cota).
 *
 * `shouldSkipForLowQuota` decide ANTES de gastar 1 request sequer: se a
 * cota observada está abaixo da reserva do #5697, este consumidor de
 * leitura/diagnóstico recua (retorna o motivo em vez de lançar) — o caller
 * loga e sai limpo (exit 0), sem crashar a unit systemd. Custo de pular 1
 * ciclo é só atraso — o timer roda a cada 4h e a idempotência
 * (`markEvaluated`) garante que nada é perdido, só adiado até a cota
 * resetar (a cada hora). `null` quando não há motivo pra pular (cota Ok ou
 * nunca observada ainda — `assertQuotaHeadroom` não recusa nesse caso, ver
 * docstring de `brevo-rate-state.ts`).
 */
export function shouldSkipForLowQuota(assertQuota: () => void = assertCampaignQuotaHeadroom): string | null {
  try {
    assertQuota();
    return null;
  } catch (e) {
    if (e instanceof BrevoCampaignQuotaLowError) return e.message;
    throw e;
  }
}

/**
 * Exit code DEDICADO (#6563) pro skip deliberado de `shouldSkipForLowQuota`
 * — distinto de exit 0 (rodou e não tinha nada a avaliar/enviar) e de
 * qualquer exit de falha real. `75` é `EX_TEMPFAIL` (`man sysexits.3` —
 * "temporary failure, indicating something that is not really an error");
 * escolhido por já ser um dos exit codes de "recuo temporário deliberado"
 * consolidados no repo, e por não colidir com nenhum `successExitCodes`
 * já em uso em `scripts/lib/scheduled-tasks.ts` (que hoje só usa 3/4 —
 * ver `NOVOS_SENDNOW_UNCERTAIN_EXIT_CODE`). Declarado em
 * `successExitCodes: [EX_TEMPFAIL]` no registro dessa task pra que
 * `Diaria-Systemd-Unit-Rate-Alarm` (`scripts/systemd-unit-rate-alarm.ts`)
 * pare de contar este skip como falha na taxa (achado #6563 — o mecanismo
 * `successExitCodes` já existe e cobre exatamente este caso).
 *
 * **#6695 (achado pós-#6563):** declarar `successExitCodes` no registro NÃO
 * basta sozinho — só vira `SuccessExitStatus=` real na unit systemd depois
 * de `npx tsx scripts/setup-systemd-timers.ts` REGENERAR o `.service` e o
 * editor COPIAR o resultado pra `~/.config/systemd/user/` no `300`
 * (`daemon-reload` + `enable --now` de novo) — passo manual, nenhum
 * PR/CI/watchdog dispara isso sozinho. A unit já armada em produção antes
 * deste commit não tem `SuccessExitStatus=75`, então `main()` não confia
 * cegamente neste exit code — ver `isExitCodeArmedForUnit` (chamada em
 * `main()` logo abaixo), que checa a unit REAL em disco antes de emitir
 * 75; sem confirmação, cai pra exit 0 (sempre seguro, com ou sem a
 * declaração) e loga um aviso pedindo o `setup-systemd-timers.ts` manual.
 * **Ação pendente do editor no `300` (não fechada por este commit):**
 * `npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Guardrail-Alarm`
 * seguido de `cp .systemd-units/diaria-clarice-guardrail-alarm.service
 * ~/.config/systemd/user/ && systemctl --user daemon-reload` — sem isso,
 * o skip por cota baixa continua saindo como exit 0 "genérico" (nunca como
 * `failed`, mas também sem o sinal fino de "foi skip, não silêncio" que o
 * #6563 pretendia dar ao `Diaria-Systemd-Unit-Rate-Alarm`). Ver
 * `docs/clarice-guardrail-alarm-setup.md`.
 */
export const EX_TEMPFAIL = 75 as const;

/** Nome exato da task no registro (`scripts/lib/scheduled-tasks.ts`) —
 * reusado por `isExitCodeArmedForUnit` pra achar a unit systemd real
 * armada em disco (#6695). Duplicar a string aqui em vez de importar um
 * literal de `scheduled-tasks.ts` é deliberado: `getScheduledTaskByName`
 * já é chamado com este MESMO literal em `test/clarice-guardrail-alarm.test.ts`
 * (linha que garante `successExitCodes` declarado) — manter os dois como
 * strings soltas e deixar o teste de integração (que também lê o registro)
 * pegar divergência é mais simples que introduzir um import circular. */
export const TASK_NAME = "Diaria-Clarice-Guardrail-Alarm" as const;

/**
 * Resolve o exit code do skip por cota baixa dado se a unit systemd
 * ARMADA já declara `SuccessExitStatus=75` (#6695). Pura — recebe o
 * booleano já calculado (`isExitCodeArmedForUnit`), facilita teste sem
 * tocar filesystem. `armed=true` → `EX_TEMPFAIL` (75, o sinal fino que o
 * #6563 pretendia); `armed=false` → 0 (exit sempre seguro, nunca vira
 * `failed` numa unit que ainda não sabe tratar 75 como sucesso).
 */
export function resolveLowQuotaSkipExitCode(armed: boolean): number {
  return armed ? EX_TEMPFAIL : 0;
}

interface BrevoCampaignListItem {
  id: number;
  name: string;
  sentDate?: string | null;
  scheduledAt?: string | null;
}
interface BrevoCampaignsListResponse {
  campaigns?: BrevoCampaignListItem[];
}
interface BrevoCampaignDetail {
  id: number;
  name: string;
  sentDate?: string | null;
  statistics?: { globalStats?: Record<string, number> };
}

async function fetchSentCampaigns(apiKey: string): Promise<BrevoCampaignListItem[]> {
  const { body } = await brevoGet(apiKey, "/emailCampaigns?status=sent&limit=50&sort=desc");
  return (body as BrevoCampaignsListResponse)?.campaigns ?? [];
}

async function fetchScheduledCampaigns(apiKey: string): Promise<BrevoCampaignListItem[]> {
  const { body } = await brevoGet(apiKey, "/emailCampaigns?status=queued&limit=50&sort=asc");
  return (body as BrevoCampaignsListResponse)?.campaigns ?? [];
}

async function fetchCampaignStats(apiKey: string, id: number): Promise<CampaignGuardrailInput | null> {
  const { status, body } = await brevoGet(apiKey, `/emailCampaigns/${id}?statistics=globalStats`);
  if (status === 404) return null;
  const detail = body as BrevoCampaignDetail;
  const gs = detail.statistics?.globalStats;
  if (!gs || !detail.sentDate) return null;
  return {
    id: detail.id,
    name: detail.name,
    sentDate: detail.sentDate,
    sent: gs.sent ?? 0,
    delivered: gs.delivered ?? 0,
    uniqueViews: gs.uniqueViews ?? 0,
    unsubscriptions: gs.unsubscriptions ?? 0,
    complaints: gs.complaints ?? 0,
    hardBounces: gs.hardBounces ?? 0,
    softBounces: gs.softBounces ?? 0,
  };
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/clarice-guardrail-alarm.ts",
  booleans: ["dry-run"],
  values: ["to"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const isDryRun = hasFlag(process.argv, "dry-run");
  const toOverride = getArg(process.argv, "to");
  const apiKey = process.env.BREVO_CLARICE_API_KEY ?? process.env.BREVO_API_KEY ?? "";
  if (!apiKey) {
    console.error("[clarice-guardrail-alarm] BREVO_CLARICE_API_KEY (ou BREVO_API_KEY) não definido.");
    process.exit(1);
  }

  // #6034: recua ANTES de gastar cota se a família /emailCampaigns* já
  // está baixa (reserva do #5697) — evita crashar (exit 1) no meio do
  // sweep por 429 esgotado; próxima execução do timer (4h) tenta de novo.
  await refreshCampaignQuotaStateFromKv(); // #12841: última observação de qualquer máquina
  const skipReason = shouldSkipForLowQuota();
  if (skipReason) {
    // #6695: só emite EX_TEMPFAIL (75) se a unit systemd ARMADA neste
    // host já declarar SuccessExitStatus=75 — senão o systemd marcaria a
    // unit `failed` de verdade (pior que o exit 1 anterior ao #6563,
    // porque parece falha real pro Diaria-Systemd-Unit-Rate-Alarm). Ver
    // docstring de `resolveLowQuotaSkipExitCode`/EX_TEMPFAIL acima.
    const armed = isExitCodeArmedForUnit(TASK_NAME, EX_TEMPFAIL);
    const exitCode = resolveLowQuotaSkipExitCode(armed);
    if (!armed) {
      console.log(
        `[clarice-guardrail-alarm] AVISO: unit systemd ainda não declara SuccessExitStatus=${EX_TEMPFAIL} — ` +
          `saindo com exit 0 em vez de ${EX_TEMPFAIL} pra não marcar a unit como failed. ` +
          `Rodar 'npx tsx scripts/setup-systemd-timers.ts --task ${TASK_NAME}' + copiar pra ` +
          `~/.config/systemd/user/ + 'systemctl --user daemon-reload' no 300 pra habilitar o exit ${EX_TEMPFAIL} (#6695).`,
      );
    }
    console.log(`[clarice-guardrail-alarm] pulando esta execução — ${skipReason}`);
    process.exitCode = exitCode;
    return;
  }

  const now = new Date();
  const state = loadState();

  const sentList = await fetchSentCampaigns(apiKey);
  const pending = pickCampaignsPendingEvaluation(
    sentList.filter((c): c is BrevoCampaignListItem & { sentDate: string } => !!c.sentDate),
    state,
    now,
  );

  if (pending.length === 0) {
    console.log("[clarice-guardrail-alarm] nenhuma campanha nova cruzou a janela de 10h ainda.");
    return;
  }

  const scheduled = await fetchScheduledCampaigns(apiKey);
  const nextScheduled = resolveNextScheduledSend(
    scheduled.map((c) => ({ name: c.name, scheduledAt: c.scheduledAt ?? null })),
    now,
  );

  const evaluations: { item: BrevoCampaignListItem; guardrail: ReturnType<typeof evaluateSendGuardrails> }[] = [];
  for (const item of pending) {
    // #4063-style guard: re-checa a janela com o `sentDate` já validado (o
    // filter acima usa o mesmo predicado, mas o TS narrow exige refazer aqui).
    if (!isReadyForEvaluation(item.sentDate ?? "", now)) continue;

    const stats = await fetchCampaignStats(apiKey, item.id);
    if (!stats) {
      console.log(`[clarice-guardrail-alarm] campanha ${item.id} (${item.name}) sem stats ainda — tenta na próxima execução.`);
      continue;
    }

    const guardrail = evaluateSendGuardrails(stats);
    console.log(
      `[clarice-guardrail-alarm] "${item.name}" (id ${item.id}): anyBreach=${guardrail.anyBreach} ` +
        `(abertura ${guardrail.openRatePct.toFixed(1)}%, bounce hard ${guardrail.hardBounceRatePct.toFixed(2)}%/total ${guardrail.bounceRatePct.toFixed(2)}%, ` +
        `unsub ${guardrail.unsubRatePct.toFixed(2)}%, spam ${guardrail.spamRatePct.toFixed(3)}%)`,
    );
    evaluations.push({ item, guardrail });
  }

  // #5339 — reconcilia UMA issue por campanha com breach ANTES de montar os
  // e-mails (o e-mail cita a issue), mesmo padrão do lote 1/3. Roda toda
  // execução não-dry-run, independente do gate `anyBreach` de cada item —
  // só campanhas com breach viram AlarmFinding.
  const breached = evaluations.filter((e) => e.guardrail.anyBreach);
  const alarmFindings: AlarmFinding[] = breached.map(({ item, guardrail }) => toAlarmFinding(item, guardrail));
  const alarmState = loadAlarmIssuesState();
  let issueRefs: Map<string, { issueNumber: number | null; url: string | null; action: string; error?: string }> | undefined;
  let allFindingOutcomes: AlarmFindingOutcome[] = [];

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `[clarice-guardrail-alarm] --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado.`,
    );
  } else {
    const { nextState: nextAlarmIssuesState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    });
    saveAlarmIssuesState(nextAlarmIssuesState);
    allFindingOutcomes = findingOutcomes;
    issueRefs = new Map(
      findingOutcomes.map((o) => [o.fingerprint, { issueNumber: o.issueNumber, url: o.url, action: o.action, error: o.error }]),
    );
    for (const o of findingOutcomes) {
      if (o.action === "failed") {
        console.error(`[clarice-guardrail-alarm] issue não criada/reusada (${o.fingerprint}): ${o.error}`);
      } else {
        console.log(`[clarice-guardrail-alarm] issue #${o.issueNumber} (${o.action}): ${o.url}`);
      }
    }
  }

  let nextState = state;
  for (const { item, guardrail } of evaluations) {
    // #7960 self-review (PR #8297): `markEvaluated` fecha a campanha PRA
    // SEMPRE (nunca reavaliada) — antes da migração, um `sendGmailMessage`
    // que lançasse abortava `main()` ANTES deste `markEvaluated`, garantindo
    // retry na próxima execução. `notifyEditorForOutcomes` nunca lança, então
    // é preciso decidir explicitamente: só marcar avaliada quando o e-mail
    // saiu (ou quando não havia breach pra alarmar) — senão um push falho
    // perderia o alarme dessa campanha PERMANENTEMENTE.
    let emailConfirmedOrNotNeeded = !guardrail.anyBreach;
    if (guardrail.anyBreach) {
      const issueRef = issueRefs?.get(`campaign-${item.id}`);
      if (isDryRun) {
        const { subject, body } = buildGuardrailAlarmEmail(item.name, guardrail, nextScheduled, now, undefined, issueRef);
        console.log(`[clarice-guardrail-alarm] --dry-run: enviaria e-mail:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
      } else {
        // Mesma idempotência de antes — cada campanha só é AVALIADA 1 vez na
        // vida (`markEvaluated`, abaixo), então o outcome pra essa campanha é
        // sempre "created" nesta 1ª (e única) avaliação; `legacyResendIntent`
        // default ("resend-every-run") preserva o comportamento literal (1
        // e-mail por campanha com breach).
        const outcome = allFindingOutcomes.find((o) => o.fingerprint === `campaign-${item.id}`);
        const result = await notifyEditorForOutcomes(
          outcome ? [outcome] : [],
          "acao",
          () => buildGuardrailAlarmEmail(item.name, guardrail, nextScheduled, now, undefined, issueRef),
          { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride },
        );
        if (result.qualifying.length === 0) {
          // Política decidiu que este outcome nunca e-mailia (ex: issue
          // falhou ao criar/reusar) — nada mais a fazer aqui, não é retry-able
          // por este caminho; segue marcando avaliada como antes.
          emailConfirmedOrNotNeeded = true;
          console.log(`[clarice-guardrail-alarm] política '${result.emailPolicy}': nenhum e-mail necessário (campanha "${item.name}").`);
        } else if (result.emailSent) {
          emailConfirmedOrNotNeeded = true;
          console.log(`[clarice-guardrail-alarm] e-mail de alarme enviado (campanha "${item.name}").`);
        } else {
          console.error(`[clarice-guardrail-alarm] falha ao enviar e-mail (campanha "${item.name}"): ${result.emailError} — campanha NÃO marcada avaliada, retry na próxima execução.`);
        }
      }
    }

    if (!isDryRun && emailConfirmedOrNotNeeded) nextState = markEvaluated(nextState, item.id);
  }

  if (!isDryRun) saveState(nextState);
  else console.log("[clarice-guardrail-alarm] --dry-run: estado NÃO gravado.");
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("[clarice-guardrail-alarm] erro:", e);
    // #12862: espera o PUT da cota ao KV (o sweep pode ter gravado) antes de sair.
    return exitAfterCampaignQuotaKvFlush(1);
  });
}
