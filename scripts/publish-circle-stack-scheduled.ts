#!/usr/bin/env tsx
/**
 * publish-circle-stack-scheduled.ts (#11778)
 *
 * Envio AGENDADO do post semanal do Radar de Notícias Stack: task
 * `Diaria-Circle-Stack-Weekly-Publish` (segunda 06:00 BRT, servidor `300`,
 * `scripts/lib/scheduled-tasks.ts`). Lógica pura em `scripts/lib/circle-stack-schedule.ts`.
 *
 * Modos:
 *   (padrão)    execução da task: confere janela + aprovação, roda
 *               `publish-circle-stack.ts --publish-monday {AAMMDD} --publish`
 *               (em processo, sem `--force`, uma vez só), depois — só dentro
 *               da janela e com aprovação válida, qualquer que seja o
 *               resultado do Circle — o e-mail do post aos apoiadores Clube+
 *               pelo Kit (#12538, `publish-circle-stack-email-kit.ts --send`,
 *               que reaplica as travas de conteúdo do Circle), e manda e-mail ao
 *               editor com o resultado em TODOS os casos — Publicado, Ambíguo,
 *               Falhou ou Não enviado.
 *   --approve   grava a aprovação do ciclo (hashes da seleção atual e do Markdown renderizado). Roda no
 *               fim do `/diaria-stack`, com o editor presente. Recusa seleção
 *               fora das regras do canal ou com título não revisado. Depois
 *               (#15391) agenda o e-mail aos apoiadores Clube+ no Kit para o
 *               sábado 12:00 BRT do ciclo (o sábado antes da segunda), ou
 *               agora + 5 min se esse horário já passou, com a seleção
 *               aprovada. Re-aprovação com outra seleção cancela o agendado
 *               (exclusão conferida) e recria; e-mail já saído não se refaz.
 *               Falha do e-mail não desfaz a aprovação do Circle (exit 1).
 *               Na própria segunda (antes das 06:00) não agenda: a task envia
 *               o e-mail, numa máquina só (#15492).
 *   --revoke    apaga a aprovação do ciclo (a task de segunda não envia) e
 *               cancela o e-mail agendado que ainda não saiu (#15391).
 *   --help      uso, sai 0 sem efeito; argv inválido sai 2 sem efeito (#15395).
 *
 * A task de segunda segue chamando o e-mail depois do Circle: com o broadcast
 * agendado na aprovação ela só registra "já agendado"; sem ele (ciclo aprovado
 * antes do #15391, ou agendamento que falhou) é a rede que ainda envia.
 *
 * `--publish-monday AAMMDD` opcional. Sem ele: `--approve`/`--revoke` miram a
 * próxima segunda (a própria data, se hoje é segunda; `--approve` recusa a
 * segunda de hoje a partir das 06:00, #11877); a execução da task mira
 * a segunda de hoje ou a anterior e só envia se hoje FOR essa segunda.
 *
 * E-mail: `sendPushNotification` (`lib/push-notify.ts`) direto, não o
 * `notifyEditor`: a política de e-mail do portão (`urgent_only`) não manda
 * `info`/`acao`, e o editor pediu o aviso também no sucesso.
 *
 * Uso:
 *   npx tsx scripts/publish-circle-stack-scheduled.ts                       (task de segunda)
 *   npx tsx scripts/publish-circle-stack-scheduled.ts --approve --publish-monday 261109
 *   npx tsx scripts/publish-circle-stack-scheduled.ts --revoke --publish-monday 261109
 *   (opcional: --data-root <dir>)
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import {
  currentOrPreviousMondayAAMMDD,
  nextMondayAAMMDD,
  resolveWeeklyLinkedinCycle,
  weeklyLinkedinRelDir,
} from "./lib/weekly-linkedin-cycle.ts";
import { resolveCircleStackState } from "./lib/publish-state.ts";
import { sendPushNotification, type PushMessage, type PushNotifyResult } from "./lib/push-notify.ts";
import { circleStackSelectionViolations, circleStackUnreviewedTitles } from "./lib/circle-stack-select.ts";
import { readUtf8WithContext } from "./lib/read-file-with-context.ts";
import {
  buildCircleStackApproval,
  buildCircleStackOutcomeEmail,
  checkCircleStackApproval,
  circleStackScheduledExitCode,
  classifyCircleStackRun,
  CIRCLE_STACK_APPROVAL_FILE,
  CIRCLE_STACK_PUBLISH_HOUR,
  circleStackBrtDay,
  circleStackWallClock,
  isCircleStackPublishWindow,
  isCircleStackScheduledRunPast,
  type CircleStackScheduledOutcome,
} from "./lib/circle-stack-schedule.ts";
import {
  CircleStackPublishRefusal,
  parseStoredCircleStackSelection,
  readCircleStackPublishedState,
  runCircleStack,
  resolveCircleStackConfig,
} from "./publish-circle-stack.ts";
import {
  cancelScheduledCircleStackEmail,
  readStackEmailRecord,
  resolveStackEmailPaths,
  runCircleStackEmail,
  stackEmailApprovalSendAt,
  type StackEmailCancelResult,
  type StackEmailResult,
} from "./publish-circle-stack-email-kit.ts";
import { StackEmailGuardError, StackEmailIncidentError } from "./lib/circle-stack-email-channel.ts";
import { formatStackEmailBrt } from "./lib/circle-stack-email-render.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * #12538: desfecho do e-mail aos apoiadores Clube+ na execução da task.
 * Tipos distintos porque a instrução ao editor é oposta entre eles: `recusado`
 * e `cancelado` = nada saiu, corrigir e rodar de novo; `incidente` = um
 * broadcast pode estar agendado, conferir o Kit ANTES de qualquer reexecução.
 * `nao-tentado` = o Circle não saiu (sem aprovação, fora da janela), então o
 * e-mail também não.
 */
export type StackEmailOutcome =
  | { kind: "enviado"; broadcastId: number; sendAt: string }
  | { kind: "ja-enviado"; broadcastId: number; sendAt: string; selectionSha256?: string }
  | { kind: "recusado"; reason: string }
  | { kind: "cancelado"; reason: string }
  | { kind: "incidente"; reason: string }
  | { kind: "nao-tentado" };

const STACK_EMAIL_FAILED: ReadonlySet<StackEmailOutcome["kind"]> = new Set(["recusado", "cancelado", "incidente"]);

/** Pure: o desfecho do e-mail pede ação do editor (exit 1, assunto marcado). */
export function stackEmailNeedsAction(o: StackEmailOutcome | null): boolean {
  return o !== null && STACK_EMAIL_FAILED.has(o.kind);
}

/** Converte a execução do publicador do e-mail no desfecho tipado. Nunca lança. */
export async function classifyStackEmailRun(run: () => Promise<StackEmailResult>): Promise<StackEmailOutcome> {
  try {
    const r = await run();
    if (r.kind === "enviado" || r.kind === "ja-enviado") {
      return r.kind === "ja-enviado"
        ? { kind: r.kind, broadcastId: r.record.broadcastId, sendAt: r.record.sendAt, selectionSha256: r.record.selectionSha256 }
        : { kind: r.kind, broadcastId: r.record.broadcastId, sendAt: r.record.sendAt };
    }
    return { kind: "incidente", reason: `resultado inesperado do publicador do e-mail: ${r.kind}` };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof StackEmailGuardError) return { kind: "recusado", reason };
    if (err instanceof StackEmailIncidentError && err.cancelled) return { kind: "cancelado", reason };
    return { kind: "incidente", reason };
  }
}

/**
 * #15391: o desfecho do e-mail a partir do registro do ciclo, sem chamar o
 * Kit: `sent` vira `ja-enviado`; registro ambíguo vira `incidente` (conferir o
 * Kit); sem registro, `null`.
 */
export function stackEmailFromRecord(paths: Pick<CyclePaths, "dataRoot" | "publishMonday">): StackEmailOutcome | null {
  const rec = readStackEmailRecord(resolveStackEmailPaths(paths.dataRoot, paths.publishMonday).publishedPath);
  if (rec.kind === "sent") return { kind: "ja-enviado", broadcastId: rec.record.broadcastId, sendAt: rec.record.sendAt };
  if (rec.kind === "ambiguous") return { kind: "incidente", reason: `estado ambíguo do registro do e-mail: ${rec.reason}` };
  return null;
}

/** Pure (#15391): a linha do `--approve` sobre o e-mail aos apoiadores. */
export function describeApprovalStackEmail(o: StackEmailOutcome, now: Date, approvedSha256?: string): string {
  switch (o.kind) {
    case "enviado":
      return `E-mail aos apoiadores Clube+ (Kit) agendado para ${formatStackEmailBrt(o.sendAt)} (broadcast ${o.broadcastId}).`;
    case "ja-enviado":
      if (approvedSha256 !== undefined && o.selectionSha256 === approvedSha256 && Date.parse(o.sendAt) <= now.getTime()) {
        return `E-mail aos apoiadores Clube+ (Kit) deste ciclo já saiu com esta mesma seleção em ${formatStackEmailBrt(o.sendAt)} (broadcast ${o.broadcastId}). Nada a fazer.`;
      }
      return Date.parse(o.sendAt) > now.getTime()
        ? `E-mail aos apoiadores Clube+ (Kit) já agendado com esta seleção para ${formatStackEmailBrt(o.sendAt)} (broadcast ${o.broadcastId}). Nada a fazer.`
        : `E-mail aos apoiadores Clube+ (Kit) deste ciclo já saiu em ${formatStackEmailBrt(o.sendAt)} (broadcast ${o.broadcastId}): a seleção aprovada agora vale só para o Circle.`;
    case "recusado":
    case "cancelado":
      return (
        `A aprovação do Circle foi gravada, mas o e-mail aos apoiadores Clube+ NÃO foi agendado: ${o.reason}\n` +
        "Corrija a causa e aprove de novo (a task de segunda ainda tenta enviar o e-mail se o ciclo seguir aprovado)."
      );
    case "incidente":
      return (
        `A aprovação do Circle foi gravada, mas o e-mail aos apoiadores Clube+ teve INCIDENTE: ${o.reason}\n` +
        "Confira Broadcasts → Scheduled no Kit antes de aprovar de novo."
      );
    case "nao-tentado":
      return "E-mail aos apoiadores Clube+ não agendado.";
  }
}

/**
 * Pure (#15492): o `--approve` deixa o e-mail aos apoiadores para a task de
 * segunda 06:00? Sim quando a aprovação cai na própria segunda de publicação
 * (em BRT; depois das 06:00 o `approveCircleStackCycle` já recusou).
 *
 * O `--approve` roda no Neo e a task no `300`; a task só sabe que o e-mail já
 * foi agendado pelo registro do ciclo em `data/`, que chega pelo Drive, e o
 * lock é local. Agendando daqui na madrugada de segunda, o Drive pode levar a
 * aprovação ao `300` antes do registro, e a task cria um 2º broadcast: os
 * apoiadores recebem duas vezes. Deixando para a task, uma máquina só escreve
 * o e-mail do ciclo, como antes do #15391. Escolha entre as duas saídas da
 * issue: esta é determinística e não depende de listar broadcasts no Kit.
 */
export function stackEmailApprovalDefersToTask(now: Date, publishMonday: string): boolean {
  return circleStackWallClock(now).aammdd === publishMonday;
}

/** Pure (#15492): a linha do `--approve` quando o e-mail fica para a task de segunda. */
export function describeApprovalStackEmailDeferred(publishMonday: string): string {
  return (
    `E-mail aos apoiadores Clube+ (Kit) NÃO agendado agora: hoje é a segunda de publicação (${publishMonday}) e a task das ` +
    `${String(CIRCLE_STACK_PUBLISH_HOUR).padStart(2, "0")}:00 BRT envia o e-mail junto com o Circle. Agendar daqui, em outra ` +
    "máquina, poderia duplicar o envio (#15492). Um e-mail já agendado antes para este ciclo segue como está."
  );
}

/** Pure (#15391): a linha do `--revoke` sobre o e-mail aos apoiadores. */
export function describeStackEmailCancel(c: StackEmailCancelResult): string {
  switch (c.kind) {
    case "sem-email":
      return "Nenhum e-mail aos apoiadores Clube+ agendado para este ciclo.";
    case "cancelado":
      return `E-mail aos apoiadores Clube+ cancelado (broadcast ${c.broadcastId}, era ${formatStackEmailBrt(c.sendAt)}; exclusão conferida).`;
    case "ja-saiu":
      return `⚠ O e-mail aos apoiadores Clube+ deste ciclo já saiu (broadcast ${c.record.broadcastId}, ${formatStackEmailBrt(c.record.sendAt)}): o --revoke só impede o post no Circle.`;
  }
}

/** Pure (#12538): põe no e-mail do editor o desfecho do canal e-mail (no topo quando pede ação). */
export function appendStackEmailOutcome(
  message: { subject: string; body: string },
  stackEmail: StackEmailOutcome,
  publishMonday: string,
): { subject: string; body: string } {
  const send = `  npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday ${publishMonday} --send`;
  let lines: string[];
  switch (stackEmail.kind) {
    case "enviado":
      lines = [
        `E-mail aos apoiadores Clube+ (Kit): agendado para ${formatStackEmailBrt(stackEmail.sendAt)} (broadcast ${stackEmail.broadcastId}).`,
        "Até esse horário dá para cancelar no painel do Kit (Broadcasts → Scheduled).",
      ];
      break;
    case "ja-enviado":
      lines = [
        `E-mail aos apoiadores Clube+ (Kit): já agendado antes, na aprovação ou num envio à mão (broadcast ${stackEmail.broadcastId}, ${formatStackEmailBrt(stackEmail.sendAt)}). Nada a fazer.`,
      ];
      break;
    case "nao-tentado":
      lines = [
        "E-mail aos apoiadores Clube+ (Kit): também não saiu. Se a semana deve sair, depois de publicar no Circle:",
        send,
      ];
      break;
    case "recusado":
    case "cancelado":
      lines = [
        `E-mail aos apoiadores Clube+ (Kit): NÃO SAIU${stackEmail.kind === "cancelado" ? " (cancelado antes do envio)" : ""}.`,
        stackEmail.reason,
        "",
        "Nenhum e-mail chegou aos apoiadores. O que fazer: corrigir a causa e enviar à mão:",
        send,
      ];
      break;
    case "incidente":
      lines = [
        "E-mail aos apoiadores Clube+ (Kit): INCIDENTE, conferir o Kit agora.",
        stackEmail.reason,
        "",
        "Não reexecute antes de conferir Broadcasts → Scheduled e Sent no Kit. Só use --force depois de confirmar",
        "que nenhum broadcast deste ciclo saiu nem está agendado (o --force cria um broadcast novo).",
      ];
      break;
  }
  if (!stackEmailNeedsAction(stackEmail)) {
    return { subject: message.subject, body: [message.body, "", "---", ...lines].join("\n") };
  }
  const tag = stackEmail.kind === "incidente" ? "e-mail Clube+: INCIDENTE" : "e-mail Clube+: não saiu";
  return { subject: `${message.subject} · ${tag}`, body: [...lines, "", "---", "", message.body].join("\n") };
}

export interface ScheduledCircleStackDeps {
  rootDir: string;
  platformConfig: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Publicador; default `runCircleStack` em processo. Recebe só os args do envio. */
  runPublish?: (argv: string[]) => Promise<void>;
  /** E-mail ao editor; default `sendPushNotification` (fail-soft, nunca lança). */
  sendEmail?: (message: PushMessage) => Promise<PushNotifyResult>;
  /**
   * #12538: e-mail do post aos apoiadores Clube+ (Kit), rodado depois do
   * Circle e só com o ciclo aprovado. Ausente = canal desligado (é o `main()`
   * que liga, com `runCircleStackEmail`); lança em falha/guard.
   */
  runStackEmail?: (paths: CyclePaths) => Promise<StackEmailOutcome>;
  /**
   * #15391: agenda o e-mail aos apoiadores no `--approve` (sábado 12:00 BRT do
   * ciclo, ou agora + 5 min), com a seleção aprovada (`selectionSha256`).
   * Ausente = canal desligado (é o `main()` que liga). Nunca lança.
   */
  scheduleStackEmail?: (paths: CyclePaths, selectionSha256: string) => Promise<StackEmailOutcome>;
  /** #15391: cancela o e-mail agendado no `--revoke`. Ausente = canal desligado. Lança em falha. */
  cancelStackEmail?: (paths: CyclePaths) => Promise<StackEmailCancelResult>;
}

export interface CyclePaths {
  dataRoot: string;
  publishMonday: string;
  cycle: string;
  selectionPath: string;
  approvalPath: string;
  statePath: string;
}

function readIfExists(path: string): string | null {
  // #12554: arquivo só na nuvem (offline) sai com o caminho, não só `UNKNOWN`.
  return existsSync(path) ? readUtf8WithContext(path) : null;
}

export function resolveCyclePaths(dataRoot: string, publishMonday: string): CyclePaths {
  const r = resolveWeeklyLinkedinCycle(publishMonday);
  if (!r) throw new Error(`--publish-monday inválido: ${publishMonday} (esperado AAMMDD)`);
  const internal = join(dataRoot, weeklyLinkedinRelDir(r.cycle), "_internal");
  return {
    dataRoot,
    publishMonday,
    cycle: r.cycle,
    selectionPath: join(internal, "circle-stack-selection.json"),
    approvalPath: join(internal, CIRCLE_STACK_APPROVAL_FILE),
    statePath: join(internal, "circle-stack-published.json"),
  };
}

/** `--approve`: grava a aprovação do ciclo sobre a seleção atual. Lança se a seleção não pode sair. */
export function approveCircleStackCycle(paths: CyclePaths, now: Date, platformConfig: Record<string, unknown> = {}): { approvalPath: string; sha256: string } {
  // #11868: a task só envia o ciclo da própria segunda; aprovar uma segunda já
  // passada grava uma aprovação que nada consome e o editor acha que o post sai.
  // #12110: "hoje" em BRT (fuso do timer), não no relógio do processo.
  const earliest = nextMondayAAMMDD(circleStackBrtDay(now));
  if (paths.publishMonday < earliest) {
    throw new Error(
      `Segunda ${paths.publishMonday} (ciclo ${paths.cycle}) já passou — a task de segunda 06:00 só envia o ciclo da própria segunda, ` +
        `então esta aprovação nunca seria usada. Aprove a próxima segunda (${earliest}) ou publique o ciclo atrasado à mão ` +
        `(publish-circle-stack.ts --publish-monday ${paths.publishMonday} --publish).`,
    );
  }
  // #11877: na própria segunda, depois das 06:00, a execução do dia já saiu
  // (Publicado ou "Não enviado") e o timer não roda de novo — mesma aprovação
  // sem consumidor que o #11868 fechou para a segunda vencida.
  if (isCircleStackScheduledRunPast(now, paths.publishMonday)) {
    throw new Error(
      `O envio agendado de ${paths.publishMonday} às ${String(CIRCLE_STACK_PUBLISH_HOUR).padStart(2, "0")}:00 (ciclo ${paths.cycle}) já rodou hoje ` +
        `e o timer não roda de novo, então esta aprovação nunca seria usada. Publique à mão ` +
        `(publish-circle-stack.ts --publish-monday ${paths.publishMonday} --publish, ou /diaria-stack ${paths.publishMonday} --publish).`,
    );
  }
  const raw = readIfExists(paths.selectionPath);
  if (raw === null) {
    throw new Error(`Seleção do ciclo ${paths.cycle} não existe (${paths.selectionPath}) — rode /diaria-stack antes de aprovar.`);
  }
  const { selection } = parseStoredCircleStackSelection(raw, paths.selectionPath, paths.cycle);
  const problems = [...circleStackSelectionViolations(selection), ...circleStackUnreviewedTitles(selection)];
  if (problems.length > 0) {
    throw new Error(
      `Seleção ${paths.selectionPath} não pode ser aprovada — corrija e aprove de novo:\n` +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
  }
  const state = resolveCircleStackState(readCircleStackPublishedState(paths.statePath), paths.cycle);
  if (state === "published") throw new Error(`Ciclo ${paths.cycle} já publicado na Stack — nada a aprovar.`);
  if (state === "unknown") {
    console.warn(
      `⚠ State do ciclo ${paths.cycle} é ambíguo (${paths.statePath}): a task de segunda vai recusar o envio até alguém conferir o Radar.`,
    );
  }
  const approval = buildCircleStackApproval(paths.cycle, raw, now, { subscribeUrl: resolveCircleStackConfig(platformConfig).subscribeUrl ?? undefined });
  writeFileAtomic(paths.approvalPath, JSON.stringify(approval, null, 2));
  return { approvalPath: paths.approvalPath, sha256: approval.selection_sha256 };
}

/**
 * Execução da task: decide, envia no máximo uma vez, manda o e-mail e devolve
 * o desfecho + exit code. Nunca lança por erro do publicador (vira desfecho).
 */
export async function runScheduledCircleStackPublish(
  paths: CyclePaths,
  deps: ScheduledCircleStackDeps,
): Promise<{
  outcome: CircleStackScheduledOutcome;
  stackEmail: StackEmailOutcome | null;
  emailOk: boolean;
  emailError?: string;
  exitCode: number;
}> {
  const now = deps.now ?? (() => new Date());
  const runStartedAt = now();
  const runPublish =
    deps.runPublish ??
    ((argv: string[]) => runCircleStack(argv, { rootDir: deps.rootDir, platformConfig: deps.platformConfig, env: deps.env }));
  const sendEmail =
    deps.sendEmail ?? ((m: PushMessage) => sendPushNotification(m, { platformConfigPath: join(deps.rootDir, "platform.config.json") }));

  let outcome: CircleStackScheduledOutcome;
  let stackEmail: StackEmailOutcome | null = null;
  // #12110: a janela é a segunda em BRT (o timer usa America/Sao_Paulo), não no
  // fuso do processo — no `300` (Etc/UTC) um catch-up às 22:00 BRT de segunda já
  // seria terça.
  const today = circleStackWallClock(runStartedAt).aammdd;
  if (!isCircleStackPublishWindow(today, paths.publishMonday)) {
    outcome = {
      kind: "nao-enviado",
      reason: `execução em ${today}, fora da segunda de publicação ${paths.publishMonday} (catch-up do timer) — envio atrasado só à mão`,
    };
  } else {
    const approval = checkCircleStackApproval(readIfExists(paths.approvalPath), readIfExists(paths.selectionPath), paths.cycle, { subscribeUrl: resolveCircleStackConfig(deps.platformConfig).subscribeUrl ?? undefined });
    if (!approval.ok) {
      outcome = { kind: "nao-enviado", reason: approval.reason };
    } else {
      // Uma chamada só, sem --force (#11778 item 3): a falha pode ter publicado o post.
      let error: unknown;
      try {
        await runPublish(["--publish-monday", paths.publishMonday, "--publish", "--data-root", paths.dataRoot]);
      } catch (err) {
        error = err;
      }
      outcome = classifyCircleStackRun({
        cycle: paths.cycle,
        runStartedAt,
        stateAfter: readCircleStackPublishedState(paths.statePath),
        error,
        errorIsRefusal: error instanceof CircleStackPublishRefusal,
      });
      // #12538: canal independente do Circle — a aprovação do ciclo é o que
      // autoriza os dois, então o e-mail sai mesmo se o Circle falhou.
      if (deps.runStackEmail) stackEmail = await deps.runStackEmail(paths);
    }
  }

  const email = buildCircleStackOutcomeEmail(outcome, {
    cycle: paths.cycle,
    publishMonday: paths.publishMonday,
    statePath: relative(deps.rootDir, paths.statePath) || paths.statePath,
  });
  // #15391: o e-mail pode ter sido agendado na aprovação (sábado 12:00) mesmo
  // quando o Circle não sai hoje (seleção editada depois, catch-up fora da
  // janela): o registro do ciclo diz, e o aviso não pode afirmar "não saiu".
  if (deps.runStackEmail && stackEmail === null) stackEmail = stackEmailFromRecord(paths) ?? { kind: "nao-tentado" };
  const finalEmail = stackEmail ? appendStackEmailOutcome(email, stackEmail, paths.publishMonday) : email;
  const sent = await sendEmail(finalEmail);
  const exitCode = !sent.ok || stackEmailNeedsAction(stackEmail) ? 1 : circleStackScheduledExitCode(outcome);
  return { outcome, stackEmail, emailOk: sent.ok, emailError: sent.ok ? undefined : sent.error, exitCode };
}

/**
 * #15395: contrato do argv, validado ANTES de qualquer I/O. Sem ele, `--help`
 * era ignorado em silêncio e o script caía no modo padrão (a execução da task:
 * e-mail ao editor e, numa segunda dentro da janela com o ciclo aprovado, o
 * post no Circle e o e-mail aos apoiadores).
 */
export const SCHEDULED_CLI_SPEC: CliSpec = {
  script: "scripts/publish-circle-stack-scheduled.ts",
  booleans: ["approve", "revoke"],
  values: ["publish-monday", "data-root"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/publish-circle-stack-scheduled.ts [--approve | --revoke] [--publish-monday AAMMDD] [--data-root <dir>] [--help | -h]",
    "",
    "Sem --approve/--revoke roda a TASK de segunda (envio REAL ao Circle + e-mail ao editor).",
    "--approve grava a aprovação do ciclo e agenda o e-mail aos apoiadores Clube+ (sábado 12:00 BRT, #15391).",
    "--revoke apaga a aprovação e cancela o e-mail agendado que ainda não saiu.",
    "Flag desconhecida, argumento solto ou flag sem o valor esperado sai 2 sem rodar nada (#15395).",
  ].join("\n"),
};

export async function runScheduledCircleStack(argv: string[], deps: ScheduledCircleStackDeps): Promise<number> {
  const cliExit = applyCliAction(argv, SCHEDULED_CLI_SPEC);
  if (cliExit !== null) return cliExit;
  if (hasFlag(argv, "approve") && hasFlag(argv, "revoke")) {
    console.error("[scripts/publish-circle-stack-scheduled.ts] --approve e --revoke são excludentes.");
    return 2;
  }
  const now = deps.now ?? (() => new Date());
  const dataRoot = resolve(getStringArg(argv, "data-root") ?? deps.rootDir);
  const explicit = getStringArg(argv, "publish-monday", { example: "261109" });
  const approveMode = hasFlag(argv, "approve") || hasFlag(argv, "revoke");
  const brtToday = circleStackBrtDay(now());
  const publishMonday = explicit ?? (approveMode ? nextMondayAAMMDD(brtToday) : currentOrPreviousMondayAAMMDD(brtToday));
  if (!explicit) console.log(`--publish-monday não informado — assumindo ${publishMonday}.`);
  const paths = resolveCyclePaths(dataRoot, publishMonday);

  if (hasFlag(argv, "revoke")) {
    const had = existsSync(paths.approvalPath);
    rmSync(paths.approvalPath, { force: true });
    console.log(had ? `Aprovação do ciclo ${paths.cycle} removida.` : `Ciclo ${paths.cycle} não tinha aprovação.`);
    // #15391: o e-mail agendado na aprovação também não sai.
    if (!deps.cancelStackEmail) return 0;
    try {
      const c = await deps.cancelStackEmail(paths);
      console.log(describeStackEmailCancel(c));
      return 0;
    } catch (err) {
      console.error(`E-mail aos apoiadores Clube+ NÃO cancelado: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (hasFlag(argv, "approve")) {
    const res = approveCircleStackCycle(paths, now(), deps.platformConfig);
    console.log(`Ciclo ${paths.cycle} aprovado para o envio de ${publishMonday} às 06:00 BRT: ${res.approvalPath} (sha256 ${res.sha256.slice(0, 12)}).`);
    console.log("Mudar a seleção ou o Markdown renderizado depois daqui invalida a aprovação; aprove de novo.");
    if (!deps.scheduleStackEmail) return 0;
    // #15492: na própria segunda o e-mail fica com a task (uma máquina só escreve o broadcast).
    if (stackEmailApprovalDefersToTask(now(), publishMonday)) {
      console.log(describeApprovalStackEmailDeferred(publishMonday));
      return 0;
    }
    // #15391: o e-mail aos apoiadores sai no sábado 12:00 BRT (ou na hora, se a aprovação veio depois).
    const email = await deps.scheduleStackEmail(paths, res.sha256);
    const line = describeApprovalStackEmail(email, now(), res.sha256);
    if (stackEmailNeedsAction(email)) {
      console.error(line);
      return 1;
    }
    console.log(line);
    return 0;
  }

  const res = await runScheduledCircleStackPublish(paths, { ...deps, now });
  console.log(JSON.stringify({ cycle: paths.cycle, outcome: res.outcome, stackEmail: res.stackEmail, emailOk: res.emailOk }));
  if (!res.emailOk) console.error(`E-mail ao editor NÃO saiu: ${res.emailError ?? "erro desconhecido"}`);
  return res.exitCode;
}

async function main(): Promise<void> {
  loadProjectEnv(ROOT);
  const code = await runScheduledCircleStack(process.argv.slice(2), {
    rootDir: ROOT,
    platformConfig: JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")),
    env: process.env,
    runStackEmail: (paths) =>
      classifyStackEmailRun(() =>
        runCircleStackEmail({
          rootDir: ROOT,
          dataRoot: paths.dataRoot,
          publishMonday: paths.publishMonday,
          mode: { kind: "send", force: false },
          log: (m) => console.error(`[stack-email] ${m}`),
        }),
      ),
    // #15391: no --approve, o e-mail é agendado para o sábado 12:00 BRT do ciclo.
    scheduleStackEmail: (paths, selectionSha256) =>
      classifyStackEmailRun(() =>
        runCircleStackEmail({
          rootDir: ROOT,
          dataRoot: paths.dataRoot,
          publishMonday: paths.publishMonday,
          mode: {
            kind: "send",
            force: false,
            sendAt: stackEmailApprovalSendAt(paths.publishMonday, new Date()),
            replaceScheduled: true,
            expectedSelectionSha256: selectionSha256,
          },
          log: (m) => console.error(`[stack-email] ${m}`),
        }),
      ),
    cancelStackEmail: (paths) =>
      cancelScheduledCircleStackEmail({
        rootDir: ROOT,
        dataRoot: paths.dataRoot,
        publishMonday: paths.publishMonday,
        log: (m) => console.error(`[stack-email] ${m}`),
      }),
  });
  process.exit(code);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
