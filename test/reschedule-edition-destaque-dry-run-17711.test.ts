/**
 * #17711: `reschedule-edition-destaque.ts --dry-run=1` reagendava de verdade.
 * A edição 990101 não existe: sem a recusa, `main` para em "Registro ausente"
 * (exit 1) antes de montar qualquer cliente, então o teste não alcança conta
 * nenhuma nem quando regride.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { main } from "../scripts/reschedule-edition-destaque.ts";

const ARGS = ["--reschedule", "990101", "--destaque", "d2", "--at", "15:00"];

async function run(extra: string[]): Promise<{ code: number; err: string }> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { code: await main([...ARGS, ...extra]), err: lines.join("\n") };
  } finally {
    console.error = original;
  }
}

describe("#17711 reschedule-edition-destaque recusa --dry-run com valor", () => {
  for (const extra of [["--dry-run=1"], ["--dry-run=false"], ["--dry-run="], ["--dry-run", "1"], ["--registrar-buffer", "--dry-run=true"]]) {
    it(`${extra.join(" ")} sai 2 antes de ler o registro`, async () => {
      const { code, err } = await run(extra);
      assert.equal(code, 2);
      assert.match(err, /--dry-run recusado com valor/);
      assert.doesNotMatch(err, /Registro ausente/);
    });
  }

  it("--dry-run sem valor segue o fluxo normal", async () => {
    const { code, err } = await run(["--dry-run"]);
    assert.equal(code, 1);
    assert.match(err, /Registro ausente/);
  });
});
