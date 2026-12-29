/**
 * #17689: o `agy --bg-updater` sobrevivia à chamada e segurava o HOME isolado no
 * Windows. O efeito da variável só se mede com o `agy` real (medição na PR); aqui
 * fica preso que ela chega ao subprocesso e que sobras antigas são apagadas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIsolatedHome, sanitizedEnv, sweepStaleHomes } from "../scripts/lib/antigravity-env.js";

const HOUR = 60 * 60 * 1000;

describe("#17689 — atualizador do agy", () => {
  it("o ambiente isolado desliga a atualização automática, mesmo que o de fora a ligue", () => {
    const iso = createIsolatedHome(sanitizedEnv({ HOME: "/nao-existe", AGY_CLI_DISABLE_AUTO_UPDATE: "0" }));
    try {
      assert.equal(iso.env.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
    } finally {
      iso.cleanup();
    }
  });

  it("apaga só pasta do agy com mais de 24 h, e nunca o alvo de um link", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-17689-"));
    try {
      const make = (name: string, ageHours: number) => {
        const dir = path.join(tmpDir, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "x"), "x");
        const at = new Date(Date.now() - ageHours * HOUR);
        fs.utimesSync(dir, at, at);
        return dir;
      };
      const stale = make("agy-home-velha", 25);
      // #17721: as pastas de trabalho entram na mesma limpeza.
      const work = ["antigravity-img-", "agy-topic-", "agy-agent-", "agy-ask-"];
      const staleWork = work.map((prefix) => make(`${prefix}velha`, 25));
      const running = ["agy-home-", ...work].map((prefix) => make(`${prefix}em-uso`, 1));
      const other = make("agy-preflight-velha", 25);
      const target = make("alvo", 25);
      fs.symlinkSync(target, path.join(stale, "link"), "junction");
      const at = new Date(Date.now() - 25 * HOUR);
      fs.utimesSync(stale, at, at);
      sweepStaleHomes({ tmpDir });
      for (const dir of [stale, ...staleWork]) assert.equal(fs.existsSync(dir), false, dir);
      for (const dir of [...running, other]) assert.ok(fs.existsSync(dir), dir);
      assert.ok(fs.existsSync(path.join(target, "x")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("createIsolatedHome apaga a sobra antiga antes de criar o seu", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-17689-"));
    try {
      const stale = path.join(tmpDir, "agy-home-velha");
      fs.mkdirSync(stale);
      const at = new Date(Date.now() - 25 * HOUR);
      fs.utimesSync(stale, at, at);
      const iso = createIsolatedHome({ HOME: "/nao-existe" }, { tmpDir });
      assert.equal(fs.existsSync(stale), false);
      assert.equal(path.dirname(iso.home), tmpDir);
      iso.cleanup();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pasta temporária ilegível não derruba a chamada", () => {
    assert.doesNotThrow(() => sweepStaleHomes({ tmpDir: "/nao-existe-17689" }));
  });
});
