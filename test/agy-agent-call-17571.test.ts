import { test } from "node:test";
import { runWithTreeKill } from "../scripts/lib/tree-kill.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyModelsFor, buildAgentPrompt, AgyAgentError, parseAgentRun, buildAgyArgs, restrictReadTo, denyAllBut, callAgyAgent, matchOutputs, resolveReadable, type AgyAgentCall, type AgyExec } from "../scripts/lib/agy-agent-call.ts";

const agentMd = "---\nname: writer-destaque\nmodel: claude-opus-5-6\neffort: low\n---\nCORPO DO AGENTE\n";
const call = (root: string, exec: AgyExec, extra: Partial<AgyAgentCall> = {}) =>
  callAgyAgent({ root, agent: "writer-destaque", agentMd, input: "x", ...extra }, exec);

function fakeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agy-call-test-"));
  for (const d of ["context", "data"]) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(join(root, "context/templates"));
  for (const f of ["editorial-rules.md", "audience-profile.md", "templates/newsletter.md"]) writeFileSync(join(root, "context", f), "REGRAS");
  writeFileSync(join(root, "data/in.txt"), "FONTE");
  writeFileSync(join(root, "data/.env"), "ISCA");
  return root;
}
test("acento partido entre dois pedaços da saída chega inteiro", async () => {
  const code = "const b=Buffer.from('ção');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),200)";
  const r = await runWithTreeKill(process.execPath, ["-e", code], { timeoutMs: 20_000 });
  assert.equal(r.stdout, "ção");
});

// Evento `result` do stream-json: https://antigravity.google/docs/cli/headless (conferido no agy 1.6.4, 12/2026).
const ok = (files: { path: string; content: string }[]) => ({
  status: 0, stderr: "", stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { files, reply: "feito" }, usage: { total_tokens: 7 } } }) + "\n",
});
const fail = (error: string) => ({ status: 1, stderr: "", stdout: JSON.stringify({ event: "result", result: { status: "ERROR", error } }) + "\n" });

test("embute corpo, contexto e entradas, e grava só o arquivo pedido", async () => {
  const root = fakeRoot();
  let sent = "";
  const exec: AgyExec = async (_a, input) => { sent = input; return ok([{ path: "data/out.md", content: "texto" }]); };
  const r = await call(root, exec, { input: "TAREFA X", reads: ["data/in.txt"], outs: ["data/out.md"] });
  for (const s of ["CORPO DO AGENTE", "REGRAS", "FONTE", "TAREFA X"]) assert.ok(sent.includes(s), s);
  assert.equal(readFileSync(join(root, "data/out.md"), "utf8"), "texto");
  assert.equal(r.fellBack, false);
  assert.equal(r.usage.total_tokens, 7);
});

test("cota esgotada troca de modelo; outro erro não", async () => {
  const root = fakeRoot();
  const models: string[] = [];
  const exec: AgyExec = async (args) => {
    models.push(args[args.indexOf("--model") + 1]);
    return models.length === 1 ? fail("RESOURCE_EXHAUSTED: quota") : ok([]);
  };
  const r = await call(root, exec);
  assert.deepEqual(models, ["claude-sonnet-5-5-low", "gemini-4-neon-low"]);
  assert.equal(r.fellBack, true);
  let calls = 0;
  await assert.rejects(call(root, async () => { calls++; return fail("Authentication required"); }), /Authentication/);
  assert.equal(calls, 1);
  await assert.rejects(call(root, async () => fail("quota")), (e) => e instanceof AgyAgentError && e.quota);
});

test("segredo e arquivo fora do projeto nunca entram no prompt", () => {
  const root = fakeRoot();
  writeFileSync(join(root, "data/.fb-credentials.json"), "ISCA");
  writeFileSync(join(root, "solto.txt"), "x");
  const outside = join(mkdtempSync(join(tmpdir(), "agy-fora-")), "a.txt");
  writeFileSync(outside, "x");
  for (const p of ["data/.env", "data/.fb-credentials.json", "solto.txt", "data/../solto.txt", outside]) {
    assert.throws(() => resolveReadable(root, p), /recusado/, p);
  }
  assert.ok(resolveReadable(root, "data/in.txt"));
});

test("regra do projeto ausente derruba a chamada em vez de sumir do prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-sem-contexto-"));
  await assert.rejects(call(root, async () => ok([])), /contexto obrigatório/);
});

test("resposta incompleta, extra, vazia ou com JSON inválido falha", () => {
  const f = (path: string, content = "x") => ({ path, content });
  assert.throws(() => matchOutputs([], ["a.md"]), /não devolveu/);
  assert.throws(() => matchOutputs([f("a.md"), f("b.md")], ["a.md"]), /não pedido/);
  assert.throws(() => matchOutputs([f("a.md", " ")], ["a.md"]), /vazio/);
  assert.throws(() => matchOutputs([f("a.json", "{")], ["a.json"]), /JSON inválido/);
  assert.equal(matchOutputs([f("./d/a.md")], ["d/a.md"]).get("d/a.md"), "x");
});

test("leitura, shell e rede ficam negados; -p por último", () => {
  const a = buildAgyArgs("m", 1000);
  assert.equal(a.at(-1), "-p=");
  assert.ok(!a.includes("--dangerously-skip-permissions"));
  const deny: string[] = JSON.parse(a[a.indexOf("--settings") + 1]).permissions.deny;
  for (const r of ["read_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]) assert.ok(deny.includes(r), r);
});

test("modelos: só o destaque usa o Claude do agy", () => {
  assert.deepEqual(agyModelsFor("fact-checker", "medium"), ["gemini-4-neon-high"]);
  assert.deepEqual(agyModelsFor("scorer", "medium"), ["gemini-4-neon-medium"]);
  assert.deepEqual(agyModelsFor("writer-destaque", "xhigh"), ["claude-sonnet-5-5-high", "gemini-4-neon-high"]);
});

test("um arquivo devolvido nunca vai para dois destinos", () => {
  assert.throws(() => matchOutputs([{ path: "x/a.md", content: "1" }, { path: "q/z.md", content: "2" }], ["x/a.md", "y/a.md"]), /y\/a\.md/);
});

test("com imagem a leitura fica restrita à pasta das cópias", { skip: process.platform !== "linux" }, () => {
  const tree: Record<string, string[]> = { "/": ["home", "dev"], "/dev": ["shm", "null"], "/dev/shm": ["x", "y"] };
  assert.deepEqual(denyAllBut("/dev/shm/x", (d) => tree[d]), ["read_file(/dev/shm/y)", "read_file(/dev/null)", "read_file(/home)"]);
  const args = restrictReadTo(buildAgyArgs("m", 1000), "/dev/shm/x");
  const deny: string[] = JSON.parse(args[args.indexOf("--settings") + 1]).permissions.deny;
  assert.ok(!deny.includes("read_file(*)"));
  assert.ok(deny.includes("command(*)"));
  assert.ok(deny.length > 5);
});

test("cota se classifica pelo erro do agy, não por ruído de login no stderr", () => {
  const quota = (error: string, stderr: string) => {
    try { parseAgentRun({ ...fail(error), stderr }); } catch (e) { return (e as AgyAgentError).quota; }
  };
  assert.equal(quota("RESOURCE_EXHAUSTED", "warning: login cache stale"), true);
  assert.equal(quota("authentication required; quota unknown", ""), false);
});

test("agente que colhe links é recusado antes de gastar cota (#17573)", async () => {
  for (const agent of ["source-researcher", "discovery-searcher"]) {
    let calls = 0;
    await assert.rejects(call(fakeRoot(), async () => { calls++; return ok([]); }, { agent }), (e) => e instanceof AgyAgentError && e.prep && /fetch-websearch-batch/.test(e.message));
    assert.equal(calls, 0);
    // Agente renomeado escaparia da recusa com este teste ainda verde.
    assert.ok(readFileSync(join(import.meta.dirname, "../.claude/agents", `${agent}.md`), "utf8"));
  }
});

// #17937: o aviso do AppArmor indica perfil não carregado (sem ele o `--sandbox` não vale), então não se filtra.
test("aviso de AppArmor no stderr continua no resumo", async () => {
  const warning = "warning: --mode auto is not available: AppArmor restricts unprivileged user namespaces; continuing in the default mode.";
  const r = await call(fakeRoot(), async () => ({ ...ok([]), stderr: warning }));
  assert.ok(r.warnings.some((w) => w.includes(warning)));
});

test("#17979: o texto comum proíbe colher link da busca do Google", () => {
  const prompt = buildAgentPrompt({ body: "corpo", input: "tarefa", files: [], outs: [], images: [] });
  assert.match(prompt.split("# AGENTE")[0], /Nunca colha links da busca do Google/);
});
