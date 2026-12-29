/**
 * check-pr-create-typecheck.ts (#16726)
 *
 * Typecheck à mão do checkout atual, sem teto, para quando o hook
 * `block-pr-create-tsc-failure.mjs` estoura o prazo e nega o `gh pr create`.
 * Limpo, grava o comprovante que o hook aceita na nova tentativa (30 min,
 * mesmo HEAD e mesma árvore).
 *
 * Uso (cwd no checkout da PR; na ferramenta Bash, timeout de 600000 ms).
 * De uma subpasta, confere e grava para a raiz do checkout:
 *   npx tsx scripts/check-pr-create-typecheck.ts
 *
 * Saída: 0 = limpo, "comprovante gravado" no stderr; 1 = erro de tipo;
 * 3 = nada gravado (o `tsc` não rodou, o git não respondeu ou a árvore mudou
 * durante a conferência). Saída 0 nunca vem sem comprovante.
 */
import { spawnSync } from "node:child_process";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeReceipt, type ReceiptInput } from "./lib/pr-preflight-receipt.mjs";
import { typecheckReceiptInput } from "./lib/pr-typecheck-receipt.mjs";
refuseDryRunEntrypoint(import.meta.url, "check-pr-create-typecheck.ts"); // #17821

export interface TypecheckDeps {
  /** Raiz do checkout: a chave do comprovante é a que o hook usa. */
  root: (cwd: string) => string | null;
  state: (cwd: string) => ReceiptInput | null;
  tsc: (cwd: string) => { status: number | null; output: string };
  write: (input: ReceiptInput) => void;
}

const defaultDeps: TypecheckDeps = {
  root: (cwd) => {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true });
    return r.status === 0 ? r.stdout.trim() || null : null;
  },
  state: (cwd) => typecheckReceiptInput(cwd),
  tsc: (cwd) => {
    // `shell: true` porque `npx` é `.cmd` no Windows; `--no-install` nunca baixa o pacote `tsc`.
    const r = spawnSync("npx --no-install tsc --noEmit", { cwd, encoding: "utf8", shell: true, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`;
    return { status: r.error ? null : r.status, output };
  },
  write: (input) => writeReceipt(input),
};

export function checkTypecheck(cwd: string, deps: TypecheckDeps = defaultDeps): { code: 0 | 1 | 3; message: string } {
  const root = deps.root(cwd);
  if (!root) return { code: 3, message: "comprovante não gravado: este diretório não é um checkout git" };
  const before = deps.state(root);
  if (!before) return { code: 3, message: "comprovante não gravado: estado do git ilegível neste diretório" };
  const { status, output } = deps.tsc(root);
  // Só `error TSxxxx` é erro de tipo; outra saída não zero é ambiente (tsc ausente, processo morto).
  if (status !== 0) {
    return /error TS\d+/.test(output)
      ? { code: 1, message: output }
      : { code: 3, message: `comprovante não gravado: o tsc não rodou (rode npm ci neste worktree)\n${output}` };
  }
  const after = deps.state(root);
  if (!after || after.head !== before.head || after.body !== before.body) {
    return { code: 3, message: "comprovante não gravado: o HEAD ou os arquivos mudaram durante a conferência; rode de novo" };
  }
  try {
    deps.write(after);
  } catch (e) {
    return { code: 3, message: `comprovante não gravado: ${(e as Error).message}` };
  }
  return { code: 0, message: `comprovante gravado (#16726) para ${after.head} em ${root}` };
}

if (isMainModule(import.meta.url)) {
  const { code, message } = checkTypecheck(process.cwd());
  console.error(`check-pr-create-typecheck: ${message}`);
  process.exit(code);
}
