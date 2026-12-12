/**
 * Qual `plan.json` recebe o marco de timeline emitido por `log-event.ts` (#15120).
 *
 * As skills mandam `--edition {AAMMDD}` sem sufixo. Numa rodada com colisão
 * de path (`resolve-overnight-plan-path.ts` → `data/overnight/261208b/`), o
 * alvo antigo `data/{agent}/{edition}/plan.json` era o plano da OUTRA sessão
 * do dia (`261208`): os `review_done`/`gate2`/`fix_iteration_*` da rodada
 * sufixada sumiam do plano dela e podiam cair no plano alheio.
 *
 * Regra: o plano é escolhido pelo `session_id` gravado nele, entre as pastas
 * do mesmo dia (`{AAMMDD}` e `{AAMMDD}{sufixo}`). Nunca se escreve num plano
 * cujo `session_id` é de outra sessão.
 *
 * - `--plan` explícito: vale esse arquivo (tem de ser do mesmo dia da
 *   `--edition`, quando ela vem); com sessão conhecida e `session_id`
 *   diferente gravado no plano, recusa.
 * - Sessão conhecida (`--session-id` ou `CLAUDE_CODE_SESSION_ID`): o plano do
 *   dia com o mesmo `session_id`; se mais de um, o da `--edition` exata.
 * - Nenhum plano desta sessão, ou sessão desconhecida: só a pasta exata da
 *   `--edition`, desde que o plano dela não traga o `session_id` de outra
 *   sessão (com sessão conhecida) e, sem sufixo, que ela seja a única rodada
 *   do dia (com irmã sufixada o alvo é ambíguo → não grava). Cobre o plano
 *   legado sem `session_id`.
 *
 * Puro: o disco entra por `deps`.
 */
import { basename, dirname, join, resolve } from "node:path";
import { roundEditionBase } from "./overnight-round-edition.ts";

export interface TimelinePlanTargetDeps {
  /** Nomes das entradas de `dir` (vazio se ausente). */
  listDirs(dir: string): string[];
  /** `true` se o arquivo existe. */
  exists(path: string): boolean;
  /** `session_id` gravado no plano; `null` se ausente/ilegível. */
  readSessionId(planPath: string): string | null;
}

export type TimelinePlanTarget = { ok: true; planPath: string } | { ok: false; reason: string };

export function resolveTimelinePlanTarget(
  opts: { root: string; agent: string; edition: string; sessionId?: string | null; plan?: string | null },
  deps: TimelinePlanTargetDeps,
): TimelinePlanTarget {
  const { root, agent, edition } = opts;
  const sessionId = opts.sessionId?.trim() || null;
  const base = roundEditionBase(edition);
  if (!base) return { ok: false, reason: `--edition ${edition} fora do formato AAMMDD[sufixo]` };
  // `resolve`, não `join` (#15453): todo ramo devolve o mesmo caminho absoluto
  // que o ramo `--plan` (`resolve(root, opts.plan)`). Com `join`, raiz sem
  // letra de drive no Windows (`/r`) ou relativa saía sem resolver.
  const agentDir = resolve(root, "data", agent);

  if (opts.plan) {
    const planPath = resolve(root, opts.plan);
    const runDir = basename(dirname(planPath));
    if (basename(planPath) !== "plan.json" || dirname(dirname(planPath)) !== agentDir || roundEditionBase(runDir) === null) {
      return { ok: false, reason: `--plan ${opts.plan} fora de data/${agent}/AAMMDD[sufixo]/plan.json` };
    }
    if (roundEditionBase(runDir) !== base) {
      return { ok: false, reason: `--plan ${opts.plan} (rodada ${runDir}) é de outro dia que --edition ${edition}` };
    }
    if (!deps.exists(planPath)) return { ok: false, reason: `plano não encontrado: ${planPath}` };
    const owner = deps.readSessionId(planPath);
    if (sessionId && owner && owner !== sessionId) {
      return { ok: false, reason: `--plan ${opts.plan} é da sessão ${owner}, não desta (${sessionId})` };
    }
    return { ok: true, planPath };
  }

  const runs = deps.listDirs(agentDir)
    .filter((name) => roundEditionBase(name) === base)
    .filter((name) => deps.exists(join(agentDir, name, "plan.json")))
    .sort();

  if (sessionId) {
    const mine = runs.filter((name) => deps.readSessionId(join(agentDir, name, "plan.json")) === sessionId);
    if (mine.length > 0) {
      const chosen = mine.includes(edition) ? edition : mine[mine.length - 1];
      return { ok: true, planPath: join(agentDir, chosen, "plan.json") };
    }
  }

  // Sem plano desta sessão (ou sessão desconhecida): só a pasta exata, e só se
  // ela não for de outra sessão nem ambígua entre as rodadas do dia.
  if (!runs.includes(edition)) return { ok: false, reason: `plano não encontrado: data/${agent}/${edition}/plan.json` };
  const owner = deps.readSessionId(join(agentDir, edition, "plan.json"));
  if (sessionId && owner) {
    return { ok: false, reason: `data/${agent}/${edition}/plan.json é da sessão ${owner}, e nenhum plano do dia é desta (${sessionId})` };
  }
  if (edition === base && runs.length > 1) {
    return {
      ok: false,
      reason: `rodadas ${runs.join(", ")} no mesmo dia e sessão desconhecida: alvo ambíguo (passe --session-id ou --plan)`,
    };
  }
  return { ok: true, planPath: join(agentDir, edition, "plan.json") };
}
