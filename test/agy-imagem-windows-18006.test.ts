/** #18006: agente com imagem no agy no Windows. Regras medidas em `docs/antigravity-edicao.md`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { buildAgyArgs, denyAllBut, otherDriveRules, restrictReadTo } from "../scripts/lib/agy-agent-call.ts";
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
  const rules = otherDriveRules("c:\\Users\\Public\\diaria-agy-img\\x");
  assert.equal(rules.length, 25);
  for (const l of ["D", "G", "H", "Z"]) assert.ok(rules.includes(`read_file(${l}:\\)`), l);
  assert.ok(!rules.includes("read_file(C:\\)"));
  assert.deepEqual(otherDriveRules("/dev/shm/x"), []);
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
