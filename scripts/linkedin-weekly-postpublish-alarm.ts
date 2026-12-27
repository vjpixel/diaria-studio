#!/usr/bin/env node
/** #14427: watchdog do resultado da task desktop na máquina que colou o artigo. Nunca publica. */
import { existsSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { run as checkReplicatedAbsence } from "./check-replicated-absence.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { readRunLogText } from "./lib/run-log-segments.ts";
import { brtFireAt, POSTPUBLISH_STARTED_REL, postPublishTaskId } from "./lib/linkedin-weekly-postpublish.ts";

interface Expected { cycle: string; publishMonday: string; fireAt: string; publishTime?: unknown }
type Row = Record<string, unknown>;
export function jsonLines(raw: string): Row[] {
  return raw.split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return { malformed: true }; }
  });
}
/**
 * #14446: o run-log é append-only e guarda lixo histórico (texto cru de scripts antigos). Só conta
 * linha ilegível depois da última linha válida com timestamp <= âncora (a publicação, #14583;
 * o fireAt em marcador sem publishTime): antes dela, a linha não
 * pode ser um evento desta conferência. Sem essa âncora, toda linha ilegível conta.
 */
export function malformedSince(logs: Row[], fire: number): boolean {
  let start = 0;
  logs.forEach((r, i) => {
    if (!r.malformed && Date.parse(String(r.timestamp)) <= fire) start = i + 1;
  });
  return logs.slice(start).some(r => r.malformed);
}
/**
 * #14583: instante a partir do qual um resultado conta como desta semana — a publicação
 * (`publishMonday` + `publishTime` BRT), não o `fireAt`. A task desktop pode rodar minutos antes
 * do `fireAt` (26w48: gravou às 12:47Z, `fireAt` 12:50Z, publicação 12:30Z) e esse resultado é
 * válido. Marcador sem `publishTime` legível cai no `fireAt` (comportamento anterior, mais estrito);
 * nunca passa do `fireAt`.
 */
export function freshSince(expected: Expected, fire: number): number {
  if (typeof expected.publishTime !== "string") return fire;
  let publish: number;
  try { publish = Date.parse(brtFireAt(expected.publishMonday, expected.publishTime, 0)); } catch { return fire; }
  return Number.isFinite(publish) ? Math.min(publish, fire) : fire;
}
/** Avalia só após 3h de tolerância; datas inválidas nunca contam como sucesso. */
export function evaluate(expected: Expected, results: (Row | null)[], rotation: Row[], logs: Row[], now: Date): string[] {
  const fire = Date.parse(expected.fireAt);
  if (!Number.isFinite(fire)) return ["marcador com fireAt inválido"];
  if (now.getTime() < fire + 3 * 3600_000) return [];
  const problems: string[] = [];
  const since = freshSince(expected, fire);
  const fresh = (r: Row | null): r is Row => !!r && Date.parse(String(r.em)) > since;
  results.forEach((r, i) => {
    if (!fresh(r)) problems.push(`${i === 0 ? "ln-feed-post-mention.json" : "ln-article-mention.json"}: resultado ausente, inválido ou anterior à publicação`);
  });
  const date = expected.publishMonday;
  const iso = /^\d{6}$/.test(date) ? `20${date.slice(0, 2)}-${date.slice(2, 4)}-${date.slice(4, 6)}` : date;
  // #14446: menção do post reprovada (resultado fresco com ok !== true) é o caminho em que o
  // roteiro manda NÃO gravar o --record e mandar o --alert. A task rodou e avisou; falha do envio
  // já aparece como evento error abaixo. Só a falta do registro com menção aprovada é problema.
  const feed = results[0];
  const mentionRejected = fresh(feed) && feed.ok !== true;
  if (!mentionRejected && !rotation.some(r => r.kind === "linkedin_article" && (r.date === date || r.date === iso))) problems.push("registro linkedin_article da segunda ausente");
  if (logs.some(r => r.agent === "linkedin-weekly-postpublish-check" && r.level === "error" && (r.details as Row | undefined)?.cycle === expected.cycle && Date.parse(String(r.timestamp)) > since)) problems.push("evento error da conferência após a publicação (o alerta pode não ter sido entregue)");
  if (rotation.some(r => r.malformed) || malformedSince(logs, since)) problems.push("jsonl ilegível: não foi possível conferir todos os registros");
  return problems;
}

/**
 * #14621: diz ao editor POR QUE os resultados faltam, com o sinal que o 300 tem: o marcador de
 * início que a task grava no Passo 0 (`ln-postpublish-started.json`, antes do Chrome) e os
 * dois resultados. Em 30/11 (26w48) a task morreu no prompt de permissão do `computer` e o
 * e-mail só dizia "resultado ausente". Só chamada quando `evaluate` achou problema.
 */
export function diagnoseRun(expected: Expected, started: Row | null, results: (Row | null)[], now?: Date): string {
  const fire = Date.parse(expected.fireAt);
  const since = freshSince(expected, fire);
  const fresh = (r: Row | null) => !!r && Date.parse(String(r.em)) > since;
  const [feed, article] = results.map(fresh);
  if (feed && article) return "Diagnóstico: a task rodou e gravou os dois resultados; o problema está nos itens acima.";
  const where = `Conferir no app Claude desktop da máquina que colou o artigo (em geral o Neo) (tasks agendadas, histórico da ${postPublishTaskId(expected.cycle)}) como a run terminou.`;
  if (fresh(started)) {
    const at = String(started!.em);
    const stop = feed
      ? "conferiu a menção e parou antes de gravar a âncora do artigo"
      : "parou antes de gravar a conferência da menção";
    return [
      `Diagnóstico: a task COMEÇOU (${at}) e ${stop}.`,
      "Causas prováveis: run interrompida em prompt de permissão (ferramenta do Chrome fora da allowlist; ninguém para aprovar), Chrome desconectado ou deslogado, ou erro no meio.",
      "Se o artigo não tinha saído, a task manda e-mail próprio (\"não apareceu publicado\"): confira a caixa antes.",
      where,
    ].join(" ");
  }
  // #16090: o alarme não enxerga a máquina da task; o que ele sabe é o instante esperado, o marcador (ausente ou de outra
  // semana) e a hora de agora. Cada causa abaixo é provável, nenhuma é confirmada daqui: o texto diz onde conferir.
  const late = now && Number.isFinite(fire) ? `, ${Math.max(0, Math.round((now.getTime() - fire) / 60_000))} min depois do horário esperado` : "";
  const stale = started && typeof started.em === "string" ? ` Há um marcador de início, mas de ${started.em}, anterior à publicação: é de outra run, não desta.` : "";
  return [
    `Diagnóstico: sem marcador de início da task (ln-postpublish-started.json) posterior à publicação${late}.${stale}`,
    "Causas prováveis: a task não rodou (app desktop fechado, máquina desligada ou dormindo, task não criada) ou o marcador ainda não replicou para o 300.",
    "O marcador é a 1ª coisa que a task grava (Passo 0, comando Bash, antes do Chrome): sem ele, a run nem chegou ali. Isso cobre, como hipótese ainda não verificada, também o prompt de permissão no 1º comando (Bash/escrita) que ninguém aprovou, e a task criada sem o modo de permissão do roteiro.",
    `Para separar, na máquina que colou o artigo (em geral o Neo): (1) o app Claude desktop estava aberto e a máquina acordada às ${expected.fireAt}? (2) a ${postPublishTaskId(expected.cycle)} aparece nas tasks agendadas, com a próxima execução no horário certo? (3) o histórico dela mostra uma run parada num pedido de permissão (aprove ou ajuste a task) ou nenhuma run?`,
    "Se a run nunca aconteceu, a conferência é manual (caminho abaixo); para as próximas semanas, abra o app antes do horário da task.",
    where,
  ].join(" ");
}

function readJson(path: string): Row | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
export async function run(root: string, dryRun: boolean, now = new Date(), send = sendPushNotification): Promise<number> {
  const weekly = resolve(root, "data/weekly");
  if (!existsSync(weekly)) {
    console.error(checkReplicatedAbsence(["--file", "data/weekly"], root).output);
    return 1;
  }
  const readLines = (path: string) => existsSync(path) ? jsonLines(readFileSync(path, "utf8")) : [];
  let exitCode = 0;
  for (const cycle of readdirSync(weekly).filter(c => /^\d{2}w\d{2}$/.test(c))) {
    const internal = resolve(weekly, cycle, "_internal");
    const marker = readJson(resolve(internal, "ln-postpublish-expected.json"));
    if (!marker) {
      if (existsSync(resolve(internal, "ln-postpublish-expected.json"))) {
        console.error(`marcador ilegível: ${cycle}`); exitCode = 1;
      }
      continue; // Sem contrato de task criada, não inventa expectativa.
    }
    if (marker.cycle !== cycle || typeof marker.publishMonday !== "string" || !/^\d{6}$/.test(marker.publishMonday) || typeof marker.fireAt !== "string") {
      console.error(`marcador inválido: ${cycle}`); exitCode = 1; continue;
    }
    const expected = marker as unknown as Expected;
    const statePath = resolve(internal, "ln-postpublish-alarm-sent.json");
    // #14447: com o timer a cada 2h, ciclo já avisado não é reavaliado nem reimprime o corpo no log.
    if (!dryRun && readJson(statePath)?.fireAt === expected.fireAt) continue;
    const paths = ["ln-feed-post-mention.json", "ln-article-mention.json"].map(p => resolve(internal, p));
    const rotationPath = resolve(root, "data/social-schedule-rotation.jsonl");
    const results = paths.map(readJson);
    const problems = evaluate(expected, results, readLines(rotationPath), jsonLines(readRunLogText(resolve(root, "data/run-log.jsonl"))), now);
    if (!problems.length) continue;
    const evidence = [...paths, rotationPath].filter(p => !existsSync(p)).map(p => checkReplicatedAbsence(["--file", p], root).output);
    const body = [
      `Ciclo ${cycle}, task esperada em ${expected.fireAt}.`, ...problems,
      diagnoseRun(expected, readJson(resolve(weekly, cycle, POSTPUBLISH_STARTED_REL)), results, now),
      ...evidence,
      "O 300 recebe data/ por sync: falta local não prova que a task não rodou na máquina que colou o artigo (em geral o Neo). Confirme os arquivos nela e o sync antes de concluir ausência.",
      "Caminho manual na máquina que colou o artigo (em geral o Neo): abrir o LinkedIn logado e seguir .claude/skills/diaria-linkedin-semanal/postpublish-check-task.md; conferir post de feed e artigo, registrar o horário com social-schedule-rotation.ts --record --kind linkedin_article --time HH:MM (artigo publicado direto, sem agendar: acrescentar --published-direct, #16091) e repetir --alert se necessário.",
    ].join("\n\n");
    console.log(body);
    if (dryRun) continue;
    const sent = await send({ subject: `[diar.ia.br] LinkedIn semanal ${cycle}: conferência pendente ou alerta falhou`, body }, { platformConfigPath: resolve(root, "platform.config.json") });
    if (!sent.ok) { console.error(sent.error); exitCode = 1; continue; }
    mkdirSync(internal, { recursive: true });
    writeFileAtomic(statePath, JSON.stringify({ fireAt: expected.fireAt, em: now.toISOString() }) + "\n");
  }
  return exitCode;
}
if (isMainModule(import.meta.url)) {
  const action = applyCliAction(process.argv.slice(2), { script: "scripts/linkedin-weekly-postpublish-alarm.ts", booleans: ["dry-run"], values: [] });
  if (action !== null) process.exitCode = action;
  else {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    loadProjectEnv(root);
    run(root, hasFlag(process.argv.slice(2), "dry-run")).then(code => { process.exitCode = code; }).catch(e => { console.error(e); process.exitCode = 1; });
  }
}
