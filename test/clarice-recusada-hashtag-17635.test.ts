/**
 * #17635 — desfecho "a Clarice rodou e as sugestões foram recusadas" no selo do
 * social, e descarte de sugestão que só muda acento dentro de hashtag.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { main as sealMain, POST_HUMANIZER_SNAPSHOT, realDeps, runSeal } from "../scripts/stage4-social-reseal.ts";
import { filterClariceSuggestions, isHashtagAccentChange } from "../scripts/lib/diaria/clarice-suggestion-guard.ts";
import { checkSocialClaricePending } from "../scripts/lib/invariant-checks/stage-4/social.ts";

const ROOT = resolve(import.meta.dirname, "..");
const HUMANIZER = join(ROOT, "scripts", "check-humanizer-social.ts");

function cli(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", script, ...args], { encoding: "utf8", cwd: ROOT });
}

const PRE = "# Social\n\n## um\nItem antigo.\n\n#InteligenciaArtificial\n";
const POST = "# Social\n\n## um\nItem novo.\n\n#InteligenciaArtificial\n";

function edicao(): string {
  const dir = mkdtempSync(join(tmpdir(), "reseal-17635-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "03-social.md"), PRE);
  assert.equal(cli(HUMANIZER, ["--write", "--edition-dir", dir]).status, 0);
  writeFileSync(join(dir, "03-social.md"), POST);
  writeFileSync(join(dir, POST_HUMANIZER_SNAPSHOT), POST);
  const pre = join(dir, "_internal", "pre.md");
  writeFileSync(pre, PRE);
  const h = cli(HUMANIZER, ["--record-run", "--step", "humanizador", "--pre", pre, "--post", join(dir, "03-social.md"), "--edition-dir", dir]);
  assert.equal(h.status, 0, h.stderr);
  return dir;
}

describe("#17635 seal --clarice-rejected", () => {
  it("registra 'rodou, sugestões recusadas' e não fica pendente", () => {
    const dir = edicao();
    const r = runSeal(dir, { reason: "r", sections: ["main_um"], clariceRejected: "acento em hashtag" }, realDeps());
    assert.equal(r.steps[0].code, 0, JSON.stringify(r));
    assert.equal(r.steps.find((s) => s.step === "write")?.code, 0, JSON.stringify(r));

    const record = JSON.parse(readFileSync(join(dir, "_internal", ".humanizer-run.json"), "utf8"));
    assert.equal(record.clarice.length, 1);
    assert.deepEqual(record.clarice_unchanged, []);
    assert.equal(record.clarice_rejected[0].reason, "acento em hashtag");

    const p = cli(HUMANIZER, ["--provenance", "--edition-dir", dir]);
    assert.match(p.stderr, /main_um: humanizador sim · Clarice sim \(rodou, sugestões recusadas: acento em hashtag\)/);
    assert.doesNotMatch(p.stderr, /sem sugestões|PENDENTE|NÃO/);
    assert.deepEqual(checkSocialClaricePending(dir), []);
  });

  it("motivo é obrigatório e a flag é exclusiva", () => {
    const base = ["seal", "--edition-dir", tmpdir(), "--reason", "r"];
    assert.equal(sealMain([...base, "--clarice-rejected"]), 6);
    assert.equal(sealMain([...base, "--clarice-rejected", "  "]), 6);
    assert.equal(sealMain([...base, "--clarice-rejected", "m", "--clarice-no-suggestions"]), 6);
  });

  it("--record-run recusa a flag sem motivo ou no humanizador", () => {
    const dir = edicao();
    const post = join(dir, POST_HUMANIZER_SNAPSHOT);
    const base = ["--record-run", "--pre", post, "--post", post, "--edition-dir", dir];
    assert.equal(cli(HUMANIZER, [...base, "--step", "clarice", "--clarice-rejected"]).status, 1);
    assert.equal(cli(HUMANIZER, [...base, "--step", "humanizador", "--clarice-rejected", "m"]).status, 1);
  });
});

const sug = (from: string, to: string) => ({ from, to });
const TEXTO = "Texto sobre seguranca. #InteligenciaArtificial #SegurancaDigital";

describe("#17635 acento em hashtag", () => {
  it("descarta com e sem o # no trecho", () => {
    const list = [
      sug("InteligenciaArtificial", "InteligênciaArtificial"),
      sug("#SegurancaDigital", "#SegurançaDigital"),
    ];
    const r = filterClariceSuggestions(list, undefined, TEXTO);
    assert.deepEqual(r.dropped.map((d) => d.reason), ["hashtag_accent", "hashtag_accent"]);
    assert.equal(r.kept.length, 0);
  });

  it("mantém acento em texto corrido e mudança além do acento", () => {
    assert.equal(isHashtagAccentChange("seguranca", "segurança", TEXTO), false);
    assert.equal(isHashtagAccentChange("#Seguranca, e", "#Seguranca, é", TEXTO), false);
    assert.equal(isHashtagAccentChange("#InteligenciaArtificial", "#InteligênciaArtificiais", TEXTO), false);
    assert.equal(isHashtagAccentChange("Inteligencia", "Inteligência", "A Inteligencia. #Inteligencia"), false);
    assert.equal(isHashtagAccentChange("InteligenciaArtificial", "InteligênciaArtificial"), false);
  });

  it("CLI usa o 03-social.md de --edition-dir", () => {
    const dir = edicao();
    const input = join(dir, "_internal", "s.json");
    const out = join(dir, "_internal", "f.json");
    writeFileSync(input, JSON.stringify([sug("InteligenciaArtificial", "InteligênciaArtificial")]));
    const r = cli(join(ROOT, "scripts", "clarice-filter.ts"), ["--edition-dir", dir, "--suggestions", input, "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), []);
  });
});
