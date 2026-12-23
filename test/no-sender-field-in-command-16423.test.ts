/**
 * test/no-sender-field-in-command-16423.test.ts (#16423)
 *
 * Nenhuma instrução de agente (`.claude/agents`, `.claude/skills`, `context/`) manda pôr
 * campo de quem mandou um e-mail como argumento de comando. Só lê arquivos.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** Flags cujo valor, num comando, seria um campo de quem mandou o e-mail. */
const SENDER_ARG_RE =
  /--(?:email|e-mail|from|sender|reply-to|name|nome|nickname|apelido|display-from|remetente)(?:\s+|=)["']?(?:\{(?!AAMMDD\}|S\}|antiga\}|dir-do-backup\})|<|\$)/;

/** Não é campo de e-mail recebido: o valor é o filtro que o editor digitou. */
const ALLOWED = [".claude/skills/diaria-newsletter-intake/SKILL.md"];

function listMd(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath, e.name))
    .filter((p) => !p.includes("/worktrees/") && !p.includes("\\worktrees\\"));
}

describe("instruções de agente não põem campo de remetente em comando (#16423)", () => {
  it("o padrão pega as formas que existiam", () => {
    assert.match('x.ts --display-from "{item.displayFrom}"', SENDER_ARG_RE);
    assert.match('--allocate --email {email} --nickname "{apelido}"', SENDER_ARG_RE);
    assert.doesNotMatch("audit.ts --from {AAMMDD} --to {AAMMDD}", SENDER_ARG_RE);
  });

  it(".claude/ e context/ sem ocorrência", () => {
    const hits = [join(root, ".claude", "agents"), join(root, ".claude", "skills"), join(root, "context")]
      .flatMap(listMd)
      .flatMap((path) => {
        const rel = relative(root, path).replace(/\\/g, "/");
        if (ALLOWED.includes(rel)) return [];
        return readFileSync(path, "utf8")
          .split("\n")
          .flatMap((line, i) => (SENDER_ARG_RE.test(line) ? [`${rel}:${i + 1}`] : []));
      });
    assert.deepEqual(hits, []);
  });
});
