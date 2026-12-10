/**
 * multiline-tsx-eval-scan.ts (#15195)
 *
 * Detecta, em playbooks/skills/context, a forma `npx tsx -e "` com o código
 * começando na linha seguinte (script de várias linhas dentro das aspas). No
 * Windows (Git Bash → `npx.cmd`), essa forma sai com exit 0 e nenhuma saída:
 * nada executa (reproduzido em 261210 no Neo). Um passo de playbook escrito
 * assim falha em silêncio — no §0-replies, o acerto do leitor no concurso
 * passava sem número. Script versionado (`npx tsx scripts/X.ts`) ou `-e` de
 * UMA linha não sofrem disso.
 *
 * Pura: recebe o texto, devolve as linhas (1-based) onde a forma aparece.
 */

/** `tsx -e "` / `tsx --eval '` com a aspa como último caractere não-branco da linha. */
const MULTILINE_TSX_EVAL_RE = /\btsx\s+(?:-e|--eval)\s+["'`]\s*$/;

export function findMultilineTsxEval(content: string): number[] {
  const out: number[] = [];
  content.split(/\r?\n/).forEach((line, i) => {
    if (MULTILINE_TSX_EVAL_RE.test(line)) out.push(i + 1);
  });
  return out;
}

/** Diretórios (relativos à raiz) cujos `.md` são instrução executável para agentes. */
export const MULTILINE_TSX_EVAL_SCAN_DIRS = [".claude/agents", ".claude/skills", "context"] as const;
