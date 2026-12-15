/**
 * test/public-images-cascade-opt-in-15591.test.ts (#15591)
 *
 * O #15583 (#15570) fez `uploadPublicImages` adiar as chaves de peça `pending`
 * da cascata do gate da Etapa 4 em QUALQUER chamada. `_internal/stage4-cascade-status.json`
 * só sai com o `--clear` do §4d.1a: uma cascata que morreu sem `--mark`
 * (sessão caiu, job em background morto) congelava o card 4:5, a capa do
 * carrossel e o hero do D1 no cache com a arte ANTIGA, inclusive no upload da
 * Etapa 5, que publicava essa arte nas redes e no e-mail com só um warning.
 *
 * Conserto travado aqui:
 *  1. o adiamento é opt-in (`respectCascade`, `--respect-cascade` no CLI), só
 *     na receita M e no passo 6.9; sem ele o estado é ignorado;
 *  2. mesmo com ele, entrada pending sem atualização há mais que o TTL é
 *     ignorada, com aviso;
 *  3. (P3) com o hero do D1 em geração, a cópia com o convite (`d1_play`) não
 *     é gerada nem sobe. #15594: é PREPARAÇÃO — `cover`/`d1_play` só existem
 *     no modo newsletter/all, e nenhum caller documentado passa a flag nesse
 *     modo (a receita M e o 6.9 usam `--mode social`). O teste exercita o
 *     ramo com `mode: "all"` forçado; a trava do fim do arquivo impede que a
 *     cobertura pareça maior do que é.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
  CASCADE_PENDING_TTL_MS,
  cascadeHeldImageKeys,
  isStaleCascadeEntry,
  uploadPublicImages,
} from "../scripts/lib/public-images-upload.ts";
import { startCascade } from "../scripts/lib/stage4-cascade-status.ts";

const OLD = (key: string, filename: string) => ({
  file_id: `old-${key}`,
  url: `https://x/old-${key}`,
  mime_type: "image/jpeg",
  filename,
});

function editionDir(): { root: string; dir: string; statusPath: string } {
  const root = mkdtempSync(join(tmpdir(), "cascade-15591-"));
  const dir = join(root, "2612", "261214");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ highlights: [{}, {}, {}] }));
  for (const f of [
    "04-d1-4x5.jpg",
    "04-d2-4x5.jpg",
    "04-d3-4x5.jpg",
    "04-d1-2x1.jpg",
    "04-d2-2x1.jpg",
    "04-d3-2x1.jpg",
    "01-eia-A.jpg",
    "01-eia-B.jpg",
  ]) {
    writeFileSync(join(dir, f), `bytes-novos-${f}`);
  }
  writeFileSync(
    join(dir, "06-public-images.json"),
    JSON.stringify({ images: { d1_4x5: OLD("d1_4x5", "04-d1-4x5.jpg"), cover: OLD("cover", "04-d1-2x1.jpg") } }),
  );
  return { root, dir, statusPath: join(dir, "_internal", "stage4-cascade-status.json") };
}

/** Estado pending do D1 com `updated_at` 2h atrás — a cascata que morreu sem `--mark`. */
function writeStalePending(statusPath: string): void {
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  writeFileSync(
    statusPath,
    JSON.stringify({
      d1: { reason: "título alterado", requested_at: old, updated_at: old, pieces: { image: "pending", social: "pending" } },
    }),
  );
}

function recorder(uploaded: string[]) {
  return { uploadToCloudflare: async (_p: string, key: string) => (uploaded.push(key), `https://x/${key}`) };
}

const noopPlay = async () => ({ status: "fresh" as const, path: "x" });

describe("#15591: isStaleCascadeEntry / cascadeHeldImageKeys com TTL", () => {
  const now = Date.parse("2026-12-14T04:00:00.000Z");

  it("entrada recente retém; mais velha que o TTL ou ilegível não retém", () => {
    const fresh = new Date(now - 60_000).toISOString();
    const stale = new Date(now - CASCADE_PENDING_TTL_MS - 1).toISOString();
    assert.equal(isStaleCascadeEntry({ updated_at: fresh }, now), false);
    assert.equal(isStaleCascadeEntry({ updated_at: stale }, now), true);
    assert.equal(isStaleCascadeEntry({ updated_at: "não é data" }, now), true);

    const held = cascadeHeldImageKeys(
      {
        d1: { reason: "r", requested_at: stale, updated_at: stale, pieces: { image: "pending" } },
        d2: { reason: "r", requested_at: fresh, updated_at: fresh, pieces: { image: "pending" } },
      },
      { nowMs: now },
    );
    assert.deepEqual([...held.keys()].sort(), ["d2_2x1", "d2_4x5", "d2_carousel_cover"]);
  });
});

describe("#15591: estado pending que sobrou não congela as imagens", () => {
  it("regressão: pending velho + mode all SEM respectCascade (Etapa 5) → card, capa e hero do D1 sobem", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      writeStalePending(statusPath);
      const uploaded: string[] = [];
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "all",
        swipeIndicator: false,
        uploaders: recorder(uploaded),
        ensureD1PlayImage: noopPlay,
        refreshUseMelhorCarousel: async () => ({ status: "fresh" }) as never,
      });
      assert.ok(uploaded.some((k) => k.includes("04-d1-4x5")), `d1 4x5 devia subir: ${uploaded.join(",")}`);
      assert.ok(uploaded.some((k) => k.includes("04-d1-2x1")), `hero do D1 devia subir: ${uploaded.join(",")}`);
      assert.notEqual(out.images.d1_4x5.url, "https://x/old-d1_4x5");
      assert.notEqual(out.images.cover.url, "https://x/old-cover");
      assert.ok(!out.warnings.some((w) => w.includes("#15570")), out.warnings.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pending recente + mode all SEM respectCascade também sobe (o estado só vale para quem pede)", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      startCascade(statusPath, { highlight: "d1", reason: "título", pieces: ["image"] });
      const uploaded: string[] = [];
      await uploadPublicImages({
        editionDir: dir,
        mode: "all",
        swipeIndicator: false,
        uploaders: recorder(uploaded),
        ensureD1PlayImage: noopPlay,
        refreshUseMelhorCarousel: async () => ({ status: "fresh" }) as never,
      });
      assert.ok(uploaded.some((k) => k.includes("04-d1-4x5")), uploaded.join(","));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pending velho COM respectCascade → ignorado pelo TTL, sobe e avisa", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      writeStalePending(statusPath);
      const uploaded: string[] = [];
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        swipeIndicator: false,
        respectCascade: true,
        uploaders: recorder(uploaded),
        refreshUseMelhorCarousel: async () => ({ status: "fresh" }) as never,
      });
      assert.ok(uploaded.some((k) => k.includes("04-d1-4x5")), uploaded.join(","));
      assert.ok(out.warnings.some((w) => w.includes("#15591") && w.includes("d1")), out.warnings.join("\n"));
      assert.ok(!out.warnings.some((w) => w.includes("#15570")), out.warnings.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("P3 (preparação, #15594: só mode newsletter/all, sem caller real hoje): hero do D1 em geração COM respectCascade → d1_play não é gerado nem sobe", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      startCascade(statusPath, { highlight: "d1", reason: "título", pieces: ["image"] });
      writeFileSync(join(dir, "04-d1-2x1-play.jpg"), "copia-velha");
      const uploaded: string[] = [];
      let playCalls = 0;
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "all",
        swipeIndicator: false,
        respectCascade: true,
        uploaders: recorder(uploaded),
        ensureD1PlayImage: async () => (playCalls++, { status: "generated" as const, path: "x" }),
        refreshUseMelhorCarousel: async () => ({ status: "fresh" }) as never,
      });
      assert.equal(playCalls, 0, "ensureD1PlayImage não pode rodar com o hero em geração");
      assert.ok(!uploaded.some((k) => k.includes("2x1-play")), uploaded.join(","));
      assert.ok(!uploaded.some((k) => k.includes("04-d1-2x1")), uploaded.join(","));
      assert.equal(out.images.cover.url, "https://x/old-cover");
      assert.ok(uploaded.some((k) => k.includes("04-d2-4x5")), "d2 fora da cascata sobe");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#15591: só a receita M e o passo 6.9 pedem o adiamento", () => {
  const read = (p: string) => readFileSync(resolve(import.meta.dirname, "..", p), "utf8");

  it("receita M passa --respect-cascade no upload social", () => {
    const recipes = read("context/stage-4-gate-receitas.md");
    const start = recipes.indexOf("\n## M. ");
    const m = recipes.slice(start, recipes.indexOf("\n## ", start + 1));
    assert.match(m, /upload-images-public\.ts --edition-dir \{EDITION_DIR\}\/ --mode social --respect-cascade\n/);
  });

  it("passo 6.9 do fallback passa --respect-cascade", () => {
    const fb = read("context/orchestrator-stage-4-fallback.md");
    const start = fb.indexOf("**6.9**");
    const step = fb.slice(start, fb.indexOf("\n", start));
    assert.match(step, /upload-images-public\.ts --mode social --respect-cascade/);
  });

  it("a Etapa 5 não passa --respect-cascade", () => {
    const s5 = read(".claude/agents/orchestrator-stage-5.md");
    assert.ok(s5.includes("upload-images-public.ts"), "Etapa 5 chama o upload");
    assert.ok(!s5.includes("--respect-cascade"));
  });

  // #15594: a premissa do docblock de `respectCascade` — `cover`/`d1_play` só
  // são adiados em modo newsletter/all, e nenhum caller passa a flag nesses
  // modos. Se um caller newsletter passar a usar a flag, este teste quebra e
  // o docblock (e o nome do teste "P3" acima) precisa ser revisto.
  it("#15594: toda chamada documentada com --respect-cascade é --mode social", () => {
    const callers = [
      "context/stage-4-gate-receitas.md",
      "context/orchestrator-stage-4-fallback.md",
      "context/publishers/newsletter-prerender.md",
      ".claude/agents/orchestrator-stage-4.md",
      ".claude/agents/orchestrator-stage-4-gate.md",
      ".claude/agents/orchestrator-stage-5.md",
      "scripts/apply-box-slot.ts",
    ];
    let withFlag = 0;
    for (const p of callers) {
      for (const line of read(p).split("\n")) {
        if (!line.includes("--respect-cascade")) continue;
        withFlag++;
        assert.match(line, /upload-images-public\.ts[^\n]*--mode social[^\n]*--respect-cascade/, `${p}: ${line}`);
      }
    }
    assert.ok(withFlag >= 2, "receita M e passo 6.9 passam a flag");
  });

  it("#15594: modo social COM respectCascade e hero do D1 pending → cover nem entra no upload", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      startCascade(statusPath, { highlight: "d1", reason: "título", pieces: ["image"] });
      const uploaded: string[] = [];
      let playCalls = 0;
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        swipeIndicator: false,
        respectCascade: true,
        uploaders: recorder(uploaded),
        ensureD1PlayImage: async () => (playCalls++, { status: "generated" as const, path: "x" }),
        refreshUseMelhorCarousel: async () => ({ status: "fresh" }) as never,
      });
      assert.equal(playCalls, 0, "modo social não gera d1_play");
      assert.ok(!uploaded.some((k) => k.includes("04-d1-2x1")), uploaded.join(","));
      assert.ok(!uploaded.some((k) => k.includes("04-d1-4x5")), "card do D1 adiado: " + uploaded.join(","));
      assert.ok(!out.warnings.some((w) => w.startsWith("cover ")), "cover não é chave do modo social: " + out.warnings.join("\n"));
      assert.equal(out.images.cover.url, "https://x/old-cover", "cover do cache intocado");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
