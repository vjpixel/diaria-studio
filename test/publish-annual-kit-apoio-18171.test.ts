/**
 * test/publish-annual-kit-apoio-18171.test.ts (#18171)
 *
 * O e-mail completo leva o texto inteiro à base toda: quando a página exige
 * apoio, o script recusa antes de qualquer chamada ao Kit. `fetch` é stub.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/publish-annual-kit.ts";

function draft(aniversario: boolean): string {
  const theme = (n: number) =>
    [`**TEMA ${n} | TEMA**`, "", `Título ${n}`, "", `Parágrafo com [fato](https://exemplo.com/${n}).`, "", "Segundo.", "", "O fio condutor:", "Fio.", ""].join("\n");
  return [
    "**ASSUNTO (3 OPÇÕES)**", "1. Um ano de IA", "2. Outro", "3. Mais um", "",
    "**PREVIEW**", "", "O que mudou no período.", "",
    "**INTRO**", "", "O ano foi assim.", "",
    ...(aniversario ? ["**ANIVERSÁRIO**", "", "Saíram 256 edições.", ""] : []),
    theme(1), theme(2), theme(3),
    "**PREVISÕES**", "", "Saem do próprio período.", "", "1. Algo acontece.", "",
    "**PARA ENCERRAR**", "", "Até a próxima.", "",
  ].join("\n");
}

async function run(slug: string, flags: string[]) {
  const root = mkdtempSync(join(tmpdir(), "anual-kit-18171-"));
  const annual = join(root, "data/annual", slug);
  mkdirSync(join(annual, "_internal"), { recursive: true });
  writeFileSync(join(annual, "draft.md"), draft(slug.endsWith("aniversario")));
  writeFileSync(join(root, "platform.config.json"), "{}");

  const realFetch = globalThis.fetch;
  const realWrite = process.stderr.write.bind(process.stderr);
  const realKey = process.env.KIT_API_KEY;
  let calls = 0;
  let log = "";
  globalThis.fetch = (async () => {
    calls++;
    return new Response("{}", { status: 401 });
  }) as typeof fetch;
  process.env.KIT_API_KEY = "chave-falsa";
  process.stderr.write = ((chunk: string) => ((log += chunk), true)) as typeof process.stderr.write;
  let exitCode: typeof process.exitCode;
  try {
    // Fora do caso recusado, o stub devolve 401 e o `createBroadcast` lança.
    await main(["--slug", slug, ...flags], root).catch(() => {});
    exitCode = process.exitCode;
    return { calls, log, exitCode, preview: existsSync(join(annual, "_internal/04-preview.html")) };
  } finally {
    process.exitCode = 0;
    globalThis.fetch = realFetch;
    process.stderr.write = realWrite;
    if (realKey === undefined) delete process.env.KIT_API_KEY;
    else process.env.KIT_API_KEY = realKey;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("publish-annual-kit — página só para apoiadores (#18171)", () => {
  for (const flags of [[], ["--send-test"]]) {
    it(`2026-janeiro ${flags.join(" ")}: recusa sem chamar o Kit`, async () => {
      const r = await run("2026-janeiro", flags);
      assert.equal(r.exitCode, 4);
      assert.equal(r.calls, 0);
      assert.equal(r.preview, false);
      assert.match(r.log, /#18120/);
    });
  }

  it("2026-janeiro --dry-run grava o preview, com aviso", async () => {
    const r = await run("2026-janeiro", ["--dry-run"]);
    assert.equal(r.calls, 0, r.log);
    assert.equal(r.preview, true, r.log);
    assert.match(r.log, /aviso: a página de 2026-janeiro/);
  });

  it("2026-aniversario (cadastro grátis) segue chamando o Kit", async () => {
    const r = await run("2026-aniversario", []);
    assert.ok(r.calls > 0, r.log);
    assert.doesNotMatch(r.log, /#18120/);
  });
});
