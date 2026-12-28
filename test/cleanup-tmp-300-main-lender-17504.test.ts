/**
 * test/cleanup-tmp-300-main-lender-17504.test.ts (#17504) — o filtro do laço
 * em `main`: pasta `s/{número}` preservada INTEIRA não é replanejada sozinha.
 * Sozinha ela perderia a informação de que outra lê os objetos git dela
 * (`alternates`) e sairia. Roda o script só contra diretórios sintéticos, e um
 * `--dry-run` confere isso antes da remoção: no `300` o `/tmp` real tem
 * trabalho de outras sessões.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./_helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dirname, "..");

/** Lança se o plano do ensaio citar algo fora das duas raízes sintéticas. */
function assertPlanIsSynthetic(out: string, claudeDir: string, tmpRoot: string): void {
  assert.ok(out.includes(`claudeDir=${claudeDir} `), out);
  assert.ok(out.includes(`tmpRoot=${tmpRoot} `), out);
  // Os arquivos do cache tsx saem sem caminho no ensaio: só a contagem.
  assert.match(out, /arquivos do cache tsx: 0\./);
  const outside = (out.match(/(?<=[\s=])\/[^\s,()]+/g) ?? []).filter(
    (p) => ![claudeDir, tmpRoot].some((root) => p === root || p.startsWith(`${root}/`)),
  );
  assert.deepEqual(outside, [], out);
}

function age(path: string): void {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n));
  const t = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  lutimesSync(path, t, t);
}

describe("#17504 — main não replaneja pasta preservada inteira", () => {
  it(
    "a emprestadora de objetos fica; a parada comum sai",
    { skip: process.platform !== "linux" && "sem /proc o script não apaga nenhuma pasta s/ (só Linux)" },
    () => {
      const claudeDir = realpathSync(tempDir("cleanup-17504-claude-"));
      const make = (name: string): string => {
        const dir = join(claudeDir, "s", name);
        mkdirSync(join(dir, "scratchpad"), { recursive: true });
        writeFileSync(join(dir, "scratchpad", "f"), "x");
        return dir;
      };
      const stale = make("100000000001");
      const lender = make("100000000002");
      const borrower = make("100000000003");

      // Repo sem commit: sozinho, não tem trabalho local e seria apagável.
      const repo = join(lender, "scratchpad", "repo");
      const { GIT_DIR: _d, GIT_WORK_TREE: _w, ...env } = process.env;
      const init = spawnSync("git", ["init", "-q", repo], { env, encoding: "utf8" });
      assert.equal(init.status, 0, init.stderr);
      const info = join(borrower, "scratchpad", "clone", ".git", "objects", "info");
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, "alternates"), `${join(repo, ".git", "objects")}\n`);
      for (const dir of [stale, lender, borrower]) age(dir);

      const tmpRoot = realpathSync(tempDir("cleanup-17504-tmp-"));
      const run = (...extra: string[]) => {
        const res = spawnSync(
          process.execPath,
          ["--import", "tsx", "scripts/cleanup-tmp-300.ts", "--claude-dir", claudeDir, "--tmp-root", tmpRoot, ...extra],
          { cwd: ROOT, env, encoding: "utf8", timeout: 120_000 },
        );
        assert.equal(res.status, 0, res.stdout + res.stderr);
        return res;
      };
      // Trava: se o ensaio falhar aqui, a remoção de verdade não chega a rodar.
      const dry = run("--dry-run");
      assertPlanIsSynthetic(dry.stdout, claudeDir, tmpRoot);
      assert.ok(dry.stdout.includes(`removeria diretório ${stale}`), dry.stdout);
      const r = run();
      assert.equal(existsSync(stale), false, r.stdout);
      assert.equal(existsSync(join(repo, ".git", "HEAD")), true, r.stdout);
      assert.equal(existsSync(join(lender, "scratchpad", "f")), true, r.stdout);
      assert.equal(existsSync(borrower), true, r.stdout);
    },
  );
});
