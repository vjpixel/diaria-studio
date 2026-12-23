#!/usr/bin/env node
/**
 * scripts/kit-doi-orphan-guard.ts (#6810)
 *
 * Alarme agendado: detecta assinantes Kit criados `inactive` (double
 * opt-in do worker `poll`, #6340) que NUNCA foram vinculados ao form de
 * confirmação (`platform.config.json` → `kit.doiFormId`) — e por isso nunca
 * vão receber o e-mail de confirmação nem sair de `inactive` sozinhos. Ver
 * a docstring de `scripts/lib/kit-doi-orphan-guard.ts` pra contexto
 * completo (o incidente de 28/08/2026 que motivou esta unidade) e a regra
 * exata do que conta como órfão.
 *
 * Mesmo molde de `scripts/subscribe-redirect-drift-check.ts`: este arquivo
 * faz só I/O (2 chamadas REST Kit + e-mail + issue via
 * `scripts/lib/alarm-issues.ts`); toda a decisão (quem é órfão, fingerprint,
 * idempotência, corpo do e-mail) é pura e testada em
 * `scripts/lib/kit-doi-orphan-guard.ts`.
 *
 * ## Escopo desta unidade (#6810) — só a Ação 2 (detecção)
 *
 * A Ação 1 da issue (`POST /forms/{form}/subscribers/{id}` pra cada órfão,
 * disparando a confirmação com atraso) **não está implementada aqui** —
 * envia e-mail real a pessoas reais, decisão do editor (irreversível pra
 * terceiros, critério 1 de "Perguntar é exceção" do CLAUDE.md). Este script
 * só DETECTA e ALARMA; o resgate continua manual.
 *
 * ## Falso positivo sistemático corrigido (#6810, 02/09/2026)
 *
 * A 1ª versão (PR #6993) chamava `listAllFormSubscribers` sem `status`, e
 * `GET /v4/forms/{form_id}/subscribers` sem esse parâmetro devolve, por
 * default da API do Kit, só quem já CONFIRMOU o double opt-in (`active`) —
 * documentado em `developers.kit.com/api-reference/forms/list-subscribers-
 * for-a-form.md`. Um `inactive` vinculado ao form (aguardando clique,
 * comportamento normal de double opt-in) NUNCA aparece nessa lista por
 * construção — então "ausente da lista" nunca distinguia "nunca vinculado"
 * (órfão real) de "vinculado, ainda sem clique" (normal), e o critério
 * inteiro colapsava para "qualquer `inactive` há mais de 48h", que é a
 * descrição de um double opt-in comum, não de um bug. Verificado ao vivo
 * 01/09/2026 (`--dry-run` acusou `leitora.doi@…`, que o corpo da
 * issue #6810 documenta como caso saudável/legítimo). Fix: `status: "all"`
 * na chamada — ver a docstring de `listFormSubscribersPage`
 * (`scripts/lib/kit-subscribers.ts`) pra citação completa da doc oficial.
 * Escolhido sobre a alternativa (trocar o critério por janela de tempo do
 * deploy suspeito, #6565) porque resolve a causa raiz pra QUALQUER janela
 * futura, não só a de 28/08/2026 — e o sinal (parâmetro documentado da
 * própria API do Kit) é mais forte que uma heurística de calendário.
 * Não confirmado ao vivo contra a conta real (sem `KIT_API_KEY` na sessão
 * que corrigiu isto) — reverificar no próximo `--dry-run` com key.
 *
 * ## Uso
 *
 *   npx tsx scripts/kit-doi-orphan-guard.ts               # avalia + persiste + alarma se NOVO
 *   npx tsx scripts/kit-doi-orphan-guard.ts --dry-run      # avalia + imprime, NÃO persiste nem alarma
 *   npx tsx scripts/kit-doi-orphan-guard.ts --to email@x   # override do destinatário
 *   npx tsx scripts/kit-doi-orphan-guard.ts --show-emails  # endereço completo no log (#16392)
 *
 * ## Config/env
 *
 * `KIT_API_KEY` (leitura, `scripts/lib/kit-config.ts`) — MESMA key dos
 * demais scripts REST Kit deste repo, nunca escrita: este script só chama
 * `GET /v4/subscribers` e `GET /v4/forms/{form}/subscribers`, os dois de
 * LEITURA (ver `scripts/lib/kit-subscribers.ts`). `platform.config.json` →
 * `kit.doiFormId` — mesmo id do `KIT_DOI_FORM_ID` configurado no
 * `workers/poll/wrangler.toml` do worker `poll` (config duplicada de
 * propósito: o worker lê via env Cloudflare, este script lê do JSON
 * versionado, mesmo padrão de `kit.tallyFormId`/`fetch-tally-audience.ts`).
 * `doiFormId` ausente/vazio → o script loga e sai sem checar nada (fail-
 * soft — sem form configurado não há como saber quem foi vinculado, então
 * não há base pra decidir órfão; nunca lança).
 *
 * `~/.config/diaria/.credentials.json` com o scope `gmail.send` — só necessário quando
 * há órfão novo pra de fato enviar o e-mail (mesmo requisito dos outros
 * alarmes locais deste repo).
 *
 * ## Guard de publicação
 *
 * Só LEITURA contra o Kit (2 `GET`s). Nenhuma escrita, nenhum
 * `--push`/flag de ativação — nada aqui precisa do guard de publicação do
 * overnight/develop além do já implícito em "nunca rodar contra a conta
 * real fora de teste" (mesma disciplina do #6340 item 3): não executado ao
 * vivo nesta unidade (worktree isolado, sem `KIT_API_KEY` real garantida) —
 * validado via testes com `kitFetch`/`fetch` mockado.
 *
 * Como os outros alarmes locais deste repo, o registro na task
 * (`scripts/lib/scheduled-tasks.ts`) nasce DECLARADO — armar via
 * `scripts/setup-systemd-timers.ts` na checkout compartilhada (`300`) é
 * ação POSTERIOR do editor.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { maskForLog, SHOW_EMAILS_FLAG } from "./lib/shared/email-mask.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import { listAllKitSubscribers, listAllFormSubscribers } from "./lib/kit-subscribers.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import {
  findKitDoiOrphans,
  computeKitDoiOrphanFingerprint,
  kitDoiOrphanFindingKey,
  advanceKitDoiOrphanState,
  emptyKitDoiOrphanAlarmState,
  buildKitDoiOrphanAlarmEmail,
  type KitDoiOrphan,
  type KitDoiOrphanAlarmState,
} from "./lib/kit-doi-orphan-guard.ts";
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

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "kit-doi-orphan-guard", "state.json");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "kit-doi-orphan-guard", "alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[kit-doi-orphan-guard]";
/** Task roda diária — 2 execuções limpas consecutivas = ~48h sem órfão
 *  pendente antes de fechar a issue automaticamente, mesmo valor de
 *  `subscribe-redirect-drift-check.ts`/`hub-drift-check.ts` pra cadência
 *  diária. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

// ─── Estado (idempotência do e-mail) ───────────────────────────────────────

export function loadState(statePath: string = STATE_PATH): KitDoiOrphanAlarmState {
  if (!existsSync(statePath)) return emptyKitDoiOrphanAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<KitDoiOrphanAlarmState>;
    const fingerprint =
      typeof raw.lastAlarmedFingerprint === "string" || raw.lastAlarmedFingerprint === null
        ? raw.lastAlarmedFingerprint
        : null;
    const checkedAt = typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? raw.lastCheckedAt : null;
    return { lastAlarmedFingerprint: fingerprint ?? null, lastCheckedAt: checkedAt ?? null };
  } catch {
    return emptyKitDoiOrphanAlarmState();
  }
}

// saveState/loadAlarmIssuesState/saveAlarmIssuesState: consolidados em
// scripts/lib/alarm-issues.ts (#7124) — importados acima. Arquivo separado
// de STATE_PATH de propósito: idempotência do E-MAIL (acima) e tracking de
// ISSUE são preocupações independentes.
export { saveState };

/** Converte UM órfão individual no `AlarmFinding` que
 *  `scripts/lib/alarm-issues.ts` consome — 1 issue por ASSINANTE, não 1
 *  agregada pro conjunto inteiro (mesmo padrão de `toAlarmFinding` em
 *  `hub-drift-check.ts`/`subscribe-redirect-drift-check.ts`: `check` e
 *  `fingerprint` usam `kitDoiOrphanFindingKey`, estável por órfão). Um
 *  fingerprint agregado do CONJUNTO faria a issue de um órfão que continua
 *  pendente "fechar" (e uma nova abrir) sempre que a composição mudasse —
 *  novo órfão surgindo ou um antigo sendo resgatado — mesmo sem nenhuma
 *  mudança no estado daquele assinante específico (achado de review do PR
 *  #6993, corrigido aqui antes do merge). Prioridade `P1` — mesmo bug
 *  original da issue #6810: cadastro real, silencioso, sem workaround
 *  automático. */
export function toAlarmFinding(orphan: KitDoiOrphan): AlarmFinding {
  const fingerprint = kitDoiOrphanFindingKey(orphan);
  return {
    check: fingerprint,
    fingerprint,
    family: "estado",
    title: `[diar.ia.br] cadastro Kit preso em inactive sem confirmação (double opt-in) — assinante Kit ${orphan.id}`,
    body: [
      "Achado automático do alarme `Diaria-Kit-Doi-Orphan-Guard`",
      "(`scripts/kit-doi-orphan-guard.ts`).",
      "",
      // #16358: repo público — só o id do Kit; o endereço vai no e-mail ao editor.
      `Assinante órfão: id ${orphan.id} no Kit — criado em ${orphan.created_at}, ${orphan.ageHours.toFixed(1)}h atrás.`,
      "",
      "Resgate manual (Ação 1 da issue #6810 — decisão do editor, envia",
      "e-mail real a este assinante):",
      "`POST /v4/forms/{KIT_DOI_FORM_ID}/subscribers/{id}` dispara a",
      "confirmação com atraso.",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando este órfão deixar de",
      `reproduzir por ${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P1",
  };
}

// ─── main ───────────────────────────────────────────────────────────────────

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/kit-doi-orphan-guard.ts",
  booleans: ["dry-run", SHOW_EMAILS_FLAG],
  values: ["to"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");

  let doiFormId: string | undefined;
  try {
    const cfg = JSON.parse(readFileSync(PLATFORM_CONFIG_PATH, "utf8")) as { kit?: { doiFormId?: string } };
    doiFormId = cfg.kit?.doiFormId;
  } catch (e) {
    console.error(`${LOG_PREFIX} não foi possível ler ${PLATFORM_CONFIG_PATH}: ${(e as Error).message}`);
  }
  if (!doiFormId) {
    console.log(`${LOG_PREFIX} platform.config.json → kit.doiFormId ausente — nada a checar (sem form, não há como saber quem foi vinculado).`);
    return;
  }

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    console.log(`${LOG_PREFIX} ${kitConfigResult.reason} — nada a checar.`);
    return;
  }
  const kitConfig = kitConfigResult.config;

  const [inactiveSubscribers, formSubscribers] = await Promise.all([
    listAllKitSubscribers(kitConfig, { status: "inactive" }),
    // #6810: `status: "all"` é o fix do falso positivo sistemático — sem
    // isto o endpoint devolve só quem já CONFIRMOU (default da API do
    // Kit), e um `inactive` vinculado-mas-ainda-não-clicado nunca aparece
    // aqui por construção. Ver a docstring de `listFormSubscribersPage`.
    listAllFormSubscribers(doiFormId, kitConfig, { status: "all" }),
  ]);
  const formSubscriberIds = new Set(formSubscribers.map((s) => s.id));

  console.log(
    `${LOG_PREFIX} ${inactiveSubscribers.length} assinante(s) inactive, ${formSubscriberIds.size} vinculado(s) ao form ${doiFormId}.`,
  );

  const now = new Date();
  const orphans = findKitDoiOrphans(inactiveSubscribers, formSubscriberIds, now);

  console.log(`${LOG_PREFIX} ${orphans.length} órfão(s) pendente(s) (>= 48h, nunca vinculado ao form).`);
  for (const o of orphans) {
    console.log(maskForLog(`${LOG_PREFIX}   - ${o.email_address} (id ${o.id}, ${o.ageHours.toFixed(1)}h)`));
  }

  const state = loadState();

  // Reconcilia issue ANTES de montar o e-mail (o e-mail cita a issue),
  // mesmo padrão de subscribe-redirect-drift-check.ts. Roda toda execução
  // não-dry-run, independente de um e-mail novo disparar nesta rodada.
  const alarmFindings: AlarmFinding[] = orphans.map(toAlarmFinding);
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);
  let issueRefs: Map<string, { issueNumber: number | null; url: string | null; action: string; error?: string }> | undefined;
  let allFindingOutcomes: AlarmFindingOutcome[] = [];

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado.`,
    );
  } else {
    const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    });
    saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
    allFindingOutcomes = findingOutcomes;
    issueRefs = new Map(
      findingOutcomes.map((o) => [
        o.fingerprint,
        { issueNumber: o.issueNumber, url: o.url, action: o.action, error: o.error },
      ]),
    );
    for (const o of findingOutcomes) {
      if (o.action === "failed") {
        console.error(`${LOG_PREFIX} [${o.check}] issue não criada/reusada: ${o.error}`);
      } else {
        console.log(`${LOG_PREFIX} [${o.check}] issue #${o.issueNumber} (${o.action}): ${o.url}`);
      }
    }
  }

  if (isDryRun) {
    if (orphans.length > 0) {
      const { subject, body } = buildKitDoiOrphanAlarmEmail(orphans, now, issueRefs);
      console.log(maskForLog(`${LOG_PREFIX} --dry-run: enviaria e-mail pra ${toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH)}:\n--- subject ---\n${subject}\n--- body ---\n${body}`));
    } else {
      console.log(`${LOG_PREFIX} nenhum e-mail necessário (sem órfão pendente).`);
    }
  } else if (orphans.length > 0) {
    // #7960: `shouldAlarmKitDoiOrphans(state, orphans)` gateava por
    // `computeKitDoiOrphanFingerprint(orphans) !== state.lastAlarmedFingerprint`
    // (fingerprint AGREGADO) — `"dedupe-new-occurrences-only"` sobre TODOS os
    // outcomes reproduz a idempotência: só reenvia quando ao menos 1 órfão é
    // genuinamente NOVO (issue `created`/`reopened`).
    const result = await notifyEditorForOutcomes(
      allFindingOutcomes,
      "acao",
      () => buildKitDoiOrphanAlarmEmail(orphans, now, issueRefs),
      { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
    );
    if (result.qualifying.length === 0) {
      console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário (conjunto já alarmado antes).`);
    } else if (result.emailSent) {
      console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
    } else {
      console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${result.emailError}`);
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum e-mail necessário (sem órfão pendente).`);
  }

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: cursor NÃO avançado.`);
    return;
  }

  const nextFingerprint = orphans.length > 0 ? computeKitDoiOrphanFingerprint(orphans) : null;
  saveState(advanceKitDoiOrphanState(nextFingerprint, now), STATE_PATH);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
