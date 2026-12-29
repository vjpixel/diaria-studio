/**
 * #17681: a barreira da suíte roda em todo `node` filho de teste. O `realpath`
 * de `data/` abria a raiz do Google Drive, e o driver às vezes não devolve.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
});
