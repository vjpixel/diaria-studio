/** #18006: agente com imagem no agy no Windows. Regras medidas em `docs/antigravity-edicao.md`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AgyAgentError, assertNoCommonShares, buildAgyArgs, denyAllBut, otherDriveRules, realExec, realOrSelf, restrictReadTo, SHARES_QUERY } from "../scripts/lib/agy-agent-call.ts";
import { agyImageCwdBase } from "../scripts/lib/antigravity-env.js";

test("irmão que é link para um ancestral não vira regra, senão nega a própria pasta", () => {
  const root = resolve("/");
  const users = join(root, "Users");
  const pub = join(users, "Public");
  const dir = join(pub, "work");
  const tree: Record<string, string[]> = { [root]: ["Users", "Documents and Settings", "outro"], [users]: ["Public", "eu", "atalho"], [pub]: ["work", "igual", "vizinho"] };
  const links: Record<string, string> = {
    [join(root, "Documents and Settings")]: users,
    [join(users, "atalho")]: root,
    [join(pub, "igual")]: dir,
  };
  const rules = denyAllBut(dir, (d) => tree[d], (p) => links[p] ?? p);
  assert.deepEqual(rules, [join(pub, "vizinho"), join(users, "eu"), join(root, "outro")].map((p) => `read_file(${p})`));
});

test("link para fora da cadeia de ancestrais continua negado", () => {
  const root = resolve("/");
  const dir = join(root, "a", "work");
  const tree: Record<string, string[]> = { [root]: ["a", "b"], [dirname(dir)]: ["work", "atalho"] };
  const rules = denyAllBut(dir, (d) => tree[d], (p) => (p === join(root, "a", "atalho") ? join(root, "b") : p));
  assert.deepEqual(rules, [join(root, "a", "atalho"), join(root, "b")].map((p) => `read_file(${p})`));
});

test("as outras letras de unidade são negadas por inteiro", () => {
  const rules = otherDriveRules("c:\\Users\\Public\\diaria-agy-img\\x", "win32");
  assert.equal(rules.length, 25);
  for (const l of ["D", "G", "H", "Z"]) assert.ok(rules.includes(`read_file(${l}:\\)`), l);
  assert.ok(!rules.includes("read_file(C:\\)"));
  assert.deepEqual(otherDriveRules("/dev/shm/x", "linux"), []);
});

const prepError = (re: RegExp) => (e: unknown) => e instanceof AgyAgentError && e.prep && !e.quota && re.test(e.message);

test("no Windows, pasta sem letra de unidade é erro, não lista vazia", () => {
  for (const dir of ["\\\\host\\Public\\diaria-agy-img\\x", "\\Public\\x", "/dev/shm/x"]) {
    assert.throws(() => otherDriveRules(dir, "win32"), prepError(/sem letra de unidade/), dir);
  }
});

test("realpath que falha com EPERM ainda gera a regra", () => {
  const eperm = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
  const root = resolve("/");
  const dir = join(root, "a", "work");
  const tree: Record<string, string[]> = { [root]: ["a", "outro-usuario"], [dirname(dir)]: ["work"] };
  const rules = denyAllBut(dir, (d) => tree[d], (p) => realOrSelf(p, eperm));
  assert.deepEqual(rules, [`read_file(${join(root, "outro-usuario")})`]);
});

// Valores de `Type` do Win32_Share: https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-share
// (0 disco, 1 impressora, 2147483648 disco administrativo, 2147483651 IPC administrativo). O 1073741824 é o
// STYPE_TEMPORARY de lmshare.h, que a página do Win32_Share não lista.
test("compartilhamento especial passa; comum, ou lista ilegível, recusa", () => {
  const special = "2147483648|ADMIN$\r\n2147483648|C$\r\n2147483651|IPC$\r\nFIM\r\n";
  assert.doesNotThrow(() => assertNoCommonShares(() => special));
  assert.doesNotThrow(() => assertNoCommonShares(() => "FIM\n"));
  // Disco, oculto criado à mão, impressora e temporário não têm o bit especial.
  for (const line of ["0|Users", "0|segredo$", "1|Impressora", "1073741824|temp"]) {
    assert.throws(() => assertNoCommonShares(() => `${line}\n${special}`), prepError(/tem compartilhamento de rede/), line);
  }
  assert.throws(() => assertNoCommonShares(() => { throw new Error("timeout"); }), prepError(/não deu para listar.*timeout/));
  for (const out of ["", "2147483648|C$\n"]) assert.throws(() => assertNoCommonShares(() => out), prepError(/incompleta/), out);
  assert.throws(() => assertNoCommonShares(() => "Acesso negado\nFIM\n"), prepError(/ilegível/));
});

test("distribuição WSL registrada recusa; sem a chave passa; leitura com erro recusa", () => {
  const special = "2147483648|C$\r\n";
  assert.throws(() => assertNoCommonShares(() => `${special}WSL|Ubuntu\r\nFIM\r\n`), prepError(/distribuição WSL registrada \(Ubuntu\)/));
  assert.throws(() => assertNoCommonShares(() => `${special}WSL|\r\nFIM\r\n`), prepError(/WSL registrada \(sem nome\)/));
  // Sem a chave, o `catch` não emite linha nenhuma.
  assert.doesNotThrow(() => assertNoCommonShares(() => `${special}FIM\r\n`));
  assert.throws(() => assertNoCommonShares(() => { throw new Error("SecurityException"); }), prepError(/distribuições WSL.*SecurityException/));
  // Uma consulta só, e o único erro engolido é o de chave inexistente.
  assert.match(SHARES_QUERY, /Win32_Share.*CurrentVersion\\Lxss.*catch \[System\.Management\.Automation\.ItemNotFoundException\] \{ \}; 'FIM'$/);
  assert.equal(SHARES_QUERY.match(/catch/g)?.length, 1);
});

/** `realExec` com o processo, o HOME isolado e a lista de compartilhamentos falsos. */
async function fakeExec(shares: () => string, run: (args: string[], cwd: string) => void, platform: NodeJS.Platform = process.platform) {
  const pub = mkdtempSync(join(tmpdir(), "pub-18006-"));
  const image = join(pub, "a.png");
  writeFileSync(image, "x");
  try {
    await realExec(buildAgyArgs("m", 1000), "", { timeoutMs: 1000, images: [image] }, {
      platform,
      env: { PUBLIC: pub },
      shares,
      isolate: () => ({ home: pub, env: {}, cleanup: () => true }),
      run: (async (_cmd: string, args: string[], o: { cwd: string }) => {
        run(args, o.cwd);
        return { status: 0, stdout: "", stderr: "" };
      }) as never,
    });
  } finally {
    rmSync(pub, { recursive: true, force: true });
  }
  return pub;
}

test("realExec com imagem trabalha na base certa e nega a escrita", { skip: !agyImageCwdBase() }, async () => {
  let seen: { args: string[]; cwd: string; files: string[] } | undefined;
  const pub = await fakeExec(() => "FIM\n", (args, cwd) => { seen = { args, cwd, files: readdirSync(cwd) }; });
  assert.ok(seen);
  assert.equal(dirname(seen.cwd), agyImageCwdBase(process.platform, { PUBLIC: pub }));
  assert.deepEqual(seen.files, ["img1-a.png"]);
  assert.ok(!existsSync(seen.cwd));
  const deny: string[] = JSON.parse(seen.args[seen.args.indexOf("--settings") + 1]).permissions.deny;
  assert.ok(deny.includes("write_file(*)"));
  assert.ok(!deny.includes("read_file(*)"));
});

test("realExec no Windows recusa antes de chamar o agy quando há compartilhamento", async () => {
  let called = false;
  await assert.rejects(fakeExec(() => "0|Users\nFIM\n", () => { called = true; }, "win32"), prepError(/Users/));
  assert.equal(called, false);
});

test("na suíte, realExec sem `run`, `isolate` ou `shares` falsos é recusado", async () => {
  const run = (async () => { throw new Error("não era para chamar"); }) as never;
  const isolate = () => ({ home: "", env: {}, cleanup: () => true });
  const opts = { timeoutMs: 1000, images: ["a.png"] };
  for (const deps of [{}, { run }, { run, isolate }]) {
    await assert.rejects(realExec([], "", opts, { platform: "win32", ...deps }), /agy \(agente\)/);
  }
});

test("no Windows as regras cobrem outras unidades, mantêm as demais negações e cabem na linha de comando", { skip: process.platform !== "win32" }, () => {
  const dir = join(agyImageCwdBase()!, "agy-agent-teste");
  const args = restrictReadTo(buildAgyArgs("m", 1000), dir);
  const settings = args[args.indexOf("--settings") + 1];
  const deny: string[] = JSON.parse(settings).permissions.deny;
  assert.ok(!deny.includes("read_file(*)"));
  assert.ok(deny.includes("command(*)"));
  assert.ok(deny.some((r) => /^read_file\([A-BD-Z]:\\\)$/.test(r)));
  assert.ok(args.join(" ").length < 20_000, String(args.join(" ").length));
});

test("pasta do agente com imagem: só Linux e Windows, fora do perfil no Windows", () => {
  assert.equal(agyImageCwdBase("linux"), "/dev/shm");
  assert.equal(agyImageCwdBase("win32", { PUBLIC: "D:\\Public" }), "D:\\Public\\diaria-agy-img");
  assert.equal(agyImageCwdBase("win32", {}), "C:\\Users\\Public\\diaria-agy-img");
  assert.equal(agyImageCwdBase("darwin"), undefined);
});
