/**
 * #17681: a barreira da suíte roda em todo `node` filho de teste. O `realpath`
 * de `data/` abria a raiz do Google Drive, e o driver às vezes não devolve.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { linkTarget } from "../scripts/lib/test-suite-preload.mjs";

const DATA = "C:\\repo\\data";
/** Links do disco local; ler qualquer outro caminho é erro de "não é link". */
function deps(links: Record<string, string>) {
  const read: string[] = [];
  const real: string[] = [];
  return {
    read,
    real,
    platform: "win32",
    readlink: (p: string) => {
      read.push(p);
      if (!(p in links)) throw new Error("EINVAL");
      return links[p];
    },
    realpath: (p: string) => {
      real.push(p);
      return p;
    },
  };
}

describe("#17681: alvo de data/ sem abrir o Drive", () => {
  it("Windows: link para outro disco sai do próprio link, sem realpath", () => {
    for (const raw of ["H:\\My Drive\\diaria", "\\\\?\\H:\\My Drive\\diaria", "H:\\My Drive\\diaria\\"]) {
      const d = deps({ [DATA]: raw });
      assert.equal(linkTarget(DATA, d), "H:\\My Drive\\diaria");
      assert.deepEqual([d.read, d.real], [[DATA], []]);
    }
  });

  it("Windows: raiz do disco e caminho de rede também saem do link", () => {
    for (const [raw, want] of [["H:\\", "H:"], ["\\\\srv\\share\\x", "\\\\srv\\share\\x"]]) {
      const d = deps({ [DATA]: raw });
      assert.equal(linkTarget(DATA, d), want);
      assert.deepEqual(d.real, []);
    }
  });

  it("Windows: ciclo de links termina no realpath", () => {
    const d = deps({ [DATA]: "C:\\b", "C:\\b": DATA });
    assert.equal(linkTarget(DATA, d), DATA);
    assert.deepEqual(d.real, [DATA]);
  });

  it("Windows: link local que leva a outro link segue até sair do disco, e para ali", () => {
    const d = deps({ [DATA]: "..\\main\\data", "C:\\main\\data": "H:\\x" });
    assert.equal(linkTarget(DATA, d), "H:\\x");
    assert.deepEqual([d.read, d.real], [[DATA, "C:\\main\\data"], []]);
  });

  it("Windows: pasta comum ou link local usa o realpath", () => {
    for (const links of [{}, { [DATA]: "C:\\outra" }] as Record<string, string>[]) {
      const d = deps(links);
      assert.equal(linkTarget(DATA, d), DATA);
      assert.deepEqual(d.real, [DATA]);
    }
  });

  it("fora do Windows segue o realpath; ausente vira null", () => {
    const d = deps({ "/r/data": "/mnt/x" });
    assert.equal(linkTarget("/r/data", { ...d, platform: "linux" }), "/r/data");
    assert.deepEqual(d.read, []);
    assert.equal(linkTarget("/nada", { platform: "linux", realpath: () => { throw new Error("ENOENT"); } }), null);
  });

  it("o preload instalado não chama realpath em data/ quando ela é link para outro disco", () => {
    // Checkout falso com uma cópia do preload: o link é simulado, então vale também na CI do Linux.
    const root = mkdtempSync(join(tmpdir(), "barreira-17681-"));
    try {
      const lib = join(root, "scripts", "lib");
      mkdirSync(lib, { recursive: true });
      const copy = join(lib, "test-suite-preload.mjs");
      copyFileSync(fileURLToPath(new URL("../scripts/lib/test-suite-preload.mjs", import.meta.url)), copy);
      const spy = join(root, "spy.cjs");
      writeFileSync(
        spy,
        `const fs = require("node:fs"); const real = [], link = [];
const isData = (p) => /[\\\\/]data$/.test(String(p));
Object.defineProperty(process, "platform", { value: "win32" });
const rl = fs.readlinkSync; fs.readlinkSync = (p, ...a) => { if (!isData(p)) return rl(p, ...a); link.push(p); return "Z:\\\\fora"; };
const rp = fs.realpathSync; fs.realpathSync = Object.assign((p, ...a) => { if (isData(p)) real.push(p); return rp(p, ...a); }, rp);
process.on("exit", () => process.stdout.write(JSON.stringify({ real, link: link.length })));`,
      );
      const url = pathToFileURL(copy).href;
      const out = execFileSync(process.execPath, ["--require", spy, `--import=${url}`, "-e", "0"], {
        encoding: "utf8",
        windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, DIARIA_TEST_SUITE: "1", DIARIA_TEST_SUITE_PRELOAD: url },
      });
      assert.deepEqual(JSON.parse(out), { real: [], link: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
