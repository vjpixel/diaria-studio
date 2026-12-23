// scripts/hooks/pre-push-scan.mjs (#16378)
//
// Corpo do pre-push: passa a mensagem e as linhas ADICIONADAS de cada commit
// que sai pelo mesmo `findSecrets` do guard de texto publicado (padrões de
// provedor + valores do `.env`). Falha do git recusa o push. Escape
// consciente: `git push --no-verify`.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { findSecrets } from "../../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets } from "../../.claude/hooks/lib/env-secrets.mjs";

const ZERO = /^0+$/;

function runGit(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} falhou: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout;
}

// `--diff-merges=remerge`: de um merge entra só o que difere do merge automático
// (resolução de conflito), nunca o que veio limpo do outro lado.

/** Só mensagem e linhas `+`: remover um segredo antigo não pode travar o push. */
export function addedText(log) {
  const out = [];
  let inDiff = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("diff --git ")) inDiff = true;
    else if (line === "\u0001commit") inDiff = false;
    else if (!inDiff) out.push(line);
    else if (line.startsWith("+") && !line.startsWith("+++")) out.push(line.slice(1));
  }
  return out.join("\n");
}

/** Segredos nos commits descritos pelo stdin do pre-push. */
export function scanPush(stdin, { remote = "origin", cwd, envSecrets = [], git = runGit } = {}) {
  const found = new Set();
  for (const line of stdin.split("\n")) {
    const [localRef, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localRef || !localSha || ZERO.test(localSha)) continue; // deleção
    // commit já publicado em algum ref do remoto (master trazido por merge) fica de fora
    const range = [localSha, "--not", `--remotes=${remote}`];
    if (remoteSha && !ZERO.test(remoteSha)) {
      try {
        git(["cat-file", "-e", `${remoteSha}^{commit}`], cwd);
        range.splice(2, 0, remoteSha);
      } catch {
        // sha do remoto desconhecido aqui: ficam só os refs remotos
      }
    }
    const log = git(["log", "--no-color", "--no-ext-diff", "--no-textconv", "--format=%x01commit%n%B", "-p", "--diff-merges=remerge", ...range, "--"], cwd);
    for (const n of findSecrets(addedText(log), envSecrets)) found.add(n);
  }
  return [...found];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    let found;
    try {
      found = scanPush(raw, { remote: process.argv[2], envSecrets: loadEnvSecrets() });
    } catch (err) {
      console.error(`pre-push (#16378): não consegui checar os commits: ${err?.message ?? err}`);
      process.exit(1);
    }
    if (found.length === 0) return;
    console.error(
      `pre-push (#16378): push recusado, os commits parecem carregar segredo (${found.join(", ")}). ` +
        "O repositório é público: tire o valor dos commits antes de enviar (falso positivo: git push --no-verify).",
    );
    process.exit(1);
  });
}
