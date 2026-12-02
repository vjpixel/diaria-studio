/**
 * #14653 — `refresh-hashes --step 4` recarimbava o gate 4 (1) sem os
 * invariantes `error` da Etapa 4, (2) com o hash cru do `03-social.md` (URL
 * da edição já resolvida) e (3) sobrescrevendo `previous_hashes` a cada
 * chamada. Os três cenários da issue, com fixture temporária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSentinel, readSentinel } from "../scripts/lib/pipeline-state.ts";
import { checkStage5Freshness } from "../scripts/lib/stage5-freshness.ts";
import { EDITION_REQUIRED_FILES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { runRefreshHashes } from "../scripts/pipeline-sentinel.ts";

const URL_A = "https://diar.ia.br/p/edicao-a";
const URL_B = "https://diar.ia.br/p/edicao-b";

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "refresh-14653-"));
  for (const rel of [...EDITION_REQUIRED_FILES, "02-reviewed.md", "03-social.md"]) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), "original");
  }
  return dir;
}

const pass = () => ({ passed: true, errors: [] });

describe("refresh-hashes (#14653)", () => {
  it("1. roda os invariantes da Etapa 4: placeholder do swap pós-sim recusa o recarimbo", () => {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "02-reviewed.md"), "DESTAQUE 1\n\nTexto aprovado.\n");
      writeSentinel(dir, 4, ["02-reviewed.md", "03-social.md"], { sessionId: "gate" });
      const path = join(dir, "_internal/.step-4-done.json");
      const before = readFileSync(path, "utf8");
      // swap-destaque pós-`sim` deixa o placeholder no texto
      writeFileSync(join(dir, "02-reviewed.md"), "DESTAQUE 1\n\n[RASCUNHO PENDENTE — D1]\n");
      assert.equal(checkStage5Freshness(dir).ok, false);

      assert.throws(
        () => runRefreshHashes(dir, { reason: "ajuste", runInvariants: true }),
        /reviewed-no-pending-placeholder/,
      );
      assert.equal(readFileSync(path, "utf8"), before, "sentinel intocado na recusa");
      assert.equal(checkStage5Freshness(dir).ok, false, "freshness segue acusando");

      // bypass explícito (paridade com o write) grava o motivo
      const { bypassed } = runRefreshHashes(dir, {
        reason: "ajuste",
        runInvariants: true,
        bypassReason: "falso-positivo conhecido",
        checkInvariants: () => ({
          passed: false,
          errors: [{ rule: "x", message: "m", source_issue: "#1", severity: "error" }],
        }),
      });
      assert.equal(bypassed.length, 1);
      assert.equal(readSentinel(dir, 4)!.hash_refresh!.bypass_reason, "falso-positivo conhecido");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2. hash do 03-social.md sai com {edition_url}: troca de URL da Etapa 6 não vira diverged falso", () => {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "03-social.md"), "Leia: {edition_url}\n");
      writeSentinel(dir, 4, ["02-reviewed.md", "03-social.md"]);
      // Etapa 5 resolve a URL A
      writeFileSync(join(dir, "_internal/05-edition-url.txt"), URL_A);
      writeFileSync(join(dir, "03-social.md"), `Leia: ${URL_A}\n`);
      assert.equal(checkStage5Freshness(dir).ok, true);
      // editor ajusta e recarimba
      writeFileSync(join(dir, "03-social.md"), `Leia agora: ${URL_A}\n`);
      runRefreshHashes(dir, { reason: "ajuste do social", runInvariants: true, checkInvariants: pass });
      assert.equal(checkStage5Freshness(dir).ok, true);
      // Etapa 6 troca para B
      writeFileSync(join(dir, "_internal/05-edition-url.txt"), URL_B);
      writeFileSync(join(dir, "03-social.md"), `Leia agora: ${URL_B}\n`);
      const r = checkStage5Freshness(dir);
      assert.equal(r.ok, true, JSON.stringify(r.problems));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2b. 05-edition-url.txt inválido recusa o recarimbo", () => {
    const dir = fixture();
    try {
      writeSentinel(dir, 4, ["02-reviewed.md", "03-social.md"]);
      writeFileSync(join(dir, "_internal/05-edition-url.txt"), "not-a-url");
      assert.throws(() => runRefreshHashes(dir, { reason: "x", runInvariants: false }), /05-edition-url/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("3. previous_hashes guarda o gate original depois do 2º refresh", () => {
    const dir = fixture();
    try {
      writeSentinel(dir, 4, ["02-reviewed.md", "03-social.md"]);
      const original = readSentinel(dir, 4)!.output_hashes;
      writeFileSync(join(dir, "02-reviewed.md"), "ajuste 1");
      runRefreshHashes(dir, { reason: "primeiro", runInvariants: false });
      writeFileSync(join(dir, "02-reviewed.md"), "ajuste 2");
      runRefreshHashes(dir, { reason: "segundo", runInvariants: false });
      const hr = readSentinel(dir, 4)!.hash_refresh!;
      assert.deepEqual(hr.previous_hashes, original);
      assert.equal(hr.reason, "segundo");
      assert.deepEqual(hr.earlier_refreshes?.map((e) => e.reason), ["primeiro"]);
      assert.equal(checkStage5Freshness(dir).ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
