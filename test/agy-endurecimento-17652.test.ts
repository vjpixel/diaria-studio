// #17652: sobras do review da #17641 (despacho e gerador; os casos do guard
// ficam em agy-guard-17571.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgyAgentError, callAgyAgent, type AgyAgentCall, type AgyExec } from "../scripts/lib/agy-agent-call.ts";
import { orphanAgySkills } from "../scripts/generate-agy-skills.ts";

const ROOT = resolve(import.meta.dirname, "..");

function fakeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agy-17652-"));
  mkdirSync(join(root, "context/templates"), { recursive: true });
  mkdirSync(join(root, "data"));
  for (const f of ["editorial-rules.md", "audience-profile.md", "templates/newsletter.md"]) writeFileSync(join(root, "context", f), "REGRAS");
  return root;
}
const ok = (files: { path: string; content: string }[], stderr = "") => ({
  status: 0, stderr,
  stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { files, reply: "feito" } } }) + "\n",
});
const call = (root: string, exec: AgyExec, extra: Partial<AgyAgentCall> = {}) =>
  callAgyAgent({ root, agent: "writer-pool", agentMd: "---\neffort: low\n---\nCORPO\n", input: "x", ...extra }, exec);
const prep = (e: unknown) => e instanceof AgyAgentError && e.prep && !e.quota;

test("stderr de chamada com sucesso e contexto de data/ ausente viram aviso", async () => {
  const root = fakeRoot();
  const r = await call(root, async () => ok([], "tool search_web denied\n"), { agent: "writer-destaque" });
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /past-editions-recent\.md não existe/);
  assert.match(r.warnings[1], /search_web denied/);
  assert.deepEqual((await call(root, async () => ok([]))).warnings, []);
});

test("--out fora de data/, em credencial ou em pasta é recusado antes de chamar o agy", async () => {
  const root = fakeRoot();
  mkdirSync(join(root, "data/pasta"));
  const outside = mkdtempSync(join(tmpdir(), "agy-fora-"));
  symlinkSync(outside, join(root, "data/link"), "junction");
  symlinkSync(join(outside, "nao-existe"), join(root, "data/pendurado"), "junction");
  let calls = 0;
  const exec: AgyExec = async () => { calls++; return ok([]); };
  for (const out of ["context/editorial-rules.md", "x.md", "data/../x.md", join(outside, "a.md"), "data/.env", "data/.credentials.json", "data/link/a.md", "data/pendurado/a.md", "data/pasta", "data"]) {
    await assert.rejects(call(root, exec, { outs: [out] }), (e) => prep(e) && /recusado/.test((e as Error).message), out);
  }
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(outside), []);
});

test("falha ao gravar o segundo arquivo não deixa conjunto parcial", async () => {
  const root = fakeRoot();
  writeFileSync(join(root, "data/a.md"), "velho");
  writeFileSync(join(root, "data/arquivo"), "x");
  // Falha na preparação dos temporários: o pai do 2º destino é um arquivo.
  const outs = ["data/a.md", "data/arquivo/b.md"];
  await assert.rejects(call(root, async () => ok(outs.map((path) => ({ path, content: "novo" }))), { outs }), /falha ao gravar/);
  assert.equal(readFileSync(join(root, "data/a.md"), "utf8"), "velho");

  // Falha no rename: o 2º destino vira pasta depois da conferência; o 1º e o 3º voltam.
  const outs2 = ["data/a.md", "data/b.md", "data/novo.md"];
  const exec: AgyExec = async () => {
    mkdirSync(join(root, "data/b.md"));
    return ok(outs2.map((path) => ({ path, content: "novo" })));
  };
  await assert.rejects(call(root, exec, { outs: [outs2[0], outs2[2], outs2[1]] }), /falha ao gravar/);
  assert.equal(readFileSync(join(root, "data/a.md"), "utf8"), "velho");
  assert.equal(existsSync(join(root, "data/novo.md")), false);
  assert.deepEqual(readdirSync(join(root, "data")).filter((n) => n.endsWith(".tmp")), []);
});

test("dois --out para o mesmo arquivo não se atropelam no temporário", async () => {
  const root = fakeRoot();
  const outs = ["data/a.md", "./data/a.md"];
  await call(root, async () => ok([{ path: "data/a.md", content: "novo" }]), { outs });
  assert.equal(readFileSync(join(root, "data/a.md"), "utf8"), "novo");
});

test("erro de preparo é distinto de falha do agente", async () => {
  const root = fakeRoot();
  await assert.rejects(call(root, async () => ok([]), { reads: ["data/nao-existe"] }), prep);
  const enoent = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
  await assert.rejects(call(root, async () => ({ status: null, stdout: "", stderr: "", error: enoent })), prep);
  await assert.rejects(call(root, async () => { throw new Error("sem HOME"); }), prep);
  await assert.rejects(call(root, async () => ({ status: 1, stdout: "", stderr: "boom" })), (e) => e instanceof AgyAgentError && !e.prep);
});

test("agy-agent.ts sai 3 em input ausente e agente inexistente", () => {
  // Os dois casos falham antes de o `agy` ser procurado.
  const run = (agent: string, input: string) =>
    spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/agy-agent.ts"), "--agent", agent, "--input-file", input], { cwd: ROOT, encoding: "utf8" }).status;
  assert.equal(run("writer-pool", join(ROOT, "nao-existe.txt")), 3);
  assert.equal(run("agente-que-nao-existe", join(ROOT, "package.json")), 3);
});

test("skill gerada fora do config é órfã; escrita à mão, não", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-orfa-"));
  const put = (name: string, text: string) => {
    mkdirSync(join(root, ".agents/skills", name), { recursive: true });
    writeFileSync(join(root, ".agents/skills", name, "SKILL.md"), text);
  };
  const marker = "<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->";
  put("humanizador-agy", marker);
  put("antiga-agy", marker);
  put("manual-agy", "à mão");
  assert.deepEqual(orphanAgySkills(root), [join(root, ".agents/skills/antiga-agy/SKILL.md")]);
  assert.deepEqual(orphanAgySkills(ROOT), []);
});
