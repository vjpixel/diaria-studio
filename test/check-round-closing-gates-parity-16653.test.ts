/**
 * Paridade entre os gates do agregador e a Fase 2 das duas skills (#16653).
 * Arquivo próprio porque também roda no `markdown-guards.yml`: o `ci.yml`
 * ignora PR que só muda skill.
 * Só `check-*` e `validate-*` direto em `scripts/` são cobrados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gatesFor } from "../scripts/check-round-closing-gates.ts";

/** `check-*`/`validate-*` citados na Fase 2 que ficam fora de propósito. */
const EXCEPTIONS: Record<string, string> = {
  "check-round-closing-gates.ts": "o próprio agregador",
  "check-overnight-token-instrumentation.ts": "roda depois do emissor, na montagem do relatório",
  "check-pre-dispatch-claim.ts": "libera claim no encerramento",
  "check-session-background-processes.ts": "encerramento, depois do relatório",
};

describe("paridade do agregador de gates com a Fase 2 (#16653)", () => {
  for (const kind of ["overnight", "develop"] as const) {
    it(kind, () => {
      const path = join(import.meta.dirname, "..", ".claude", "skills", `diaria-${kind}`, "SKILL.md");
      const phase = readFileSync(path, "utf8").split(/^## Fase 2/m)[1]!.split(/^## /m)[0]!;
      const cited = new Set([...phase.matchAll(/scripts\/([\w./-]+?\.ts)\b/g)].map((m) => m[1]!));
      const gates = gatesFor(kind).map((g) => g.script);
      assert.deepEqual(
        gates.filter((s) => !cited.has(s)),
        [],
        "gate do agregador que a Fase 2 não cita",
      );
      assert.deepEqual(
        [...cited].filter((s) => /^(check|validate)-/.test(s) && !gates.includes(s) && !(s in EXCEPTIONS)),
        [],
        "gate citado na Fase 2 sem cobertura no agregador nem exceção",
      );
    });
  }
});
