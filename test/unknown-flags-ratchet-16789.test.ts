/**
 * #16789: script que escreve em banco, API ou `data/` recusa flag desconhecida
 * antes de rodar (ex.: `applyCliAction`, `scripts/lib/cli-args.ts`). Os que
 * ainda não recusam estão em `fixtures/unknown-flags-ratchet.json`, lista que
 * só encolhe: corrigiu o script, tire-o dela; script novo não entra.
 *
 * A detecção é estática e aproximada: escrita feita só por uma função de
 * `lib/` com nome fora dos padrões abaixo, em script cujo nome não indica
 * escrita, passa despercebida.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const SCRIPTS = resolve(import.meta.dirname, "..", "scripts");
const EXCEPTIONS: string[] = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "fixtures", "unknown-flags-ratchet.json"), "utf8"),
);
/** Tamanho na criação da lista. Só pode diminuir. */
const CEILING = 484;

const WRITES =
  /\b(writeFileSync|writeFileAtomic|appendFileSync|renameSync|rmSync|unlinkSync|copyFileSync)\b|method:\s*["'](POST|PUT|PATCH|DELETE)|\b(brevo|kit)(Post|Put|Patch|Delete)\w*\(|\.run\(|\b(INSERT|DELETE FROM)\b|\bopen\w*Db\(/;
const WRITER_NAME = /^(publish|send|sync|apply|update|close|delete|prune|archive|merge|refresh|backfill|import|push|schedule)-|ingest/;
const ENTRYPOINT = /isMainModule\(|import\.meta\.(url|main)|^(await )?main\(/m;
const REFUSES =
  /\b(applyCliAction|resolveCliAction|findUnknownFlags)\(|from ["']node:util["'][\s\S]*\bparseArgs\(|(flag|argumento|op[çc][ãa]o)(\(s\)|\(ões\)|s)? desconhecid|unknown (flag|arg|argument|option)/i;

/**
 * Sem comentários de linha inteira: citar o helper não é usá-lo. A recusa de
 * --dry-run (#17821) também sai: cita `import.meta.url` sem ser o entrypoint.
 */
const code = (src: string) =>
  src
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/^.*\brefuseDryRunEntrypoint\(.*$/gm, "");

export function isOffender(path: string, src: string): boolean {
  const body = code(src);
  if (!ENTRYPOINT.test(body)) return false;
  if (!WRITES.test(body) && !WRITER_NAME.test(basename(path))) return false;
  return !REFUSES.test(body);
}

const offenders = readdirSync(SCRIPTS, { recursive: true, encoding: "utf8" })
  .map((f) => f.replace(/\\/g, "/"))
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
  .filter((f) => !f.split("/").some((part) => part === "lib" || part === "node_modules" || part === "public"))
  .filter((f) => isOffender(f, readFileSync(join(SCRIPTS, f), "utf8")))
  .sort();

describe("scripts que escrevem recusam flag desconhecida (#16789)", () => {
  it("nenhum script novo sem a recusa", () => {
    assert.deepEqual(
      offenders.filter((f) => !EXCEPTIONS.includes(f)),
      [],
      "use applyCliAction (scripts/lib/cli-args.ts) no topo do main; não acrescente à lista de exceções",
    );
  });

  it("exceção já corrigida ou removida sai da lista", () => {
    assert.deepEqual(EXCEPTIONS.filter((f) => !offenders.includes(f)), []);
  });

  it("a lista de exceções não cresce", () => {
    assert.ok(EXCEPTIONS.length <= CEILING, `${EXCEPTIONS.length} exceções, teto ${CEILING}`);
  });

  it("o detector pega o caso da issue e aceita o corrigido", () => {
    const antes = "const db = openXDb(p);\nif (isMainModule(import.meta.url)) main();";
    assert.ok(isOffender("x.ts", antes));
    assert.ok(isOffender("x.ts", "// applyCliAction(argv)\n" + antes));
    assert.ok(!isOffender("x.ts", "applyCliAction(argv, SPEC);\n" + antes));
  });
});
