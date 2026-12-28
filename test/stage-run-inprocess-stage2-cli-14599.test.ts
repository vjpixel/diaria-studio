/**
 * #14599: CLIs locais da Etapa 2 rodados no processo do runner. Um teste de
 * equivalência por script: mesmo exit code, stdout, stderr e arquivo gravado
 * que o spawn.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { realExec } from "../scripts/stage-2-run.ts";
import { registerStage2LocalClisInProcess, STAGE2_LOCAL_CLIS } from "../scripts/stage-run-inprocess-handlers.ts";

const REPO = resolve(import.meta.dirname, "..");
const MTIME = new Date("2026-01-01T00:00:00Z");

type Ctx = { after: (fn: () => void) => void };
function tmp(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "stage2-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawnCli(script: string, args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Recria as fixtures antes de cada lado, para os dois partirem do mesmo disco. */
function equivalent(script: string, args: string[], files: Record<string, string>, outputs: string[] = []) {
  const reset = () => {
    for (const p of outputs) rmSync(p, { force: true });
    for (const [p, text] of Object.entries(files)) {
      writeFileSync(p, text, "utf8");
      utimesSync(p, MTIME, MTIME); // verify-agent-outputs imprime o mtime
    }
  };
  const read = () => [...Object.keys(files), ...outputs].map((p) => (existsSync(p) ? readFileSync(p, "utf8") : null));
  reset();
  const child = spawnCli(script, args);
  const childFiles = read();
  reset();
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(inProc, child);
  assert.deepEqual(read(), childFiles);
  return { result: inProc, files: childFiles };
}

test("normalize-newsletter: in-process == spawn", (t) => {
  const dir = tmp(t);
  const src = join(dir, "02-draft.md");
  const out = join(dir, "02-normalized.md");
  const md = "DESTAQUE 1 | PRODUTO\n\nTítulo — com travessão\nhttps://example.com/a\n\nTexto.\n";
  const ok = equivalent("scripts/normalize-newsletter.ts", ["--in", src, "--out", out], { [src]: md }, [out]);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files[1]);
  assert.equal(equivalent("scripts/normalize-newsletter.ts", ["--in", src], { [src]: md }).result.code, 1);
});

test("singularize-md-sections: in-process == spawn", (t) => {
  const path = join(tmp(t), "02-normalized.md");
  const md = "**🚀 LANÇAMENTOS**\n\n**[Um item](https://example.com/a)**\nDescrição.\n";
  const ok = equivalent("scripts/singularize-md-sections.ts", ["--md", path], { [path]: md });
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files[0], md, "a fixture precisa exercitar a escrita");
  assert.equal(equivalent("scripts/singularize-md-sections.ts", [], {}).result.code, 1);
});

test("strip-emdashes-reviewed: in-process == spawn", (t) => {
  const dir = tmp(t);
  const path = join(dir, "02-reviewed.md");
  const md = "Uma frase — com travessão.\n";
  const script = "scripts/strip-emdashes-reviewed.ts";
  const ok = equivalent(script, ["--edition-dir", dir], { [path]: md });
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files[0], md);
  assert.equal(equivalent(script, ["--edition-dir", join(dir, "nao-existe")], {}).result.code, 3);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

test("validate-frontmatter-yaml: in-process == spawn (ok, falha e uso)", (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, "_internal"));
  const md = join(dir, "02-reviewed.md");
  const json = join(dir, "_internal", "intentional-error.json");
  const script = "scripts/validate-frontmatter-yaml.ts";
  const record = { description: "d", location: "DESTAQUE 1", category: "factual", correct_value: "c", reveal: "r" };
  assert.equal(equivalent(script, ["--md", md], { [md]: "x\n", [json]: JSON.stringify(record) }).result.code, 0);
  assert.equal(equivalent(script, ["--md", md], { [md]: "x\n", [json]: "{}" }).result.code, 1);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("validate-section-structure: in-process == spawn (igual, mudou e ausente)", (t) => {
  const dir = tmp(t);
  const before = join(dir, "antes.md");
  const after = join(dir, "depois.md");
  const md = "**DESTAQUE 1 | PRODUTO**\n\nTexto.\n\n---\n\n**🚀 LANÇAMENTOS**\n\nItem.\n";
  const script = "scripts/validate-section-structure.ts";
  const args = ["--before", before, "--after", after];
  assert.equal(equivalent(script, args, { [before]: md, [after]: md }).result.code, 0);
  assert.equal(equivalent(script, args, { [before]: md, [after]: "Texto.\n" }).result.code, 1);
  assert.equal(equivalent(script, ["--before", before, "--after", join(dir, "nada.md")], { [before]: md }).result.code, 2);
});

test("measure-highlights: in-process == spawn (ok, ausente e uso)", (t) => {
  const dir = tmp(t);
  const md = join(dir, "02-reviewed.md");
  const script = "scripts/measure-highlights.ts";
  const ok = equivalent(script, [md], { [md]: "DESTAQUE 1 | PRODUTO\n\nTítulo\nhttps://example.com/a\n\nTexto.\n" });
  assert.equal(ok.result.code, 0);
  assert.equal(equivalent(script, [join(dir, "nada.md")], {}).result.code, 2);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("validate-stage-2-outputs: in-process == spawn (ok com warn, falha e uso)", (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, "_internal"));
  const draft = join(dir, "_internal", "02-draft.md");
  const social = join(dir, "_internal", "03-social.tmp.md");
  const script = "scripts/validate-stage-2-outputs.ts";
  const ok = equivalent(script, ["--edition-dir", dir], { [draft]: "x\n", [social]: "y\n" });
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stderr, /social-curto ausente/);
  assert.equal(equivalent(script, ["--edition-dir", dir], { [draft]: "", [social]: "y\n" }).result.code, 1);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

test("verify-agent-outputs: in-process == spawn (ok, defasado, ausente e uso)", (t) => {
  const dir = tmp(t);
  const out = join(dir, "02-draft.md");
  const script = "scripts/verify-agent-outputs.ts";
  const args = ["--agent", "writer", "--paths", out];
  assert.equal(equivalent(script, args, { [out]: "x\n" }).result.code, 0);
  assert.equal(equivalent(script, [...args, "--since", "2999-01-01T00:00:00Z"], { [out]: "x\n" }).result.code, 1);
  assert.equal(equivalent(script, ["--paths", join(dir, "nada.md")], {}).result.code, 1);
  assert.equal(equivalent(script, [...args, "--since", "ontem"], {}).result.code, 2);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("resolve-clarice-input: in-process == spawn (ok com vazio pulado, sem insumo e uso)", (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, "_internal"));
  const humanized = join(dir, "_internal", "02-humanized.md");
  const normalized = join(dir, "_internal", "02-normalized.md");
  const persisted = join(dir, "_internal", "02-clarice-input.txt");
  const script = "scripts/resolve-clarice-input.ts";
  const ok = equivalent(script, ["--edition-dir", dir], { [humanized]: "", [normalized]: "x\n" }, [persisted]);
  assert.equal(ok.result.code, 0);
  assert.equal(ok.files[2], "02-normalized.md\n");
  assert.equal(equivalent(script, ["--edition-dir", join(dir, "nada")], {}).result.code, 1);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

test("sync-eia-block: in-process == spawn (no-op, --from 01 sem origem, ausente e uso)", (t) => {
  const dir = tmp(t);
  const reviewed = join(dir, "02-reviewed.md");
  const script = "scripts/sync-eia-block.ts";
  assert.equal(equivalent(script, ["--edition-dir", dir], { [reviewed]: "Texto.\n" }).result.code, 0);
  assert.equal(equivalent(script, ["--edition-dir", dir, "--from", "01"], { [reviewed]: "Texto.\n" }).result.code, 3);
  assert.equal(equivalent(script, ["--edition-dir", join(dir, "nada")], {}).result.code, 3);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

test("sync-eia-block: in-process == spawn gravando 01-eia.md", (t) => {
  const dir = tmp(t);
  const reviewed = join(dir, "02-reviewed.md");
  const eia = join(dir, "01-eia.md");
  const body = (credit: string) => `**É IA?**\n\n${credit}\n\nResultado da última edição: 50%.\n`;
  const ok = equivalent("scripts/sync-eia-block.ts", ["--edition-dir", dir], {
    [reviewed]: `Intro.\n\n---\n\n${body("Foto corrigida de um gato.")}\n---\n`,
    [eia]: body("Foto de um gato."),
  });
  assert.equal(ok.result.code, 0);
  assert.match(ok.files[1] ?? "", /Foto corrigida/, "a fixture precisa exercitar a escrita");
});

test("verify-clarice-coupons: in-process == spawn (preservado, sumiu, ausente e uso)", (t) => {
  const dir = tmp(t);
  const pre = join(dir, "pre.md");
  const post = join(dir, "post.md");
  const script = "scripts/verify-clarice-coupons.ts";
  const args = ["--pre", pre, "--post", post];
  const md = "Use NEWS25 em clarice.ai/precos-planos?via=diaria\n";
  assert.equal(equivalent(script, args, { [pre]: md, [post]: md }).result.code, 0);
  assert.equal(equivalent(script, args, { [pre]: md, [post]: "sem cupom\n" }).result.code, 1);
  assert.equal(equivalent(script, ["--pre", pre, "--post", join(dir, "nada.md")], { [pre]: md }).result.code, 0);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("verify-clarice-url-stability: in-process == spawn (estável, mudou, ausente e uso)", (t) => {
  const dir = tmp(t);
  const pre = join(dir, "pre.md");
  const post = join(dir, "post.md");
  const script = "scripts/verify-clarice-url-stability.ts";
  const args = ["--pre", pre, "--post", post];
  const md = (url: string) => `**🚀 LANÇAMENTOS**\n\n**[Item](${url})**\nDescrição.\n\n---\n`;
  const a = md("https://example.com/a");
  assert.equal(equivalent(script, args, { [pre]: a, [post]: a }).result.code, 0);
  assert.equal(equivalent(script, args, { [pre]: a, [post]: md("https://example.com/b") }).result.code, 1);
  assert.equal(equivalent(script, ["--pre", pre, "--post", join(dir, "nada.md")], { [pre]: a }).result.code, 2);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("insert-titulo-subtitulo: in-process == spawn (grava, sem destaque e uso)", (t) => {
  const md = join(tmp(t), "02-reviewed.md");
  const script = "scripts/insert-titulo-subtitulo.ts";
  const text =
    "**DESTAQUE 1 | PRODUTO**\n\n**[Primeiro título](https://example.com/a)**\n\nTexto.\n\n---\n\n" +
    "**DESTAQUE 2 | BRASIL**\n\n**[Segundo título](https://example.com/b)**\n\nTexto.\n";
  const ok = equivalent(script, ["--in", md], { [md]: text });
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files[0], text, "a fixture precisa exercitar a escrita");
  assert.equal(equivalent(script, ["--in", md], { [md]: "Sem destaque.\n" }).result.code, 1);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

/** Carimbos de hora gravados pelo CLI mudam entre os dois lados. */
const noClock = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ts>");

/** Como `equivalent`, mas compara a árvore INTEIRA de `dir`: pega arquivo
 * gravado ou apagado que o teste não previu. */
function equivalentDir(script: string, args: string[], dir: string, files: Record<string, string>) {
  const reset = () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text, "utf8");
    }
  };
  const tree = (): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .sort()
        .map((p) => [relative(dir, p).replaceAll("\\", "/"), noClock(readFileSync(p, "utf8"))]),
    );
  const norm = (r: { code: number | null; stdout: string; stderr: string }) => ({
    code: r.code,
    stdout: noClock(r.stdout),
    stderr: noClock(r.stderr),
  });
  reset();
  const child = norm(spawnCli(script, args));
  const childTree = tree();
  reset();
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(norm(inProc), child);
  assert.deepEqual(tree(), childTree);
  return { result: inProc, files: childTree };
}

const approvedFixture = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    highlights: [{ rank: 1, article: { url: "https://openai.com/index/a", title: "Introducing A" } }],
    lancamento: [],
    radar: [{ url: "https://example.com/r", title: "Radar", score: 50 }],
    use_melhor: [],
    video: [],
    coverage: { editor_submitted: 1, diaria_discovered: 2, selected: 9, line: "linha antiga" },
    ...extra,
  });

test("apply-stage2-caps: in-process == spawn (grava, ausente, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/apply-stage2-caps.ts";
  const args = ["--in", join(dir, "in.json"), "--out", join(dir, "out.json")];
  const ok = equivalentDir(script, args, dir, { "in.json": approvedFixture() });
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files["out.json"], "a fixture precisa exercitar a escrita");
  assert.equal(equivalentDir(script, args, dir, {}).result.code, 1);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 1);
  // exceção não tratada: o stack difere, o desfecho (exit 1, nada gravado) não.
  writeFileSync(join(dir, "in.json"), "{", "utf8");
  const bad = tryStageRunInProcess(script, args, REPO);
  assert.equal(bad?.code, spawnCli(script, args).code);
  assert.match(bad?.stderr ?? "", /SyntaxError/);
  assert.equal(existsSync(join(dir, "out.json")), false);
});

test("merge-social-md: in-process == spawn (grava e apaga tmps, artefato, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/merge-social-md.ts";
  const args = ["--edition-dir", dir];
  const ok = equivalentDir(script, args, dir, {
    "_internal/03-social.tmp.md": "# Social\n\n## d1\n\nTexto.\n",
    "_internal/03-curto.tmp.md": "## d1\n\nCurto.\n",
    "_internal/01-approved.json": approvedFixture(),
  });
  assert.equal(ok.result.code, 0);
  assert.deepEqual(Object.keys(ok.files), ["03-social.md", "_internal/.social-source-hash.json", "_internal/01-approved.json"]);
  const leak = { "_internal/03-social.tmp.md": "## d1\n\nTexto.\n</content>\n</invoke>\n\n## d2\n\nX.\n" };
  assert.equal(equivalentDir(script, args, dir, leak).result.code, 1);
  assert.equal(equivalentDir(script, args, dir, {}).result.code, 1);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 1);
});

test("validate-domains: in-process == spawn (ok, agregador, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-domains.ts";
  const md = join(dir, "02-reviewed.md");
  const args = [md, "--pre-fact-check"];
  assert.equal(equivalentDir(script, args, dir, { "02-reviewed.md": "https://openai.com/index/a\n" }).result.code, 0);
  assert.equal(equivalentDir(script, args, dir, { "02-reviewed.md": "https://flipboard.com/x\n" }).result.code, 1);
  assert.equal(equivalentDir(script, args, dir, {}).result.code, 2);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 2);
});

test("validate-lancamentos: in-process == spawn (md e approved: ok, falha, gravação e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-lancamentos.ts";
  const md = join(dir, "02-reviewed.md");
  const lanc = (url: string) => `**🚀 LANÇAMENTOS**\n\n**[Introducing GPT-9](${url})**\nDescrição.\n\n---\n`;
  const official = { "02-reviewed.md": lanc("https://openai.com/index/introducing-gpt-9") };
  assert.equal(equivalentDir(script, [md], dir, official).result.code, 0);
  const press = { "02-reviewed.md": lanc("https://example.com/noticia") };
  assert.equal(equivalentDir(script, [md], dir, press).result.code, 1);
  const json = join(dir, "01-approved.json");
  const removed = equivalentDir(script, ["--approved", json, "--write-removed", join(dir, "removed.json")], dir, {
    "01-approved.json": approvedFixture({ lancamento: [{ url: "https://example.com/noticia", title: "X" }] }),
  });
  assert.equal(removed.result.code, 1);
  assert.ok(removed.files["removed.json"]);
  assert.equal(equivalentDir(script, ["--approved", json], dir, {}).result.code, 2);
  assert.equal(equivalentDir(script, ["--approved", json], dir, { "01-approved.json": "{" }).result.code, 2);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 2);
});

test("lint-social-md: in-process == spawn nas 3 formas do runner", (t) => {
  const dir = tmp(t);
  const script = "scripts/lint-social-md.ts";
  const social = join(dir, "03-social.md");
  const pre = join(dir, "pre.md");
  const md = "# Social\n\n## d1\n\nTexto do post.\n";
  const headers = ["--check", "platform-headers-unicos", "--md", social];
  assert.equal(equivalentDir(script, headers, dir, { "03-social.md": md }).result.code, 0);
  assert.equal(equivalentDir(script, headers, dir, { "03-social.md": `${md}\n# Social\n` }).result.code, 1);
  assert.equal(equivalentDir(script, headers, dir, {}).result.code, 2);
  const cov = ["--check", "humanizer-section-coverage", "--pre", pre, "--md", social];
  equivalentDir(script, cov, dir, { "pre.md": md, "03-social.md": md });
  equivalentDir(script, ["--stage", "2", "--json", "--edition-dir", dir], dir, { "03-social.md": md });
  assert.equal(equivalentDir(script, ["--stage", "2", "--json"], dir, {}).result.code, 2);
});

test("lint-social-numbers: in-process == spawn (aviso, --fix, blocker, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/lint-social-numbers.ts";
  const social = join(dir, "03-social.md");
  const args = ["--social", social, "--approved", join(dir, "01-approved-capped.json")];
  const files = {
    "03-social.md": "# Social\n\n## d1\n\nUS$ 9 bilhões.\n\n### comment_diaria\n\nE mais 9 destaques.\n",
    "01-approved-capped.json": approvedFixture(),
  };
  assert.equal(equivalentDir(script, args, dir, files).result.code, 0);
  equivalentDir(script, [...args, "--fix"], dir, files);
  const literal = { ...files, "03-social.md": "## d1\n\n### comment_diaria\n\nE mais {outros_count} destaques.\n" };
  assert.equal(equivalentDir(script, [...args, "--post-stage5"], dir, literal).result.code, 1);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 1);
  // ENOENT não tratado: exit 1 nos dois caminhos.
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.equal(inProc?.code, spawnCli(script, args).code);
  assert.match(inProc?.stderr ?? "", /ENOENT/);
});

test("check-humanizer-social: in-process == spawn (record-run, pendência, write, recusas)", (t) => {
  const dir = tmp(t);
  const script = "scripts/check-humanizer-social.ts";
  const pre = join(dir, "_internal", "pre.md");
  const post = join(dir, "_internal", "post.md");
  const before = "# Social\n\n## d1\n\nTexto antigo.\n";
  const after = "# Social\n\n## d1\n\nTexto novo.\n";
  const files = { "_internal/pre.md": before, "_internal/post.md": after, "03-social.md": after };
  const record = (step: string) => ["--record-run", "--step", step, "--pre", pre, "--post", post, "--edition-dir", dir];
  const human = equivalentDir(script, record("humanizador"), dir, files);
  assert.equal(human.result.code, 0);
  assert.ok(human.files["_internal/.humanizer-run.json"]);
  // Pendência e selo partem da prova do humanizador já gravada.
  const proven = { ...files, "_internal/.humanizer-run.json": readFileSync(join(dir, "_internal", ".humanizer-run.json"), "utf8") };
  assert.equal(equivalentDir(script, record("clarice"), dir, files).result.code, 0);
  assert.equal(equivalentDir(script, record("humanizador"), dir, { ...files, "_internal/post.md": before }).result.code, 1);
  const pending = ["--record-clarice-pending", "--reason", "clarice_unavailable", "--detail", "timeout", "--edition-dir", dir];
  assert.equal(equivalentDir(script, pending, dir, proven).result.code, 0);
  assert.equal(equivalentDir(script, pending, dir, files).result.code, 1);
  equivalentDir(script, ["--write", "--edition-dir", dir], dir, files);
  assert.equal(equivalentDir(script, ["--write", "--edition-dir", dir], dir, {}).result.code, 1);
  assert.equal(equivalentDir(script, ["--write"], dir, {}).result.code, 1);
  // Os exits 3 e 4 decidem o ramo pós-gate do runner (#12377).
  const write = ["--write", "--edition-dir", dir];
  equivalentDir(script, write, dir, files);
  const seal = readFileSync(join(dir, "_internal", ".humanizer-social-done.json"), "utf8");
  const edited = { "_internal/.humanizer-social-done.json": seal, "03-social.md": `${after}\nLinha do editor.\n` };
  assert.equal(equivalentDir(script, write, dir, edited).result.code, 3);
  assert.equal(equivalentDir(script, [...write, "--bypass-reason", "gate"], dir, edited).result.code, 4);
});

test("sync-coverage-line: in-process == spawn (grava, --check, no-op, sem pool e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/sync-coverage-line.ts";
  const args = ["--edition-dir", dir];
  const files = {
    "02-reviewed.md":
      "Para esta edição, eu (o editor) enviei 5 submissões e a diar.ia.br encontrou outros 130 artigos. " +
      "Selecionamos os 34 mais relevantes para as pessoas que assinam a newsletter.\n",
    "_internal/tmp-articles-raw.json": JSON.stringify([{ url: "https://example.com/a" }, { url: "https://example.com/b" }]),
    "_internal/.marker-inject-inbox-urls.json": JSON.stringify({ editor_blocks: 1, newsletter_blocks: 0 }),
  };
  const ok = equivalentDir(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files["02-reviewed.md"], files["02-reviewed.md"], "a fixture precisa exercitar a escrita");
  assert.equal(equivalentDir(script, [...args, "--check"], dir, files).result.code, 1);
  assert.equal(equivalentDir(script, args, dir, { "02-reviewed.md": "Sem contagem.\n" }).result.code, 0);
  assert.equal(equivalentDir(script, args, dir, { "02-reviewed.md": files["02-reviewed.md"] }).result.code, 1);
  assert.equal(equivalentDir(script, args, dir, {}).result.code, 1);
  assert.equal(equivalentDir(script, [], dir, {}).result.code, 2);
});

test("exceção não tratada: mesmo exit code e causa no stderr; process.exit restaurado", (t) => {
  const missing = join(tmp(t), "nada.md");
  const args = ["--md", missing];
  const exit = process.exit;
  const inProc = realExec(REPO)("scripts/singularize-md-sections.ts", args);
  const child = spawnCli("scripts/singularize-md-sections.ts", args);
  assert.equal(inProc.code, child.code);
  assert.match(inProc.stderr, /ENOENT/);
  assert.match(child.stderr, /ENOENT/);
  assert.equal(process.exit, exit);
});

test("root ou cwd diferente do checkout: segue por spawn", (t) => {
  const other = tmp(t);
  for (const script of Object.keys(STAGE2_LOCAL_CLIS)) {
    assert.equal(tryStageRunInProcess(script, [], other), undefined, script);
  }
});

test("execução in-process anota o uso do script; fora do checkout não anota (#16535)", (t) => {
  const seen: string[] = [];
  registerStage2LocalClisInProcess((url) => seen.push(url));
  t.after(() => registerStage2LocalClisInProcess());
  const other = tmp(t);
  for (const script of Object.keys(STAGE2_LOCAL_CLIS)) {
    tryStageRunInProcess(script, [], other);
    assert.equal(tryStageRunInProcess(script, [], REPO)?.code !== undefined, true, script);
  }
  assert.deepEqual(seen, Object.keys(STAGE2_LOCAL_CLIS).map((s) => pathToFileURL(join(REPO, s)).href));
});
