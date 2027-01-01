/**
 * multiline-tsx-eval-scan.ts (#15195)
 *
 * Detecta, em playbooks/skills/context, `npx tsx -e "…"` cujo código não fecha
 * a aspa na mesma linha (script de várias linhas dentro das aspas). No
 * Windows (Git Bash → `npx.cmd`), essa forma sai com exit 0 e nenhuma saída:
 * nada executa (reproduzido em 261210 no Neo). Um passo de playbook escrito
 * assim falha em silêncio — no §0-replies, o acerto do leitor no concurso
 * passava sem número. Script versionado (`npx tsx scripts/X.ts`) ou `-e` de
 * UMA linha não sofrem disso.
 *
 * Cobre as duas formas: a aspa como último caractere da linha (`tsx -e "`) e
 * o código começando na mesma linha e seguindo na próxima
 * (`tsx -e "import …;` sem a aspa de fechamento). Em aspa dupla ou crase, aspa
 * escapada com `\` não fecha; em aspa simples `\` é literal.
 *
 * Pura: recebe o texto, devolve as linhas (1-based) onde a forma aparece.
 *
 * @guard-de-teste: varredura de playbooks atrás de `tsx -e` de várias linhas.
 */

const TSX_EVAL_OPEN_RE = /\btsx\s+(?:-e|--eval)\s+(["'`])/g;

/** `true` quando `rest` contém `quote` sem escape (fecha o argumento na mesma linha). */
function closesOnLine(rest: string, quote: string): boolean {
  for (let i = 0; i < rest.length; i++) {
    // Em aspa simples o shell não tem escape: `\` é literal e a aspa fecha.
    if (quote !== "'" && rest[i] === "\\") {
      i++;
      continue;
    }
    if (rest[i] === quote) return true;
  }
  return false;
}

export function findMultilineTsxEval(content: string): number[] {
  const out: number[] = [];
  content.split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(TSX_EVAL_OPEN_RE)) {
      const rest = line.slice((m.index ?? 0) + m[0].length);
      if (!closesOnLine(rest, m[1])) {
        out.push(i + 1);
        return;
      }
    }
  });
  return out;
}

/** Diretórios (relativos à raiz) cujos `.md` são instrução executável para agentes. */
export const MULTILINE_TSX_EVAL_SCAN_DIRS = [".claude/agents", ".claude/skills", "context"] as const;
