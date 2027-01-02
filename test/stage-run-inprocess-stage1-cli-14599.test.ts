/**
 * #14599: CLIs locais da Etapa 1 rodados no processo do runner. Um teste de
 * equivalência por script (exit code, stdout, stderr e a árvore do diretório
 * temporário, sucesso e falha) e um de vazamento de estado global.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { STAGE1_INVARIANTS_PHASES, STAGE1_SENTINEL_PHASES } from "../scripts/stage-1-run.ts";
import {
  disableStage1InvariantsInProcess,
  enableStage1InvariantsInProcess,
  INVARIANTS_SCRIPT,
  registerStage1LocalClisInProcess,
  STAGE1_LOCAL_CLIS,
} from "../scripts/stage-run-inprocess-handlers.ts";

const REPO = resolve(import.meta.dirname, "..");
const MTIME = new Date("2026-01-01T00:00:00Z");

registerStage1LocalClisInProcess(() => {});
await enableStage1InvariantsInProcess(() => {});
after(() => disableStage1InvariantsInProcess());

type Ctx = { after: (fn: () => void) => void };
function tmp(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "stage1-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Carimbos de hora gravados pelos CLIs (ISO e sufixo de backup) mudam entre os lados. */
const noClock = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}([.-]\d+)?Z/g, "<ts>");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function spawnCli(script: string, args: string[]): Run {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function prepare(dir: string, files: Record<string, string>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    utimesSync(path, MTIME, MTIME);
  }
}

function tree(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((p) => [noClock(relative(dir, p).replaceAll("\\", "/")), noClock(readFileSync(p, "utf8"))]),
  );
}

function equivalent(script: string, args: string[], dir: string, files: Record<string, string>) {
  const norm = (r: Run) => ({ code: r.code, stdout: noClock(r.stdout), stderr: noClock(r.stderr) });
  prepare(dir, files);
  const child = norm(spawnCli(script, args));
  const childTree = tree(dir);
  prepare(dir, files);
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(norm(inProc), child);
  assert.deepEqual(tree(dir), childTree);
  return { result: inProc, files: childTree };
}

/** Exceção não tratada: o stack difere; o exit, a causa e o disco, não. */
function equivalentCrash(script: string, args: string[], dir: string, files: Record<string, string>, cause: RegExp) {
  prepare(dir, files);
  const child = spawnCli(script, args);
  const childTree = tree(dir);
  prepare(dir, files);
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.equal(inProc.code, child.code);
  assert.equal(inProc.stdout, child.stdout);
  assert.match(child.stderr, cause);
  assert.match(inProc.stderr, cause);
  assert.deepEqual(tree(dir), childTree);
  return inProc;
}

test("list-active-sources: in-process == spawn (grava, stdout, formato inválido e ausente)", (t) => {
  const dir = tmp(t);
  const script = "scripts/list-active-sources.ts";
  const md = join(dir, "sources.md");
  const out = join(dir, "rss-batch.json");
  const files = {
    "sources.md":
      "## Fontes\n\n### Alfa\n- URL: https://example.com/a\n- RSS: https://example.com/feed\n- Query: `site:example.com IA`\n\n" +
      "### Beta\n- URL: https://example.org/b\n- Query: `site:example.org IA`\n",
  };
  const base = ["--sources", md];
  const ok = equivalent(script, [...base, "--format", "json", "--rss-only", "--out", out], dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.files["rss-batch.json"] ?? "", /Alfa/, "a fixture precisa exercitar a escrita");
  assert.equal(equivalent(script, [...base, "--websearch-only"], dir, files).result.code, 0);
  assert.equal(equivalent(script, [...base, "--format", "text"], dir, files).result.code, 0);
  assert.equal(equivalent(script, [...base, "--format", "xml"], dir, files).result.code, 1);
  assert.equal(equivalentCrash(script, base, dir, {}, /ENOENT/).code, 1);
});

const article = (url: string, extra: Record<string, unknown> = {}) => ({ url, title: "Titulo", summary: "Resumo do item.", ...extra });

test("verify-summary-integrity: in-process == spawn (ok, perda com run-log, ausente, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/verify-summary-integrity.ts";
  const args = ["--raw", join(dir, "raw.json"), "--check", join(dir, "check.json"), "--edition", "261231", "--log-root-dir", dir];
  const raw = JSON.stringify([article("https://example.com/a")]);
  assert.equal(equivalent(script, args, dir, { "raw.json": raw, "check.json": raw }).result.code, 0);
  const lost = JSON.stringify([{ url: "https://example.com/a", title: "Titulo" }]);
  const bad = equivalent(script, args, dir, { "raw.json": raw, "check.json": lost });
  assert.equal(bad.result.code, 1);
  assert.match(bad.files["data/run-log.jsonl"] ?? "", /verify-summary-integrity/, "a fixture precisa gravar o run-log");
  assert.equal(equivalent(script, args, dir, { "raw.json": raw }).result.code, 1);
  assert.equal(equivalentCrash(script, args, dir, { "raw.json": "{", "check.json": raw }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("apply-same-fact-removal: in-process == spawn (remove, sem tema, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/apply-same-fact-removal.ts";
  const approvedPath = join(dir, "01-approved.json");
  const theme = join(dir, "theme.json");
  const args = ["--approved", approvedPath, "--theme-check", theme, "--out-log", join(dir, "removed.json")];
  const files = {
    "01-approved.json": JSON.stringify({ highlights: [], radar: [article("https://example.com/r")], lancamento: [] }),
    "theme.json": JSON.stringify({
      same_fact_warnings: [
        {
          kind: "radar", item_title: "Titulo", item_url: "https://example.com/r", matched_edition: "261230",
          matched_title: "Antes", shared_products: ["x 1"], matched_bucket: "highlight", evidence: "title",
        },
      ],
    }),
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stdout, /"removed":1/, "a fixture precisa exercitar a remoção");
  assert.equal(equivalent(script, args, dir, { "01-approved.json": files["01-approved.json"] }).result.code, 0);
  const current = ["--approved", approvedPath, "--current-edition", "261231", "--out-log", join(dir, "removed.json")];
  assert.equal(equivalent(script, current, dir, files).result.code, 0);
  assert.equal(equivalentCrash(script, args, dir, { "01-approved.json": "{" }, /\[error\].*JSON/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

const categorized = JSON.stringify({
  highlights: [],
  runners_up: [],
  lancamento: [article("https://openai.com/index/a", { score: 80 })],
  radar: [article("https://example.com/r", { score: 50 })],
  use_melhor: [],
  video: [],
});

test("render-categorized-md: in-process == spawn (grava, rerender com edição do editor, sem buckets e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/render-categorized-md.ts";
  const inbox = join(dir, "inbox.md");
  const args = ["--in", join(dir, "_internal", "01-categorized.json"), "--out", join(dir, "01-categorized.md"), "--edition", "261231", "--inbox-md", inbox];
  const files = { "_internal/01-categorized.json": categorized, "inbox.md": "" };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files["01-categorized.md"], "a fixture precisa exercitar a escrita");
  const edited = equivalent(script, args, dir, {
    ...files,
    "01-categorized.md": "## Radar\n\n1. https://example.com/r\n",
    "_internal/01-render-hash.json": JSON.stringify({ md_hash: "outro" }),
  });
  assert.match(edited.result.stderr, /curadoria do editor/);
  assert.equal(equivalent(script, args, dir, { "_internal/01-categorized.json": "{}" }).result.code, 1);
  assert.equal(equivalentCrash(script, args, dir, {}, /ENOENT/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("validate-lancamentos (runner da Etapa 1): in-process == spawn (ok, imprensa e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-lancamentos.ts";
  const md = join(dir, "01-categorized.md");
  const lanc = (url: string) => ({ "01-categorized.md": `**🚀 LANÇAMENTOS**\n\n**[Introducing GPT-9](${url})**\nDescrição.\n\n---\n` });
  assert.equal(equivalent(script, [md], dir, lanc("https://openai.com/index/introducing-gpt-9")).result.code, 0);
  assert.equal(equivalent(script, [md], dir, lanc("https://example.com/noticia")).result.code, 1);
  assert.notEqual(equivalent(script, [], dir, {}).result.code, 0);
});

test("check-invariants --stage 1: in-process == spawn (ok, violação, regra única e uso)", (t) => {
  const dir = tmp(t);
  const args = (rule: string) => ["--stage", "1", "--rule", rule, "--edition-dir", `${dir}/`];
  const eia = args("categorized-has-eia-section");
  assert.equal(equivalent(INVARIANTS_SCRIPT, eia, dir, { "01-categorized.md": "## É IA?\n" }).result.code, 0);
  assert.equal(equivalent(INVARIANTS_SCRIPT, eia, dir, { "01-categorized.md": "## Radar\n" }).result.code, 1);
  assert.equal(equivalent(INVARIANTS_SCRIPT, args("top3-merit-warning"), dir, {}).result.code, 0);
  assert.equal(equivalent(INVARIANTS_SCRIPT, ["--stage", "1", "--edition-dir", `${dir}/`], dir, {}).result.code, 1);
  assert.equal(equivalent(INVARIANTS_SCRIPT, ["--stage", "1"], dir, {}).result.code, 2);
});

test("check-invariants: outras etapas seguem por spawn", () => {
  assert.equal(tryStageRunInProcess(INVARIANTS_SCRIPT, ["--stage", "0"], REPO), undefined);
  assert.equal(tryStageRunInProcess(INVARIANTS_SCRIPT, ["--static"], REPO), undefined);
});

test("root diferente do checkout segue por spawn", (t) => {
  const other = tmp(t);
  for (const script of [...Object.keys(STAGE1_LOCAL_CLIS), INVARIANTS_SCRIPT]) {
    assert.equal(tryStageRunInProcess(script, ["--stage", "1"], other), undefined, script);
  }
});

test("handlers em sequência não deixam estado global para o próximo", (t) => {
  const dir = tmp(t);
  const snapshot = () => ({
    argv: [...process.argv],
    cwd: process.cwd(),
    env: { ...process.env },
    exit: process.exit,
    exitCode: process.exitCode,
    out: process.stdout.write,
    err: process.stderr.write,
    listeners: process.eventNames().map((n) => [String(n), process.listenerCount(n)]),
  });
  const before = snapshot();
  // cada um falha (uso/arquivo ausente), o pior caso para process.exit/exitCode
  for (const script of Object.keys(STAGE1_LOCAL_CLIS)) {
    const args = script.endsWith("list-active-sources.ts")
      ? ["--sources", join(dir, "nada.md")]
      : script.endsWith("check-source-blocklist.ts")
        ? ["--in", join(dir, "nada.json")]
        : [];
    assert.ok(tryStageRunInProcess(script, args, REPO), `${script} deveria rodar in-process`);
  }
  assert.ok(tryStageRunInProcess(INVARIANTS_SCRIPT, ["--stage", "1"], REPO));
  assert.deepEqual(snapshot(), before);
});

test("fases que ligam os handlers pesados", () => {
  assert.deepEqual([...STAGE1_SENTINEL_PHASES], ["post-research-pre-score", "post-gate", "post-judge"]);
  assert.deepEqual([...STAGE1_INVARIANTS_PHASES], ["post-select-render", "post-gate", "post-judge"]);
});

test("apply-gate-edits: in-process == spawn (--auto, --md, --origem inválido, repetido, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/apply-gate-edits.ts";
  const json = join(dir, "_internal", "01-categorized.json");
  const out = join(dir, "_internal", "01-approved.json");
  const inbox = join(dir, "inbox.md");
  const base = ["--json", json, "--out", out, "--inbox-md", inbox];
  const urls = ["https://openai.com/index/a", "https://example.com/b", "https://example.org/c"];
  const highlight = (url: string, rank: number) => ({ rank, score: 90 - rank, url, article: article(url) });
  const data = JSON.stringify({
    highlights: urls.map((u, i) => highlight(u, i + 1)),
    runners_up: [],
    lancamento: [article(urls[0])],
    radar: [article(urls[1]), article(urls[2])],
    use_melhor: [],
    video: [],
  });
  const files = { "_internal/01-categorized.json": data, "inbox.md": "" };
  const auto = equivalent(script, ["--auto", ...base], dir, files);
  assert.equal(auto.result.code, 0);
  assert.ok(auto.files["_internal/01-approved.json"] && auto.files["_internal/.step-1-gate.json"], "a fixture precisa gravar");
  const md = join(dir, "01-categorized.md");
  const edited = equivalent(script, ["--md", md, ...base], dir, {
    ...files,
    "01-categorized.md": `## Destaques\n\n1. Titulo — ${urls[1]}\n2. Titulo — ${urls[2]}\n\n## Radar\n\n1. Titulo — https://example.net/fora\n`,
  });
  assert.equal(edited.result.code, 0);
  assert.match(edited.result.stderr, /2 destaques/);
  assert.match(edited.result.stderr, /não encontrada/);
  assert.equal(equivalent(script, [...base, "--md", md, "--origem", "outro"], dir, files).result.code, 1);
  // #16602: único destaque já publicado e sem substituto = exit 2, `.stale` e nada gravado.
  const published = article(urls[1], { dedup_destaque_only: "url-match em edição passada" });
  const repeated = JSON.stringify({ highlights: [{ rank: 1, url: urls[1], article: published }], radar: [published] });
  const blocked = equivalent(script, ["--auto", ...base], dir, {
    "inbox.md": "",
    "_internal/01-categorized.json": repeated,
    "_internal/01-approved.json": "{}",
  });
  assert.equal(blocked.result.code, 2, "a fixture precisa exercitar o exit 2");
  assert.ok(blocked.files["_internal/01-approved.json.stale"]);
  assert.equal(equivalentCrash(script, ["--auto", ...base], dir, { "_internal/01-categorized.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("dedup-intra-edition: in-process == spawn (remove, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/dedup-intra-edition.ts";
  const file = join(dir, "01-categorized.json");
  const args = ["--in", file, "--out", file];
  const url = "https://openai.com/index/a";
  const data = JSON.stringify({
    highlights: [{ rank: 1, url, article: article(url, { title: "SpaceX compra o Cursor por US$ 60 bilhões" }) }],
    radar: [
      article("https://example.com/s", { title: "SpaceX compra Cursor por US$ 60 bilhões em grande aquisição" }),
      article("https://example.com/r", { title: "OpenAI lança o modelo o3" }),
    ],
  });
  const ok = equivalent(script, args, dir, { "01-categorized.json": data });
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /removed=1/, "a fixture precisa exercitar a remoção");
  assert.ok(ok.files["dedup-intra-edition-stats.json"]);
  assert.equal(equivalentCrash(script, args, dir, { "01-categorized.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalentCrash(script, [], dir, {}, /Uso: dedup-intra-edition/).code, 1);
});

test("dedup-evergreen-buckets: in-process == spawn (remove, sem histórico, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/dedup-evergreen-buckets.ts";
  const file = join(dir, "01-categorized.json");
  const args = ["--in", file, "--out", file, "--past-editions", join(dir, "past-editions.md")];
  const url = "https://example.com/tutorial";
  const files = {
    "01-categorized.json": JSON.stringify({ use_melhor: [article(url)], video: [] }),
    "past-editions.md": `## 2026-12-30\n\nLinks usados:\n- ${url}\n`,
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /total removed=1/, "a fixture precisa exercitar a remoção");
  const noHistory = equivalent(script, args, dir, { "01-categorized.json": files["01-categorized.json"] });
  assert.equal(noHistory.result.code, 0);
  assert.match(noHistory.result.stderr, /WARN/);
  assert.equal(equivalentCrash(script, args, dir, { "01-categorized.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalentCrash(script, [], dir, {}, /Uso: dedup-evergreen-buckets/).code, 1);
});

test("validate-stage-1-completeness: in-process == spawn (ok, incompleto, rss-only, inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-stage-1-completeness.ts";
  const args = ["--edition-dir", `${dir}/`];
  const results = (methods: string[]) => ({
    "_internal/researcher-results.json": JSON.stringify(methods.map((method, i) => ({ source: `f${i}`, method, outcome: "ok" }))),
  });
  assert.equal(equivalent(script, args, dir, results(["rss", "websearch"])).result.code, 0);
  assert.equal(equivalent(script, args, dir, results(["rss"])).result.code, 1);
  assert.equal(equivalent(script, [...args, "--allow-rss-only"], dir, results(["rss"])).result.code, 0);
  assert.equal(equivalent(script, args, dir, {}).result.code, 1);
  assert.equal(equivalent(script, [...args, "--allow-rss-only"], dir, {}).result.code, 0);
  assert.equal(equivalent(script, args, dir, { "_internal/researcher-results.json": "{" }).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});

test("validate-stage-1-injection: in-process == spawn (ok, URL ausente, sem inbox, sem pool e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-stage-1-injection.ts";
  const inbox = join(dir, "inbox.md");
  const args = ["--edition-dir", dir, "--inbox-md", inbox, "--editor", "editor@example.com"];
  const entry = "## 2026-12-30T12:00:00Z\n- **from:** editor@example.com\n- **subject:** link\n\nhttps://example.com/a\n";
  const pool = (url: string) => ({ "_internal/tmp-articles-raw.json": JSON.stringify([{ url }]), "inbox.md": entry });
  assert.equal(equivalent(script, args, dir, pool("https://example.com/a")).result.code, 0);
  const missing = equivalent(script, args, dir, pool("https://example.com/outra"));
  assert.equal(missing.result.code, 1, "a fixture precisa exercitar URL ausente");
  assert.equal(equivalent(script, args, dir, { "_internal/tmp-articles-raw.json": "[]" }).result.code, 0);
  assert.equal(equivalent(script, args, dir, {}).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});

test("validate-stage-1-injection na linha de comando, sem --editor, lê EDITOR_EMAIL do .env", (t) => {
  const dir = tmp(t);
  const sender = "sentinela-14599@example.com";
  prepare(dir, {
    "sentinel.env": `EDITOR_EMAIL=${sender}\n`,
    "inbox.md": `## 2026-12-30T12:00:00Z\n- **from:** ${sender}\n- **subject:** link\n\nhttps://example.com/a\n`,
    "_internal/tmp-articles-raw.json": "[]",
  });
  const env: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: join(dir, "sentinel.env"), DOTENV_CONFIG_QUIET: "true" };
  delete env.EDITOR_EMAIL;
  const args = ["--import", "tsx", "scripts/validate-stage-1-injection.ts", "--edition-dir", dir, "--inbox-md", join(dir, "inbox.md")];
  const r = spawnSync(process.execPath, args, { cwd: REPO, encoding: "utf8", env });
  // Sem o `.env`, o editor seria o do platform.config.json: nenhuma URL do editor e exit 0.
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /https:\/\/example\.com\/a/);
});

// O módulo de handlers inteiro é coberto por dotenv-import-side-effect-18076.test.ts.
test("importar os CLIs da Etapa 1 dos handlers não carrega o .env no processo do runner", (t) => {
  const dir = tmp(t);
  const envFile = join(dir, "sentinel.env");
  writeFileSync(envFile, "DIARIA_DOTENV_SENTINEL_14599=carregado\n", "utf8");
  const env: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: envFile, DOTENV_CONFIG_QUIET: "true" };
  delete env.DIARIA_DOTENV_SENTINEL_14599;
  const probe = (...specifiers: string[]) => {
    const imports = specifiers.map((s) => `await import(${JSON.stringify(s)});`).join("");
    const code = `${imports} process.stdout.write(process.env.DIARIA_DOTENV_SENTINEL_14599 ?? "ausente");`;
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: REPO, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.equal(probe("dotenv/config"), "carregado", "controle: a sonda enxerga o carregamento");
  assert.equal(probe(...Object.keys(STAGE1_LOCAL_CLIS).map((s) => `./${s}`), "./scripts/inject-inbox-urls.ts"), "ausente");
});

const scoringPool = JSON.stringify({
  categorized: {
    lancamento: [article("https://openai.com/index/a")],
    radar: [article("https://example.com/r"), article("https://example.org/s")],
    use_melhor: [article("https://example.net/u")],
    video: [],
  },
});

test("split-articles-for-scoring: in-process == spawn (grava, re-split, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/split-articles-for-scoring.ts";
  const internal = join(dir, "_internal");
  const args = [
    "--categorized", join(internal, "tmp-dates-reviewed.json"),
    "--out-dir", join(internal, "scoring-chunks"),
    "--chunk-size", "2",
    "--pool-out", join(internal, "tmp-scoring-pool.json"),
  ];
  const files = { "_internal/tmp-dates-reviewed.json": scoringPool };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files["_internal/tmp-scoring-pool.json"], "a fixture precisa exercitar a escrita");
  const again = equivalent(script, args, dir, {
    ...files,
    "_internal/tmp-allscored.json": "{}",
    "_internal/scoring-chunks/scored-chunk-0.json": "{}",
  });
  assert.match(again.result.stderr, /removido/);
  assert.equal(equivalentCrash(script, args, dir, { "_internal/tmp-dates-reviewed.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("merge-scored-chunks: in-process == spawn (grava, chunk pendente, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/merge-scored-chunks.ts";
  const chunk = join(dir, "scored-chunk-0.json");
  const args = [
    "--categorized", join(dir, "pool.json"),
    "--chunk-scores", chunk,
    "--allscored-out", join(dir, "tmp-allscored.json"),
    "--finalists-out", join(dir, "tmp-finalists.json"),
  ];
  const urls = ["https://openai.com/index/a", "https://example.com/r", "https://example.org/s", "https://example.net/u"];
  const files = {
    "pool.json": scoringPool,
    "scored-chunk-0.json": JSON.stringify({ all_scored: urls.map((url, i) => ({ url, score: 80 - i })) }),
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files["tmp-finalists.json"], "a fixture precisa exercitar a escrita");
  const pending = equivalent(script, [...args, "--require-done"], dir, files);
  assert.equal(pending.result.code, 3);
  assert.equal(pending.files["tmp-allscored.json"], undefined);
  // como o runner chama: --require-done com o marcador presente
  const done = equivalent(script, [...args, "--require-done", "--top", "15"], dir, { ...files, "scored-chunk-0.json.done": "" });
  assert.equal(done.result.code, 0);
  assert.equal(equivalent(script, args, dir, { ...files, "scored-chunk-0.json": "{" }).result.code, 2);
  assert.equal(equivalentCrash(script, args, dir, { ...files, "pool.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("check-source-blocklist: in-process == spawn (--out, stdout, formato inválido e ausente)", (t) => {
  const dir = tmp(t);
  const script = "scripts/check-source-blocklist.ts";
  const input = join(dir, "all-sources.json");
  const files = {
    "all-sources.json": JSON.stringify([
      { name: "Alfa", url: "https://example.com/a" },
      { name: "Agregador", url: "https://flipboard.com/x" },
    ]),
  };
  const ok = equivalent(script, ["--in", input, "--out", join(dir, "sources-kept-skipped.json")], dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /1 kept, 1 skipped/, "a fixture precisa exercitar o filtro");
  assert.ok(ok.files["sources-kept-skipped.json"]);
  assert.match(equivalent(script, ["--in", input], dir, files).result.stdout, /Agregador/);
  assert.equal(equivalent(script, ["--in", input], dir, { "all-sources.json": "{}" }).result.code, 2);
  assert.equal(equivalentCrash(script, ["--in", input], dir, {}, /ENOENT/).code, 1);
});

test("check-source-blocklist sem --in segue por spawn (lê stdin)", () => {
  for (const args of [[], ["--in"], ["--out", "x.json"]]) {
    assert.equal(tryStageRunInProcess("scripts/check-source-blocklist.ts", args, REPO), undefined, args.join(" "));
  }
});

test("assemble-research-pool: in-process == spawn (grava, merge no resume, inválido, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/assemble-research-pool.ts";
  const args = ["--runs", join(dir, "researcher-results.json"), "--out", join(dir, "tmp-articles-raw.json")];
  const files = {
    "researcher-results.json": JSON.stringify([
      { source: "f1", outcome: "ok", articles: [article("https://example.com/a"), article("https://example.com/b")] },
      { source: "f2", outcome: "fail", articles: [article("https://example.com/c")] },
    ]),
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stdout, /"injected":2/, "a fixture precisa exercitar a escrita");
  const resume = equivalent(script, args, dir, {
    ...files,
    "tmp-articles-raw.json": JSON.stringify([article("https://example.com/a")]),
  });
  assert.match(resume.result.stdout, /"already_in_pool":1/);
  assert.equal(equivalent(script, args, dir, { "researcher-results.json": "{}" }).result.code, 1);
  assert.equal(equivalent(script, args, dir, { "researcher-results.json": "{" }).result.code, 1);
  assert.equal(equivalent(script, args, dir, {}).result.code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("enrich-primary-source: in-process == spawn (sinaliza, sem radar, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/enrich-primary-source.ts";
  const file = join(dir, "tmp-categorized.json");
  const launch = article("https://example.com/n", { title: "OpenAI lança o GPT-9", category: "noticias" });
  const ok = equivalent(script, ["--in", file], dir, { "tmp-categorized.json": JSON.stringify({ radar: [launch] }) });
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /1\/1/, "a fixture precisa exercitar a sinalização");
  assert.match(ok.files["tmp-categorized.json"], /launch_candidate/);
  assert.equal(equivalent(script, ["--in", file], dir, { "tmp-categorized.json": "{}" }).result.code, 0);
  assert.equal(equivalentCrash(script, ["--in", file], dir, { "tmp-categorized.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("check-promoted-dedup: in-process == spawn (rebaixa, sem repetição, sem histórico, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/check-promoted-dedup.ts";
  const rel = "editions/261231/_internal/tmp-categorized.json";
  const args = ["--categorized", join(dir, rel), "--past-editions", join(dir, "past-editions.md")];
  const official = "https://openai.com/index/a";
  const promoted = JSON.stringify({
    lancamento: [article(official, { primary_source_substituted: { from: "https://example.com/n", to: official } })],
    radar: [],
  });
  const past = (url: string) => `## 2026-12-30\n\nLinks usados:\n- ${url}\n`;
  const demoted = equivalent(script, args, dir, { [rel]: promoted, "past-editions.md": past(official) });
  assert.equal(demoted.result.code, 0);
  assert.match(demoted.result.stdout, /"url_to"/, "a fixture precisa exercitar o rebaixamento");
  const kept = equivalent(script, args, dir, { [rel]: promoted, "past-editions.md": past("https://example.org/z") });
  assert.match(kept.result.stdout, /"demoted":\[\]/);
  assert.equal(equivalentCrash(script, args, dir, { [rel]: promoted }, /past-editions/).code, 1);
  assert.equal(equivalent(script, args, dir, {}).result.code, 1);
  assert.equal(equivalent(script, [...args, "--url-window-days", "0"], dir, {}).result.code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("filter-date-window: in-process == spawn (--out, stdout, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/filter-date-window.ts";
  const input = join(dir, "tmp-clustered.json");
  const args = ["--articles", input, "--anchor-date", "2026-12-31", "--edition-date", "2026-12-31", "--window-days", "4"];
  const files = {
    "tmp-clustered.json": JSON.stringify({
      lancamento: [],
      radar: [article("https://example.com/novo", { date: "2026-12-30" }), article("https://example.com/velho", { date: "2026-11-01" })],
      use_melhor: [],
      video: [],
    }),
  };
  const ok = equivalent(script, [...args, "--out", join(dir, "tmp-filtered.json")], dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /1 kept, 1 removed/, "a fixture precisa exercitar a remoção");
  assert.ok(ok.files["tmp-filtered.json"]);
  assert.match(equivalent(script, args, dir, files).result.stdout, /"cutoff"/);
  assert.equal(equivalentCrash(script, args, dir, { "tmp-clustered.json": "{" }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("review-highlight-source: in-process == spawn (flag, limpo, JSON inválido, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/review-highlight-source.ts";
  const args = ["--approved", join(dir, "01-categorized.json")];
  const data = (url: string) => ({
    "01-categorized.json": JSON.stringify({ highlights: [{ article: article(url, { title: "OpenAI lança o GPT-9" }) }] }),
  });
  const flagged = equivalent(script, args, dir, data("https://example.com/n"));
  assert.equal(flagged.result.code, 0);
  assert.match(flagged.result.stderr, /fonte primária/, "a fixture precisa exercitar o flag");
  assert.equal(equivalent(script, args, dir, data("https://openai.com/index/gpt-9")).result.stderr, "");
  assert.equal(equivalent(script, args, dir, { "01-categorized.json": "{" }).result.code, 2);
  assert.equal(equivalent(script, args, dir, {}).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});
