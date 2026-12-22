/**
 * apoios-indisponiveis-alarm.ts (#16268)
 *
 * Com os apoios indisponíveis (`apoiador-ativo.ts`), a limpeza por inatividade
 * não remove ninguém e o único sinal era uma linha no stderr. Aqui isso vira
 * UMA issue de alarme, compartilhada por `evaluate-brevo-diaria.ts` e
 * `sync-kit-frio.ts`, que fecha sozinha na 1ª rodada com os apoios de volta.
 *
 * ## Carência de {@link APOIOS_ALARME_CARENCIA_HORAS}h
 *
 * As duas tarefas rodam no `Diaria-Brevo-Diaria-Evaluate` (05:30 BRT), e quem
 * cria o cache do mês novo é o `Diaria-Apoios-Diff-Alarm` (09:45). No dia 1º,
 * portanto, a rodada das 05:30 acha o mês corrente ausente. O alarme só abre
 * quando a falha persiste desde a 1ª observação por mais que a carência: a
 * virada do mês se resolve antes, uma quebra real alarma na rodada do dia
 * seguinte.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ApoiadoresAtivos } from "./apoiador-ativo.ts";
import {
  applyAlarmReconciliation,
  saveState,
  type AlarmFinding,
  type AlarmIssuesState,
  type GhRunFn,
} from "./alarm-issues.ts";

export const APOIOS_ALARME_CARENCIA_HORAS = 12;
export const APOIOS_ALARME_CHECK = "apoios-indisponiveis-limpeza";

export interface ApoiosAlarmeState {
  /** ISO da 1ª rodada que achou os apoios indisponíveis; `null` = disponíveis. */
  since: string | null;
  issues: AlarmIssuesState;
}

export interface ApoiosAlarmeOptions {
  rootDir: string;
  log: (msg: string) => void;
  now?: Date;
  run?: GhRunFn;
  statePath?: string;
}

/**
 * Motivo que pode ir para uma issue (repo público). O erro de leitura pode
 * citar trecho do arquivo lido (o `JSON.parse` faz isso), então não sai daqui.
 */
export function motivoPublico(reason: string): string {
  if (reason.startsWith("leitura dos apoios falhou")) return "leitura dos apoios falhou (detalhe no stderr da tarefa)";
  return reason.replace(/\S+@\S+/g, "[e-mail]");
}

function finding(reason: string, since: string): AlarmFinding {
  return {
    check: APOIOS_ALARME_CHECK,
    fingerprint: `${APOIOS_ALARME_CHECK}:cache`,
    family: "estado",
    priority: "P2",
    labels: ["bug"],
    title: "Limpeza de inativos suspensa: apoios indisponíveis (#16268)",
    // Motivo que muda com a issue aberta vira comentário, não reuse mudo.
    contentSignature: motivoPublico(reason),
    body:
      `Desde ${since} as limpezas por inatividade não removem ninguém (#16244): os apoios estão indisponíveis.\n\n` +
      `Motivo: ${motivoPublico(reason)}\n\n` +
      "Conserto, na máquina das tarefas (o dry-run já reconsulta a apoia.se):\n\n" +
      "```\nnpx tsx scripts/sync-apoio-nivel-kit.ts\n```\n\n" +
      "Se o motivo persistir, conferir `APOIA_SE_CAMPAIGN` no `.env`, os arquivos em `data/apoia-se/` e o log da " +
      "task `Diaria-Apoios-Diff-Alarm`. A issue fecha sozinha na 1ª rodada com os apoios disponíveis.",
  };
}

function readAlarmeState(path: string): ApoiosAlarmeState {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ApoiosAlarmeState>;
    return { since: typeof raw.since === "string" ? raw.since : null, issues: raw.issues ?? {} };
  } catch {
    return { since: null, issues: {} };
  }
}

/** Abre, mantém ou fecha a issue conforme a leitura dos apoios. Nunca lança. */
export function reconciliarAlarmeApoios(apoiadores: ApoiadoresAtivos, opts: ApoiosAlarmeOptions): void {
  try {
    const now = opts.now ?? new Date();
    const path = opts.statePath ?? resolve(opts.rootDir, "data", "apoia-se", ".indisponivel-alarm-state.json");
    const state = readAlarmeState(path);
    const since = apoiadores.ok ? null : (state.since ?? now.toISOString());

    // O `since` é gravado ANTES do `gh`. Se não grava, a carência nunca
    // venceria: alarma já.
    let persisted = true;
    try {
      if (since !== state.since) saveState<ApoiosAlarmeState>({ since, issues: state.issues }, path);
    } catch (e) {
      persisted = false;
      opts.log(`aviso: estado do alarme de apoios não gravado (${(e as Error).message}).`);
    }

    // Na carência não toca o `gh`: lista vazia fecharia uma issue ainda válida.
    if (since !== null && persisted && now.getTime() - Date.parse(since) < APOIOS_ALARME_CARENCIA_HORAS * 3600 * 1000) return;

    const pending = apoiadores.ok ? [] : [finding(apoiadores.reason, since!)];
    if (pending.length === 0 && Object.keys(state.issues).length === 0) return;
    const { nextState, findingOutcomes } = applyAlarmReconciliation(pending, state.issues, {
      cwd: opts.rootDir,
      closeAfterRuns: 1,
      run: opts.run,
      now,
    });
    for (const o of findingOutcomes) {
      if (o.action === "failed") opts.log(`aviso: issue de alarme dos apoios não aberta (${o.error}).`);
    }
    saveState<ApoiosAlarmeState>({ since, issues: nextState }, path);
  } catch (e) {
    opts.log(`aviso: alarme de apoios indisponíveis falhou (${(e as Error).message}).`);
  }
}
