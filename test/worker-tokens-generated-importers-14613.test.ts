/**
 * #14613: `generate-worker-tokens.ts` só escreve `ds-tokens.generated.ts` em
 * Worker que o importa. O brevo-dashboard ficou com o arquivo órfão depois do
 * #13994 (render movido para scripts/lib/shared/, lendo design-tokens.ts
 * direto) — o gerador seguia escrevendo e só o teste de drift o lia.
 *
 * Trava os dois sentidos: alvo do gerador sem importador (órfão) e importador
 * sem alvo (o arquivo ficaria sem regeneração e driftaria).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_OUT_DIRS } from "../scripts/generate-worker-tokens.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMPORT_RE = /from\s+["']\.\/ds-tokens\.generated(?:\.ts)?["']/;

function srcDirsImportingTokens(): string[] {
  const out: string[] = [];
  for (const worker of readdirSync(join(ROOT, "workers"))) {
    const src = join(ROOT, "workers", worker, "src");
    if (!existsSync(src) || !statSync(src).isDirectory()) continue;
    const imports = readdirSync(src)
      .filter((f) => f.endsWith(".ts") && f !== "ds-tokens.generated.ts")
      .some((f) => IMPORT_RE.test(readFileSync(join(src, f), "utf8")));
    if (imports) out.push(`workers/${worker}/src`);
  }
  return out.sort();
}

describe("ds-tokens.generated.ts: alvos do gerador = Workers que importam (#14613)", () => {
  it("todo alvo do gerador tem importador, e todo importador é alvo", () => {
    assert.deepEqual([...DEFAULT_OUT_DIRS].sort(), srcDirsImportingTokens());
  });

  it("o brevo-dashboard não carrega mais o arquivo gerado", () => {
    assert.equal(existsSync(join(ROOT, "workers/brevo-dashboard/src/ds-tokens.generated.ts")), false);
    assert.doesNotMatch(readFileSync(join(ROOT, "workers/brevo-dashboard/wrangler.toml"), "utf8"), /generate-worker-tokens/);
  });
});
