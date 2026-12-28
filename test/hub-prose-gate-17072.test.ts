/**
 * #17072: PR de prosa de hub só mergeia com fact-check aprovado sobre o mesmo
 * texto. #17080: resumo e gate do relatório saem dos itens.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHubProsePr, hubProseSha256, normalizeHubFactReport, type GhExec } from "../scripts/lib/hub-prose-gate.ts";
import { extractHubFacts } from "../scripts/extract-hub-facts.ts";

const HUB = "scripts/lib/hubs/brasil-regulacao.ts";
const BASE = 'const UPDATED_DATE = "2026-12-01";\nconst p = "antes";\n';
const HEAD = 'const UPDATED_DATE = "2026-12-02";\nconst p = "depois";\n';

// Formas do REST do GitHub (conferidas ao vivo na PR 17068):
// https://docs.github.com/en/rest/pulls/pulls (head.sha, base.ref, files[].filename)
// https://docs.github.com/en/rest/repos/contents (media type raw devolve o arquivo cru)
// https://docs.github.com/en/rest/commits/commits#compare-two-commits (merge_base_commit.sha)
function fakeGh(files: string[], head: string | null = HEAD, base = BASE, fork = base) {
  const calls: string[][] = [];
  const gh: GhExec = (args) => {
    calls.push(args);
    const ok = (stdout: string) => ({ ok: true, stdout, stderr: "" });
    const url = args[1];
    if (url.endsWith("/files")) return ok(files.join("\n") + "\n");
    if (url.endsWith("/pulls/7")) return ok(JSON.stringify({ head: "abc", base: "master" }));
    if (url.includes("/compare/")) return ok("fork\n");
    const content = url.endsWith("ref=abc") ? head : url.endsWith("ref=fork") ? fork : base;
    return content === null ? { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : ok(content);
  };
  return { gh, calls };
}

function dirWith(report?: object, approvals?: object): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-prose-gate-"));
  if (report) writeFileSync(join(dir, "brasil-regulacao-report.json"), JSON.stringify(report));
  if (approvals) writeFileSync(join(dir, "brasil-regulacao-approvals.json"), JSON.stringify(approvals));
  return dir;
}

const okClaim = { claim_id: "s0p0c0", verdict: "SUSTAINED" };
const badClaim = { claim_id: "s0p0c1", verdict: "DIVERGENT" };
const sha = hubProseSha256(HEAD);

describe("checkHubProsePr (#17072)", () => {
  const run = (dir: string, gh = fakeGh([HUB]).gh) => checkHubProsePr(gh, 7, { dir });

  it("sem relatório bloqueia", () => {
    const r = run(dirWith());
    assert.equal(r.blocked, true);
    assert.match(r.reason, /sem relatório/);
  });

  it("relatório de outro texto, ou sem hash, bloqueia", () => {
    assert.equal(run(dirWith({ claims: [okClaim], contradictions: [], prose_sha256: hubProseSha256(BASE) })).blocked, true);
    assert.equal(run(dirWith({ claims: [okClaim], contradictions: [] })).blocked, true);
  });

  it("relatório reprovado bloqueia mesmo com gate.blocked=false escrito pelo agente", () => {
    const r = run(dirWith({ claims: [badClaim], contradictions: [], prose_sha256: sha, gate: { blocked: false } }));
    assert.equal(r.blocked, true);
    assert.match(r.reason, /s0p0c1/);
  });

  it("aprovado sobre o mesmo texto, ou reprovado com aprovação do editor, libera", () => {
    assert.equal(run(dirWith({ claims: [okClaim], contradictions: [], prose_sha256: sha })).blocked, false);
    const approved = dirWith({ claims: [badClaim], contradictions: [], prose_sha256: sha }, { approved_claim_ids: ["s0p0c1"] });
    assert.equal(run(approved).blocked, false);
  });

  it("#17109: claims vazio ou contradictions fora de formato bloqueiam", () => {
    for (const report of [
      { claims: [], contradictions: [], prose_sha256: sha },
      { claims: [okClaim], prose_sha256: sha },
      { claims: [okClaim], contradictions: "nenhuma", prose_sha256: sha },
      { claims: [okClaim], contradictions: null, prose_sha256: sha },
    ]) {
      assert.equal(run(dirWith(report)).blocked, true, JSON.stringify(report));
    }
  });

  it("#17110: hub mudado na base depois do merge-base pede branch atualizada", () => {
    const dir = dirWith({ claims: [okClaim], contradictions: [], prose_sha256: sha });
    const r = run(dir, fakeGh([HUB], HEAD, BASE, 'const p = "original";\n').gh);
    assert.equal(r.blocked, true);
    assert.match(r.reason, /atualize a branch/);
    // só a data mudou na base: o texto mergeado é o conferido
    assert.equal(run(dir, fakeGh([HUB], HEAD, BASE, BASE.replace("12-01", "11-01")).gh).blocked, false);
  });

  it("só UPDATED_DATE mudou (regen semanal): libera sem relatório", () => {
    const gh = fakeGh([HUB], BASE.replace("12-01", "12-09")).gh;
    assert.equal(run(dirWith(), gh).blocked, false);
  });

  it("PR sem prosa de hub faz só a chamada da lista de arquivos", () => {
    const { gh, calls } = fakeGh(["scripts/lib/hubs/brasil-regulacao-sources.generated.json", "README.md"]);
    assert.equal(run(dirWith(), gh).blocked, false);
    assert.equal(calls.length, 1);
  });

  it("falha do gh ou relatório corrompido é fail-closed (null)", () => {
    const failing: GhExec = () => ({ ok: false, stdout: "", stderr: "HTTP 500" });
    assert.equal(run(dirWith(), failing).blocked, null);
    const dir = dirWith();
    writeFileSync(join(dir, "brasil-regulacao-report.json"), "{");
    assert.equal(run(dir).blocked, null);
  });

  it("o manifesto traz o hash que o agente copia", () => {
    assert.equal(extractHubFacts("brasil-regulacao").proseSha256, hubProseSha256(readFileSync(HUB, "utf8")));
  });
});

describe("resumo do relatório de hub (#17080)", () => {
  it("contagens e gate saem dos itens", () => {
    const out = normalizeHubFactReport(
      { claims: [okClaim, badClaim], contradictions: [], summary: { total_claims: 99 }, gate: { blocked: false } },
      [],
    );
    assert.deepEqual(out.summary, {
      total_claims: 2, sustained: 1, divergent: 1, not_found_in_source: 0,
      source_unreachable: 0, inferred: 0, contradictions_found: 0,
    });
    assert.deepEqual(out.gate, { blocked: true, blocking_items: ["s0p0c1"] });
  });

  it("o gate regrava o arquivo sem mudar o mtime", () => {
    const dir = dirWith({ claims: [okClaim], contradictions: [], prose_sha256: sha, summary: { total_claims: 99 } });
    const path = join(dir, "brasil-regulacao-report.json");
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(path, old, old);
    checkHubProsePr(fakeGh([HUB]).gh, 7, { dir });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).summary.total_claims, 1);
    assert.equal(statSync(path).mtimeMs, old.getTime());
  });
});

describe("origem do veredito (#17126): avisa, nunca bloqueia", () => {
  const run = (claims: object[], approvals?: object) =>
    checkHubProsePr(fakeGh([HUB]).gh, 7, { dir: dirWith({ claims, contradictions: [], prose_sha256: sha }, approvals) });

  it("relatório antigo sem `origin` libera e avisa", () => {
    const r = run([okClaim]);
    assert.equal(r.blocked, false);
    assert.deepEqual(r.warnings, ["brasil-regulacao: 1 veredito(s) sem fonte lida (unrecorded: s0p0c0)"]);
  });

  it("fonte lida em todos: sem aviso", () => {
    const r = run([{ ...okClaim, origin: "source_read", source_url: "https://senado.leg.br/x", source_text: "trecho" }]);
    assert.equal(r.blocked, false);
    assert.equal(r.warnings, undefined);
  });

  it("cada origem sem fonte lida sai agrupada, sem bloquear", () => {
    const claims = ["page_summary", "inherited", "edition_only", "url_date", "not_read", "inventada"].map(
      (origin, i) => ({ claim_id: `c${i}`, verdict: "SUSTAINED", origin }),
    );
    const r = run(claims);
    assert.equal(r.blocked, false);
    assert.match(r.warnings![0], /6 veredito\(s\).*page_summary: c0; inherited: c1; edition_only: c2; url_date: c3; not_read: c4; unrecorded: c5/);
  });

  it("#17140: INFERRED sai em grupo próprio, fora da contagem de fonte não lida", () => {
    const read = { origin: "source_read", source_url: "https://senado.leg.br/x", source_text: "trecho" };
    const r = run([
      { claim_id: "c0", verdict: "SUSTAINED", origin: "not_read" },
      { claim_id: "c1", verdict: "INFERRED", origin: "not_read" },
      { claim_id: "c2", verdict: "INFERRED" },
      { claim_id: "c3", verdict: "INFERRED", ...read },
    ]);
    assert.equal(r.blocked, false);
    assert.deepEqual(r.warnings, [
      "brasil-regulacao: 1 veredito(s) sem fonte lida (not_read: c0); 2 claim(s) INFERRED, sem fonte própria (c1, c2)",
    ]);
  });

  it("#17140: só INFERRED não fala em fonte não lida", () => {
    const r = run([{ claim_id: "c1", verdict: "INFERRED", origin: "url_date" }]);
    assert.deepEqual(r.warnings, ["brasil-regulacao: 1 claim(s) INFERRED, sem fonte própria (c1)"]);
  });

  it("`source_read` sobre a página da edição conta como edition_only", () => {
    const out = normalizeHubFactReport(
      { claims: [{ ...okClaim, origin: "source_read", source_url: "https://diar.ia.br/p/alguma" }], contradictions: [] },
      [],
    );
    assert.deepEqual(out.source_warnings, [{ claim_id: "s0p0c0", origin: "edition_only" }]);
    assert.deepEqual(out.gate, { blocked: false, blocking_items: [] });
  });

  it("#17133: `source_read` sem URL http(s) ou sem `source_text` conta como not_read", () => {
    const base = { ...okClaim, origin: "source_read", source_url: "https://senado.leg.br/x", source_text: "trecho" };
    for (const claim of [
      { ...base, source_text: "" },
      { ...base, source_text: "  " },
      { ...base, source_text: undefined },
      { ...base, source_url: null },
      { ...base, source_url: "" },
      { ...base, source_url: "manifesto" },
      { ...base, source_url: undefined },
    ]) {
      const r = run([claim]);
      assert.equal(r.blocked, false);
      assert.deepEqual(r.warnings, ["brasil-regulacao: 1 veredito(s) sem fonte lida (not_read: s0p0c0)"], JSON.stringify(claim));
    }
  });

  it("veredito reprovado continua bloqueando, com ou sem origem", () => {
    assert.equal(run([{ ...badClaim, origin: "source_read" }]).blocked, true);
  });
});
