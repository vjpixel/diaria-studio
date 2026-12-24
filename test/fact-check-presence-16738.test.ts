/**
 * #16738: em `--no-gates`, um fact-checker que não rodou não avisava ninguém.
 */
import { describe, it, afterEach } from "node:test";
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
import { getRulesForStage } from "../scripts/lib/invariant-checks/index.ts";
import { printFactCheckWarning } from "../scripts/pipeline-sentinel.ts";

const NEWS = "A empresa levantou US$ 10 milhões.\n";
const SOCIAL = "## d1\nLeia em {edition_url}\n";
const dirs: string[] = [];

function edition(social = SOCIAL): string {
  const dir = mkdtempSync(join(tmpdir(), "fc16738-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"));
  writeFileSync(join(dir, "02-reviewed.md"), NEWS);
  writeFileSync(join(dir, "03-social.md"), social);
  return dir;
}

function writeFactCheck(dir: string, newsletter = NEWS, checkedAt = "a"): void {
  writeFileSync(
    join(dir, "_internal", "fact-check.json"),
    JSON.stringify({ claims: [], checked_at: checkedAt, content_hash: computeContentHash(newsletter, SOCIAL) }),
  );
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

  it("content_hash defasado avisa", () => {
    const dir = edition();
    writeFactCheck(dir, "texto antigo");
    assert.equal(checkFactCheckPresence(dir)?.kind, "stale");
  });

  it("JSON quebrado ou sem claims[] avisa", () => {
    const dir = edition();
    for (const body of ["{", "{}"]) {
      writeFileSync(join(dir, "_internal", "fact-check.json"), body);
      assert.equal(checkFactCheckPresence(dir)?.kind, "unreadable");
    }
  });

  it("URL da edição resolvida no social não conta como defasagem", () => {
    const url = "https://example.com/p/x";
    const dir = edition(SOCIAL.replace("{edition_url}", url));
    writeFileSync(join(dir, "_internal", "05-edition-url.txt"), url);
    writeFactCheck(dir);
    assert.equal(checkFactCheckPresence(dir), null);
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

  it("invariante só roda com phase post-fact-check", () => {
    const ids = (phase?: "post-fact-check") => getRulesForStage(4, { phase }).map((r) => r.id);
    assert.ok(!ids().includes("fact-check-present"));
    const rule = getRulesForStage(4, { phase: "post-fact-check" }).find((r) => r.id === "fact-check-present");
    assert.equal(rule?.run(edition())[0]?.severity, "warning");
  });

  it("o sentinel imprime a linha nas Etapas 4 e 6", (t) => {
    const log = t.mock.method(console, "log", () => {});
    const dir = edition();
    printFactCheckWarning(dir, 4);
    printFactCheckWarning(dir, 6);
    printFactCheckWarning(dir, 5);
    assert.equal(log.mock.callCount(), 2);
    assert.match(String(log.mock.calls[0].arguments[0]), /Checagem de fatos/);
  });
});
