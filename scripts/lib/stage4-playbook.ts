/**
 * scripts/lib/stage4-playbook.ts (#14033)
 *
 * O playbook da Etapa 4 virou dois arquivos: `orchestrator-stage-4.md`
 * (pré-condição e §4a–§4c, pré-gate) e `orchestrator-stage-4-gate.md`
 * (§4d–§4e e a fronteira pós-gate). O cartão de receitas do loop do gate
 * (`context/stage-4-gate-receitas.md`) é consulta, não playbook, e fica fora
 * desta lista.
 *
 * Desde o #14929 a prosa de casos raros, histórico e fallback comando a
 * comando dos dois arquivos mora em `context/orchestrator-stage-4-fallback.md`
 * (lido só por ponteiro `→ fallback §...`, fora do custo fixo por turno do
 * gate). Ele entra no fim da lista: um trecho movido para lá continua achado
 * pelos testes que pinam a instrução.
 *
 * Os testes que pinam texto do playbook leem o conjunto pela
 * `readStage4Playbook()`, na ordem de leitura (pré-gate e depois gate), para
 * que uma asserção sobre uma instrução continue valendo quando ela mudar de
 * arquivo, e asserções de ordem (`indexOf`) sigam comparando posições no
 * texto contínuo.
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Caminhos relativos à raiz do repo, na ordem em que o orchestrator lê. */
export const STAGE4_PLAYBOOK_FILES = [
  ".claude/agents/orchestrator-stage-4.md",
  ".claude/agents/orchestrator-stage-4-gate.md",
  "context/orchestrator-stage-4-fallback.md",
] as const;

/** Referência sob demanda dos dois arquivos de turno (#14929). */
export const STAGE4_FALLBACK_FILE = "context/orchestrator-stage-4-fallback.md";

/** Cartão de receitas do loop do gate (#14033). */
export const STAGE4_GATE_RECIPES_FILE = "context/stage-4-gate-receitas.md";

/**
 * Só os dois arquivos relidos a cada turno do gate (pré-gate + gate), sem o
 * fallback (#14929). Para asserções sobre o que o orchestrator vê sempre, ou
 * que contam ocorrências e não podem somar a cópia de referência do fallback.
 */
export function readStage4TurnPlaybook(root: string = DEFAULT_ROOT): string {
  return STAGE4_PLAYBOOK_FILES.filter((p) => p !== STAGE4_FALLBACK_FILE)
    .map((p) => readFileSync(resolve(root, p), "utf8"))
    .join("\n");
}

/** Texto do playbook da Etapa 4 inteiro (pré-gate + gate + fallback), concatenado. */
export function readStage4Playbook(root: string = DEFAULT_ROOT): string {
  return STAGE4_PLAYBOOK_FILES.map((p) => readFileSync(resolve(root, p), "utf8")).join("\n");
}
