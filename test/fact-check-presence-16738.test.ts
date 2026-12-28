/**
 * #16738: em `--no-gates`, um fact-checker que não rodou não avisava ninguém.
 */
import { describe, it, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkFactCheckPresence,
  FACT_CHECK_WARNING_REL,
  recordFactCheckWarning,
  stage6FactCheckWarning,
} from "../scripts/lib/fact-check-presence.ts";
import { computeContentHash } from "../scripts/lib/fact-check-staleness.ts";
import { computeUnitHashes, readUnitSourceInputs } from "../scripts/lib/fact-check-units.ts";
import { runSentinelCli } from "../scripts/pipeline-sentinel.ts";

const NEWS = "A empresa levantou US$ 10 milhões.\n";
const SOCIAL = "## d1\nLeia em {edition_url}\n";
const UNIT_NEWS =
  "DESTAQUE 1 | MERCADO\n\nTexto um.\n\n---\n\nDESTAQUE 2 | BRASIL\n\nTexto dois.\n\n---\n\nRADAR\n\nUm item.\n";
const UNIT_SOCIAL = "# Social\n## um\nx\n## d1\num\n## d2\ndois\n";
const dirs: string[] = [];

function edition(social = SOCIAL, newsletter = NEWS): string {
  const dir = mkdtempSync(join(tmpdir(), "fc16738-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"));
  writeFileSync(join(dir, "02-reviewed.md"), newsletter);
  writeFileSync(join(dir, "03-social.md"), social);
  return dir;
}

function writeFactCheck(dir: string, newsletter = NEWS, checkedAt = "a"): void {
  writeFileSync(
    join(dir, "_internal", "fact-check.json"),
    JSON.stringify({ claims: [], checked_at: checkedAt, content_hash: computeContentHash(newsletter, SOCIAL) }),
  );
}

/** Edição com carimbo por unidade, como o `run-fact-checker.ts` grava. */
function unitEdition(): string {
  const dir = edition(UNIT_SOCIAL, UNIT_NEWS);
  writeFileSync(
    join(dir, "_internal", "fact-check.json"),
    JSON.stringify({
      claims: [],
      checked_at: "a",
      content_hash: computeContentHash(UNIT_NEWS, UNIT_SOCIAL),
      unit_hashes: computeUnitHashes(UNIT_NEWS, UNIT_SOCIAL, readUnitSourceInputs(join(dir, "_internal"))),
    }),
  );
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("aviso de checagem de fatos (#16738)", () => {
  it("sem fact-check.json avisa; com o arquivo em dia não", () => {
    const dir = edition();
    assert.equal(checkFactCheckPresence(dir)?.kind, "missing");
    writeFactCheck(dir);
    assert.equal(checkFactCheckPresence(dir), null);
  });

  it("content_hash defasado avisa, no plural quando os dois arquivos mudaram", () => {
    const dir = edition();
    writeFactCheck(dir, "texto antigo");
    assert.match(checkFactCheckPresence(dir)?.message ?? "", /02-reviewed\.md mudou depois/);
    writeFileSync(join(dir, "03-social.md"), "## d1\noutro\n");
    assert.match(checkFactCheckPresence(dir)?.message ?? "", /02-reviewed\.md e 03-social\.md mudaram depois/);
  });

  it("saída crua do fact-checker, que a validação recusou, avisa", () => {
    const dir = edition();
    writeFileSync(join(dir, "_internal", "fact-check.json"), JSON.stringify({ claims: [{ foo: 1 }] }));
    assert.equal(checkFactCheckPresence(dir)?.kind, "unvalidated");
    assert.match(stage6FactCheckWarning(dir) ?? "", /não foi validado/);
  });

  it("JSON quebrado ou sem claims[] avisa", () => {
    const dir = edition();
    for (const body of ["{", "{}"]) {
      writeFileSync(join(dir, "_internal", "fact-check.json"), body);
      assert.equal(checkFactCheckPresence(dir)?.kind, "unreadable");
    }
  });

  it("com unit_hashes, espaço no fim não avisa", () => {
    const dir = unitEdition();
    writeFileSync(join(dir, "03-social.md"), `${UNIT_SOCIAL} `);
    assert.equal(checkFactCheckPresence(dir), null);
  });

  it("#16791: item do pool alterado depois da checagem avisa, nas Etapas 4 e 6", () => {
    const dir = unitEdition();
    writeFileSync(join(dir, "02-reviewed.md"), UNIT_NEWS.replace("Um item.", "Outro item."));
    assert.match(recordFactCheckWarning(dir) ?? "", /o texto fora dos destaques \(.*Radar.*\) mudou depois/);
    assert.match(stage6FactCheckWarning(dir) ?? "", /fora dos destaques/);
    writeFileSync(join(dir, "02-reviewed.md"), UNIT_NEWS.replace("Um item.", "Outro.").replace("Texto dois.", "2."));
    assert.match(checkFactCheckPresence(dir)?.message ?? "", /o destaque D2 e o texto fora dos destaques .* mudaram/);
  });

  it("com unit_hashes, a mudança num destaque avisa e diz qual", () => {
    const dir = unitEdition();
    writeFileSync(join(dir, "02-reviewed.md"), UNIT_NEWS.replace("Texto dois.", "Texto 2."));
    assert.match(checkFactCheckPresence(dir)?.message ?? "", /o destaque D2 mudou depois/);
    writeFileSync(join(dir, "03-social.md"), UNIT_SOCIAL.replace("## d1\num", "## d1\noutro"));
    assert.match(checkFactCheckPresence(dir)?.message ?? "", /os destaques D1 e D2 mudaram depois/);
  });

  it("URL da edição resolvida no social não conta como defasagem", () => {
    const url = "https://example.com/p/x";
    const dir = edition(SOCIAL.replace("{edition_url}", url));
    writeFileSync(join(dir, "_internal", "05-edition-url.txt"), url);
    writeFactCheck(dir);
    assert.equal(checkFactCheckPresence(dir), null);
  });

  it("falha ao gravar o aviso não engole a linha", (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = edition();
    mkdirSync(join(dir, FACT_CHECK_WARNING_REL));
    assert.match(recordFactCheckWarning(dir) ?? "", /Checagem de fatos/);
  });

  it("o aviso gravado some quando o fact-check passa a estar em dia", () => {
    const dir = edition();
    assert.ok(recordFactCheckWarning(dir));
    writeFactCheck(dir);
    assert.equal(stage6FactCheckWarning(dir), null);
    assert.equal(recordFactCheckWarning(dir), null);
    assert.equal(existsSync(join(dir, FACT_CHECK_WARNING_REL)), false);
  });

  it("Etapa 6 repete a defasagem vista na Etapa 4, não a que surgiu depois", () => {
    const dir = edition();
    writeFactCheck(dir);
    assert.equal(recordFactCheckWarning(dir), null);
    writeFileSync(join(dir, "02-reviewed.md"), `${NEWS}[vídeo](https://example.com/v)\n`);
    assert.equal(stage6FactCheckWarning(dir), null);
    assert.ok(recordFactCheckWarning(dir));
    assert.match(stage6FactCheckWarning(dir) ?? "", /defasada/);
    writeFactCheck(dir, "outro", "b");
    assert.equal(stage6FactCheckWarning(dir), null);
  });
});

describe("pipeline-sentinel write imprime o aviso (#16738)", () => {
  function write(t: TestContext, step: number): string {
    const cwd = mkdtempSync(join(tmpdir(), "fc16738-cli-"));
    dirs.push(cwd);
    const dir = join(cwd, "data", "editions", "270101");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), NEWS);
    const log = t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "error", () => {});
    // Fora do assunto: o gate de invariantes reprovaria a edição sintética.
    runSentinelCli(
      ["write", "--edition", "270101", "--step", String(step), "--outputs", "02-reviewed.md", "--bypass-reason", "teste"],
      cwd,
    );
    return log.mock.calls.map((c) => String(c.arguments[0])).join("\n");
  }

  for (const step of [4, 6]) {
    it(`Etapa ${step}`, (t) => {
      assert.match(write(t, step), /⚠ Checagem de fatos: _internal\/fact-check\.json ausente/);
    });
  }
});
