/**
 * scripts/lib/reinscricao-ambigua-alarm.ts (#16998)
 *
 * Pedido de saída sem decisão não escreve nada no contato, então a pessoa segue
 * recebendo. Além da lista local, abre UMA issue por id do Kit (sem e-mail).
 * Família `evento`: com o estado local presente, o `gh` não é reconsultado e a
 * issue fechada continua fechada. Sem o estado (perdido ou ilegível), ela é
 * achada pelo marcador e REABERTA.
 * No máximo {@link MAX_ISSUES_AMBIGUO_POR_RODADA} ids sem issue conhecida por
 * execução; o excedente e a falha do `gh` só avisam, e a próxima rodada que
 * vir o mesmo caso tenta de novo.
 */

import { dirname, resolve } from "node:path";
import {
  alarmIssueStateKey,
  ensureAlarmIssue,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  type AlarmFinding,
  type GhRunFn,
} from "./alarm-issues.ts";
import { DEFAULT_DB_PATH } from "./diaria-subscribers-db.ts";
import { registrarAmbiguo, type AmbiguidadeMotivo } from "./reinscricao-apos-saida.ts";

const DATA_DIR = dirname(dirname(DEFAULT_DB_PATH));
const CHECK = "brevo-kit-saida-ambigua";
export const MAX_ISSUES_AMBIGUO_POR_RODADA = 5;
/** Um processo = uma rodada. */
const rodada = { tentativas: 0 };

export interface AvisoAmbiguoOptions {
  /** Lista local; ausente usa a de `registrarAmbiguo`. */
  logPath?: string;
  statePath?: string;
  run?: GhRunFn;
  /** Contador do teto; ausente usa o do processo. */
  budget?: { tentativas: number };
}

export function registrarEAvisarAmbiguo(
  caminho: string,
  kitSubscriberId: number,
  motivo: AmbiguidadeMotivo,
  opts: AvisoAmbiguoOptions = {},
): void {
  registrarAmbiguo(caminho, kitSubscriberId, motivo, opts.logPath);
  try {
    const statePath = opts.statePath ?? resolve(DATA_DIR, "brevo-diaria/.reinscricao-ambigua-alarm-state.json");
    const finding: AlarmFinding = {
      check: CHECK,
      fingerprint: `${CHECK}:${kitSubscriberId}`,
      family: "evento",
      priority: "P2",
      labels: ["bug"],
      title: `Pedido de saída sem decisão: assinante ${kitSubscriberId} do Kit segue ativo (#16998)`,
      body:
        `O assinante de id ${kitSubscriberId} no Kit tem pedido de saída (ou bloqueio) na Brevo e não deu pra decidir ` +
        `se ele se reinscreveu depois (motivo registrado: \`${motivo}\`). Nada foi escrito no contato: ele pode ` +
        "continuar recebendo.\n\nDecisão do editor: conferir o pedido no painel da Brevo e o estado no Kit; se a " +
        "saída vale, descadastrar no Kit. Depois, fechar esta issue. A lista local é " +
        "`data/brevo-diaria/reinscricao-ambigua.jsonl`.",
    };
    const state = loadAlarmIssuesState(statePath);
    const key = alarmIssueStateKey(finding.check, finding.fingerprint);
    const cached = state[key];
    if (!cached) {
      const budget = opts.budget ?? rodada;
      // Conta a tentativa, não o sucesso: também limita as chamadas com o `gh` fora do ar.
      if (budget.tentativas >= MAX_ISSUES_AMBIGUO_POR_RODADA) {
        console.error(`aviso: issue do ambíguo do Kit ${kitSubscriberId} adiada (teto de ${MAX_ISSUES_AMBIGUO_POR_RODADA} por rodada).`);
        return;
      }
      budget.tentativas++;
    }
    const r = ensureAlarmIssue(finding, cached, dirname(DATA_DIR), opts.run);
    if (r.issueNumber === null || r.url === null || r.action === "failed") {
      console.error(`aviso: issue do ambíguo do Kit ${kitSubscriberId} não aberta (${r.error}).`);
      return;
    }
    const routingLabels = r.routingLabels ?? cached?.routingLabels;
    state[key] = {
      issueNumber: r.issueNumber,
      url: r.url,
      missingStreak: 0,
      closedAt: null,
      family: finding.family,
      ...(routingLabels !== undefined ? { routingLabels } : {}),
    };
    saveAlarmIssuesState(state, statePath);
  } catch (e) {
    console.error(`aviso: issue do ambíguo do Kit ${kitSubscriberId} não aberta (${(e as Error).message}).`);
  }
}
