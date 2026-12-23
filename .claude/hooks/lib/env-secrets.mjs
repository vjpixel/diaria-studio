// .claude/hooks/lib/env-secrets.mjs (#16378)
//
// Valores reais do `.env` local, para `findSecrets`/`redactSecrets` pegarem o
// token que não tem formato reconhecível (Buffer, Apoia.se, Tally, segredos
// HMAC nossos). Nunca imprime nem devolve o valor em mensagem: quem consome
// cita só o NOME da variável.
//
// Sem `.env` (CI, clone novo) devolve `[]`: os padrões de formato seguem
// valendo. Em worktree, o `.env` mora no checkout principal.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Tamanho mínimo do valor comparado. Abaixo disso o falso positivo domina. */
export const MIN_ENV_SECRET_LENGTH = 16;

/** Nomes que guardam identificador, endereço ou configuração, não segredo. */
const NOT_SECRET_NAME =
  /(?:_ID|_IDS|_URL|_URI|_PATH|_DIR|_ROOT|_BIN|_PYTHON|_FIELD|_AT|_BASE|_HOSTNAME|_EMAIL|_NAME|_BUCKET|_VERSION|_CAMPAIGN|_URN)$/;
/** Exceções à lista acima: apesar do sufixo, o valor autentica. */
const SECRET_NAME_ANYWAY = /ACCESS_KEY_ID$|WEBHOOK|SECRET/;

/** Pure: pares `{ name, value }` do texto de um `.env` que contam como segredo. */
export function parseEnvSecrets(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const name = m[1];
    let value = m[2].trim();
    const quoted = value.match(/^(["'])(.*)\1/);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "").trim();
    if (value.length < MIN_ENV_SECRET_LENGTH) continue;
    if (NOT_SECRET_NAME.test(name) && !SECRET_NAME_ANYWAY.test(name)) continue;
    // URL sem credencial, caminho de arquivo e número puro são públicos.
    if (/^https?:\/\/[^@?]*$/i.test(value) && !/WEBHOOK|TOKEN|SECRET/.test(name)) continue;
    if (/^(?:[A-Za-z]:[\\/]|~[\\/]|\.{0,2}\/[\w.-]+\/)/.test(value)) continue;
    if (/^\d+$/.test(value)) continue;
    out.push({ name, value });
  }
  return out;
}

/** `.env` do checkout deste módulo e, se for worktree, o do checkout principal. */
export function defaultEnvFiles(moduleUrl = import.meta.url) {
  let self = fileURLToPath(moduleUrl);
  try {
    self = realpathSync(self);
  } catch {
    // segue com o caminho como veio
  }
  const root = resolve(dirname(self), "..", "..", "..");
  const roots = [root];
  try {
    const dotGit = join(root, ".git");
    if (statSync(dotGit).isFile()) {
      // worktree: `gitdir: <principal>/.git/worktrees/<nome>`
      const gitdir = readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim();
      roots.push(resolve(root, gitdir, "..", "..", ".."));
    }
  } catch {
    // sem `.git` legível: só a raiz do módulo
  }
  return roots.map((r) => join(r, ".env"));
}

/** Lê os segredos dos `.env` existentes. `.env` ilegível vira aviso no stderr. */
export function loadEnvSecrets(files = defaultEnvFiles()) {
  const out = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      out.push(...parseEnvSecrets(readFileSync(file, "utf8")));
    } catch (err) {
      process.stderr.write(`env-secrets (#16378): não li ${file}: ${err?.code ?? err?.message}\n`);
    }
  }
  return out;
}
