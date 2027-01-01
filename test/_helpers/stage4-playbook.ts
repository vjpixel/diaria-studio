/**
 * test/_helpers/stage4-playbook.ts (#14033)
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
 * gate). Ele NÃO entra em `STAGE4_PLAYBOOK_FILES` nem em
 * `readStage4Playbook()`: um teste que pina uma regra de halt/guard/fronteira
 * tem de achá-la no texto que o orchestrator relê a cada turno, e não passar
 * só porque a frase sobrou no fallback (#14944). Asserção sobre prosa rara usa
 * `readStage4PlaybookWithFallback()` ou confere o ponteiro no turno e o texto
 * na seção do fallback.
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

/** Caminhos relativos à raiz do repo dos dois arquivos de turno, na ordem em que o orchestrator lê. */
export const STAGE4_PLAYBOOK_FILES = [
  ".claude/agents/orchestrator-stage-4.md",
  ".claude/agents/orchestrator-stage-4-gate.md",
] as const;

/** Referência sob demanda dos dois arquivos de turno (#14929). */
export const STAGE4_FALLBACK_FILE = "context/orchestrator-stage-4-fallback.md";

/** Cartão de receitas do loop do gate (#14033). */
export const STAGE4_GATE_RECIPES_FILE = "context/stage-4-gate-receitas.md";

/** Texto dos dois arquivos relidos a cada turno do gate (pré-gate + gate), sem o fallback. */
export function readStage4Playbook(root: string = DEFAULT_ROOT): string {
  return STAGE4_PLAYBOOK_FILES.map((p) => readFileSync(resolve(root, p), "utf8")).join("\n");
}

/** Alias explícito de `readStage4Playbook()` (#14929): só o que o orchestrator vê sempre. */
export function readStage4TurnPlaybook(root: string = DEFAULT_ROOT): string {
  return readStage4Playbook(root);
}

/** Só o fallback da Etapa 4 (#14929). */
export function readStage4Fallback(root: string = DEFAULT_ROOT): string {
  return readFileSync(resolve(root, STAGE4_FALLBACK_FILE), "utf8");
}

/**
 * Turno + fallback concatenados (#14944). Só para asserção sobre prosa rara que
 * pode morar em qualquer um dos dois; regra que o orchestrator precisa ver
 * sempre se testa com `readStage4Playbook()`.
 */
export function readStage4PlaybookWithFallback(root: string = DEFAULT_ROOT): string {
  return readStage4Playbook(root) + "\n" + readStage4Fallback(root);
}

/**
 * Texto de uma seção `## ...` do fallback cujo título contém `titleFragment`
 * (até a próxima `## `). Lança se nenhuma ou mais de uma seção casar.
 */
export function readStage4FallbackSection(titleFragment: string, root: string = DEFAULT_ROOT): string {
  const text = readStage4Fallback(root);
  const heads = [...text.matchAll(/^## (.+)$/gm)];
  const hits = heads.filter((m) => m[1].includes(titleFragment));
  if (hits.length !== 1) {
    throw new Error(`fallback da Etapa 4: ${hits.length} seções com "${titleFragment}" no título (esperado 1)`);
  }
  const start = hits[0].index!;
  const next = heads.find((m) => m.index! > start);
  return text.slice(start, next ? next.index : text.length);
}

/**
 * Para asserção sobre prosa rara movida ao fallback (#14944): exige que os
 * arquivos de turno tenham o ponteiro `fallback §{pointer}` e devolve o texto
 * da seção do fallback cujo título contém `sectionTitleFragment`. Lança se o
 * ponteiro sumir do turno ou a seção não existir (o teste falha com a mensagem).
 */
export function readStage4FallbackViaPointer(
  pointer: string,
  sectionTitleFragment: string,
  root: string = DEFAULT_ROOT,
): string {
  const turn = readStage4Playbook(root);
  if (!turn.includes(`fallback §${pointer}`)) {
    throw new Error(`arquivos de turno da Etapa 4 sem o ponteiro "fallback §${pointer}" (#14944)`);
  }
  return readStage4FallbackSection(sectionTitleFragment, root);
}
