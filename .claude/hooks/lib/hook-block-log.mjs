// .claude/hooks/lib/hook-block-log.mjs (#16655)
//
// Registra cada bloqueio de hook em `data/run-log.jsonl` (`message:
// "hook_block"`), para a rotina de limpeza saber quais hooks disparam.
//
// Privacidade: o registro só leva texto que já está no código-fonte (nome do
// hook, motivo da tabela abaixo, nome da constante `*REASON*` quando o motivo é
// exatamente ela). A mensagem de deny NUNCA é gravada: várias interpolam
// comando, caminho ou trecho do input.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hookRunLogEvent, runLogInflightDir, spawnInSlot, spoolHookRunLogLine } from "./hook-run-log.mjs";

/** Motivo fixo por hook que bloqueia. Hook novo que nega entra aqui. */
export const HOOK_BLOCK_MOTIVOS = Object.freeze({
  "inject-session-id": "chamada do session-registry sem --session-id confiável",
  "block-gh-pr-merge-subagent": "merge de PR sem autorização",
  "block-gh-comment-secrets": "texto publicado no GitHub com segredo ou arquivo de corpo recusado",
  "block-branch-checkout-main": "troca de branch no checkout principal",
  "block-pr-create-pii-runtime-artifacts": "PR com dado pessoal ou artefato de runtime",
  "block-pr-create-tsc-failure": "PR com erro de typecheck",
  "block-pr-create-orchestrator-snapshot-stale": "PR com snapshot do orquestrador desatualizado",
  "block-pr-create-test-runner-import": "PR com import de runner de teste",
  "block-unsafe-shared-checkout-ops": "operação destrutiva no checkout compartilhado",
  "block-worktree-bare-push": "git push sem destino em worktree",
  "block-npm-install-node-modules-symlink": "npm install sobre node_modules em symlink",
  "block-worktree-alien-commit": "commit em worktree de outra sessão ou branch",
  "block-continuo-master-commit": "commit em master na sessão continuo",
  "block-handwritten-pr-checks-loop": "laço escrito à mão sobre gh pr checks",
  "block-raw-pr-review-comment": "comentário de review postado sem o helper",
  "block-tsx-test-direct": "teste avulso por tsx --test",
  "block-bash-protected-path-write": "escrita por Bash em caminho protegido",
  "block-pr-create-preflight": "preflight da PR reprovado ou não concluído",
  "block-heavy-model-outside-run-heavy": "modelo pesado fora do run-heavy",
  "block-writer-destaque-write-path": "writer gravando fora do caminho permitido",
  "require-writer-context-reads": "writer sem a leitura obrigatória de contexto",
  "block-askuserquestion-overnight-autonomous": "AskUserQuestion na fase autônoma",
  "block-dispatch-dictated-attribution": "dispatch ditando atribuição de outro modelo",
  "block-text-question-overnight-autonomous": "pergunta em texto na fase autônoma",
  "deny-permission-overnight-autonomous": "pedido de permissão na fase autônoma",
});

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const WRITER = join(LIB_DIR, "hook-block-log-writer.mjs");

/** Checkout principal quando `root` é worktree vinculado. Só disco: sem subprocesso, para não atrasar o deny. */
export function mainCheckoutRoot(root) {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(root, ".git"), "utf8"));
    if (!m) return root;
    const gitdir = resolve(root, m[1]).replaceAll("\\", "/");
    const at = gitdir.indexOf("/.git/worktrees/");
    return at === -1 ? root : resolve(gitdir.slice(0, at));
  } catch {
    return root; // `.git` é diretório (checkout principal) ou não existe
  }
}

/** Sob o test runner só grava com raiz explícita. Só lê o env: seguro no processo que decide. */
export function hookBlockLogDisabled(env = process.env) {
  return !env.DIARIA_HOOK_BLOCK_LOG_ROOT && Boolean(env.NODE_TEST_CONTEXT || env.DIARIA_TEST_SUITE === "1");
}

/**
 * Raiz onde gravar, ou `null` para não gravar. Sob o test runner só grava com
 * `DIARIA_HOOK_BLOCK_LOG_ROOT` (tmpdir do teste). Sem `data/` não cria o
 * diretório: ele é um link para o Drive e um `data/` comum atrapalha criá-lo.
 */
export function hookBlockLogRoot(env = process.env, libDir = LIB_DIR) {
  if (env.DIARIA_HOOK_BLOCK_LOG_ROOT) return env.DIARIA_HOOK_BLOCK_LOG_ROOT;
  if (hookBlockLogDisabled(env)) return null;
  const root = mainCheckoutRoot(join(libDir, "..", "..", ".."));
  return existsSync(join(root, "data")) ? root : null;
}

/**
 * Manda gravar um bloqueio. Nunca lança e nunca toca `data/`: quem grava é um
 * filho `detached` que ninguém espera. Disco travado aqui mataria o hook por
 * timeout, e hook morto LIBERA o comando.
 * @param {string} hook nome do arquivo do hook (com ou sem `.mjs`)
 * @param {unknown} reason texto do deny; só é comparado, nunca gravado
 * @param {Record<string, unknown>} [constants] exports do hook
 */
export function logHookBlock(hook, reason, constants = {}, { env = process.env } = {}) {
  try {
    if (hookBlockLogDisabled(env)) return;
    const name = String(hook).replace(/\.mjs$/, "");
    const codigo =
      Object.keys(constants).find((k) => k.includes("REASON") && typeof constants[k] === "string" && constants[k] === reason) ??
      "dinamico";
    const event = { hook: name, motivo: HOOK_BLOCK_MOTIVOS[name] ?? "sem motivo cadastrado", codigo };
    const failed = spawnInSlot((marker) => [WRITER, JSON.stringify(event), env.DIARIA_HOOK_BLOCK_LOG_ROOT ?? "", marker], {
      dir: runLogInflightDir(),
    });
    if (failed !== null) {
      // Só lê o `.git`: `hookBlockLogRoot` abriria `data/` neste processo.
      const root = env.DIARIA_HOOK_BLOCK_LOG_ROOT || mainCheckoutRoot(join(LIB_DIR, "..", "..", ".."));
      spoolHookRunLogLine(root, hookRunLogEvent(event.hook, "info", "hook_block", event), {
        requireData: !env.DIARIA_HOOK_BLOCK_LOG_ROOT,
      });
    }
  } catch {
    // o registro nunca muda a decisão do hook
  }
}
