import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realNowMs } from "./_helpers/real-clock.ts";

/**
 * #14835 (decisão do editor, 06/12/2026): o alarme de fila sem merge do
 * `watch-continuo-health.sh` (§9) deixa de contar PR draft e PR com a label
 * `retido-para-editor`, na contagem E na "PR mais velha". O incidente: 4 PRs
 * abertas, todas retidas ou draft, abriram P1 com "mais velha há 19.7h".
 *
 * O teste roda as expressões REAIS do script (o `--jq` do `gh pr list`, o
 * filtro de escalada e o resumo em Python) contra jq/python de verdade.
 */

/** #11243: o Git Bash do Windows não tem jq; no CI Linux e no `300` roda. */
const SKIP_WIN32 = process.platform === "win32" && "#11243: jq ausente no Git Bash do Windows";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WATCH_SH = join(ROOT, "hermes", "scripts", "watch-continuo-health.sh");
const watch = readFileSync(WATCH_SH, "utf8");
const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));

type Pr = {
  number: number;
  headRefName: string;
  createdAt: string;
  isDraft: boolean;
  labels: { name: string }[];
};

/** A idade é calculada pelo python do script, no relógio real. */
function hoursAgo(h: number): string {
  return new Date(realNowMs() - h * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Lista → filtro de escalada → resumo Python: devolve [count, oldestH, oldestPr]. */
function runQueue(input: Pr[]): { count: number; oldestH: number; oldestPr: string } {
  const listMatch = section.match(/--jq '(\[\.\[\][^\n]*\])'/);
  assert.ok(listMatch, "expressão --jq da consulta gh pr list não encontrada na §9");
  const filterMatch = section.match(/QUEUE_ESCALATION_FILTER='([^'\n]+)'/);
  assert.ok(filterMatch, "QUEUE_ESCALATION_FILTER não encontrado na §9");
  const pyMatch = section.match(/QUEUE_SUMMARY=\$\(printf '%s' "\$QUEUE_JSON" \| python3 -c "\n([\s\S]*?)" 2>\/dev\/null \|\| echo "__ERR__"\)/);
  assert.ok(pyMatch, "resumo Python da §9 não encontrado");
  const py = pyMatch![1].replace(/\\"/g, '"');

  const first = spawnSync("jq", ["-c", listMatch![1]], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(first.status, 0, `jq (lista) falhou: ${first.stderr}`);
  const second = spawnSync("jq", ["-c", filterMatch![1]], { input: first.stdout, encoding: "utf8" });
  assert.equal(second.status, 0, `jq (escalada) falhou: ${second.stderr}`);
  const summary = spawnSync("python3", ["-c", py], { input: second.stdout, encoding: "utf8" });
  assert.equal(summary.status, 0, `python falhou: ${summary.stderr}`);
  assert.doesNotMatch(summary.stdout, /__ERR__/);
  const [count, oldestH, oldestPr] = summary.stdout.replace(/\n$/, "").split("\t");
  return { count: Number(count), oldestH: Number(oldestH), oldestPr };
}

describe("#14835 — draft e retido-para-editor fora do alarme de fila sem merge", () => {
  it("sintaxe bash válida", () => {
    const res = spawnSync("bash", ["-n", WATCH_SH], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  });

  it("caso da issue: só PRs retidas/draft (a mais velha com 19.7h) → fila vazia, sem PR mais velha", { skip: SKIP_WIN32 }, () => {
    const out = runQueue([
      { number: 14821, headRefName: "site/evento-delegueclaude", createdAt: hoursAgo(19.7), isDraft: false, labels: [{ name: "retido-para-editor" }] },
      { number: 14828, headRefName: "overnight/fix-14800-x", createdAt: hoursAgo(10), isDraft: false, labels: [{ name: "retido-para-editor" }] },
      { number: 14830, headRefName: "continuo/fix-14801-y", createdAt: hoursAgo(9), isDraft: true, labels: [] },
      { number: 14831, headRefName: "overnight/fix-14802-z", createdAt: hoursAgo(8), isDraft: true, labels: [{ name: "retido-para-editor" }] },
    ]);
    assert.equal(out.count, 0);
    assert.equal(out.oldestH, 0);
    assert.equal(out.oldestPr, "");
  });

  it("draft SEM label nenhuma sai (antes só draft + bloqueio-execucao saía)", { skip: SKIP_WIN32 }, () => {
    const out = runQueue([
      { number: 1, headRefName: "continuo/fix-1", createdAt: hoursAgo(30), isDraft: true, labels: [] },
      { number: 2, headRefName: "continuo/fix-2", createdAt: hoursAgo(2), isDraft: false, labels: [] },
    ]);
    assert.deepEqual(out, { count: 1, oldestH: out.oldestH, oldestPr: "2" });
    assert.ok(out.oldestH < 3, `a mais velha devia ser a #2 (~2h), veio ${out.oldestH}h`);
  });

  it("retido-para-editor NÃO-draft sai da contagem e da PR mais velha; a fila que anda sozinha continua contando", { skip: SKIP_WIN32 }, () => {
    const out = runQueue([
      { number: 10, headRefName: "overnight/fix-10", createdAt: hoursAgo(40), isDraft: false, labels: [{ name: "retido-para-editor" }, { name: "P1" }] },
      { number: 11, headRefName: "continuo/fix-11", createdAt: hoursAgo(13), isDraft: false, labels: [{ name: "P2" }] },
      { number: 12, headRefName: "continuo/fix-12", createdAt: hoursAgo(1), isDraft: false, labels: [] },
    ]);
    assert.equal(out.count, 2);
    assert.equal(out.oldestPr, "11", "a PR mais velha tem de ser a #11 (13h), nunca a retida #10 (40h)");
    assert.ok(out.oldestH >= 12, "a #11 ainda dispara o limiar de idade");
  });

  it("draft + bloqueio-execucao (resgate, #8862) continua fora", { skip: SKIP_WIN32 }, () => {
    const out = runQueue([
      { number: 8858, headRefName: "continuo/rescue-master-x", createdAt: hoursAgo(20), isDraft: true, labels: [{ name: "bloqueio-execucao" }] },
    ]);
    assert.equal(out.count, 0);
  });

  it("o corpo do alarme declara o critério (contagem fora de draft/retido)", () => {
    assert.match(section, /PRs abertas fora de draft, \\`retido-para-editor\\` e \\`bot\/\*\\` \(#14835/);
  });
});
