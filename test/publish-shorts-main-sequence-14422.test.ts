/**
 * #14422: a ordem em que o `main` do publish-shorts RODA as fases, medida com
 * fakes, e não pela posição do texto (os guards de #14327 leem a fonte; depois
 * de as fases saírem para `run-args.ts`, `run-drive.ts`, `run-plan.ts` e
 * `run-corte.ts`, posição entre arquivos mede a ordem dos arquivos).
 *
 * Toda fase com efeito fora da pasta temporária é fake (argumentos, lock da
 * troca, download do Drive, plano, consumo da autorização, KV do /video,
 * autorização e lock do corte, envio de cada destino, agenda do corte). O resto
 * do `mainUnlocked` roda de verdade sobre um diretório temporário: releitura do
 * registro, marcador de envio, gravação do resultado. Nenhuma publicação real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, defaultShortsRunPhases, type ShortsRunPhases } from "../scripts/publish-shorts/run.ts";
import type { ShortsRunTarget } from "../scripts/publish-shorts/run-args.ts";
import { shortsResult } from "../scripts/publish-shorts/send-context.ts";
import type { ShortsPlan, ShortsPlanItem } from "../scripts/publish-shorts/_shared.ts";
import { CORTE_SPEC_FILE, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { loadShortsConfig, shortVideoFileName } from "../scripts/lib/diaria/short-video.ts";
import { shortsSendingPath } from "../scripts/lib/diaria/shorts-sending-marker.ts";
import { publishShortsUnorderedModules } from "./_helpers/publish-shorts-source.ts";

const ROOT = join(import.meta.dirname, "..");
const AAMMDD = "261128";
const DEST = "facebook:diaria";
const SHORTS_CFG = loadShortsConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
const CORTE: CorteSpec = { slug: "corte-14422", date: AAMMDD, hhmm: "08:00", title: "Título do corte", hook: "Gancho do corte.", video: "corte-14422.mp4" };

type Planned = Exclude<Awaited<ReturnType<ShortsRunPhases["buildShortsRunPlan"]>>, number>;

interface Scenario {
  corte?: boolean;
  publish?: boolean;
  /** Sobrescreve fases do fake padrão (recebe o registro de chamadas). */
  override?: (calls: string[]) => Partial<ShortsRunPhases>;
}

async function run(s: Scenario): Promise<{ code: number; calls: string[]; dir: string; markerAtSend: boolean[]; out: string[] }> {
  const root = mkdtempSync(join(tmpdir(), "shorts-main-14422-"));
  const dir = s.corte ? join(root, CORTE.slug) : root;
  mkdirSync(join(dir, "_internal"), { recursive: true });
  if (s.corte) writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(CORTE));
  else writeFileSync(join(dir, "02-reviewed.md"), "DESTAQUE 1\n");
  const calls: string[] = [];
  const markerAtSend: boolean[] = [];
  const item: ShortsPlanItem = { destination: DEST, mode: "api", action: "publish", caption: "legenda", scheduledAt: null };
  const target: ShortsRunTarget = {
    flags: new Set(s.publish === false ? [] : ["publish"]),
    values: { "from-drive": "id-do-drive-fake" },
    aammdd: AAMMDD,
    corte: s.corte ? CORTE : null,
    corteOutside: undefined,
    corteRevocations: [],
    requireCorteAuth: false,
    replaceRun: false,
    dir,
    editionDirOverride: undefined,
    unwatchedEditionWarning: undefined,
    linkedinTimer: false,
    instagramTimer: false,
    threadsTimer: false,
    writer: "main",
  };
  const fakes: ShortsRunPhases = {
    resolveShortsRunTarget: async () => {
      calls.push("args");
      return target;
    },
    takeShortsReplaceLock: () => {
      calls.push("replace-lock");
      return { release: () => calls.push("replace-lock-release") };
    },
    fetchShortsVideoFromDrive: async (input) => {
      calls.push("from-drive");
      // O "download": o vídeo só existe depois desta fase.
      assert.ok(!existsSync(input.videoPath), "o vídeo não existia antes do --from-drive");
      writeFileSync(input.videoPath, "mp4-fake");
      // A fase pode devolver o corte reconferido; o resto da rodada usa o devolvido.
      return { corte: input.corte ? { ...input.corte, hook: "reconferido" } : null };
    },
    buildShortsRunPlan: async (input) => {
      calls.push("plan");
      assert.equal(input.videoExists, true, "o plano vê o vídeo baixado pelo --from-drive");
      if (s.corte) assert.equal(input.corte?.hook, "reconferido", "o plano recebe o corte devolvido pelo Drive");
      const plan = { aammdd: AAMMDD, items: [item], owners: [], premises: [], warnings: [], cover: { path: null, destinations: {} } } as unknown as ShortsPlan;
      return {
        plan, config: {}, pages: [], apiVersion: "v1", igApiVersion: "v1", shortsCfg: SHORTS_CFG, igAuthor: null,
        workerUrl: "", workerToken: "", r2: { ready: false, missing: ["R2_*"] }, liCreds: { ok: false, reason: "fake" },
        liApiVersion: "", threadsCreds: null, ytMissing: [], shortCover: { bytes: null, path: null, unreadable: undefined }, bufferOffsetMs: 0,
      } as unknown as Planned;
    },
    consumeShortsPlanAuthorization: async () => {
      calls.push("plan-authorization");
      return { acting: [DEST] };
    },
    updateShortVideoRedirects: async () => {
      calls.push("redirects");
    },
    authorizeCortePublish: (input) => {
      calls.push("corte-authorization");
      assert.equal(input.corte.hook, "reconferido", "a autorização confere o corte devolvido pelo Drive");
      return null;
    },
    ensureCorteTimerVideosInR2: async () => {
      calls.push("corte-r2-timer");
      return null;
    },
    takeCorteManualLock: (_items, _dir, corte) => {
      calls.push("corte-lock");
      return { dests: corte ? [DEST] : [], busy: null, release: () => calls.push("corte-lock-release") };
    },
    sendDestinationItem: async (_ctx, it) => {
      calls.push(`send:${it.destination}`);
      markerAtSend.push(existsSync(shortsSendingPath(dir, "main")));
      return { kind: "settled", marker: "clear", result: shortsResult.sent(it.destination, { destination: it.destination, status: "published", id: "P1", scheduled_at: null, at: new Date().toISOString() }) };
    },
    syncCorteAgendamento: () => {
      calls.push("corte-agendamento");
      return undefined as unknown as ReturnType<ShortsRunPhases["syncCorteAgendamento"]>;
    },
  };
  const phases = { ...fakes, ...(s.override?.(calls) ?? {}) };
  const out: string[] = [];
  const [err, log] = [console.error, console.log];
  console.error = (...a: unknown[]) => out.push(a.join(" "));
  console.log = (...a: unknown[]) => out.push(a.join(" "));
  try {
    const code = await main(["ignorado-pelo-fake"], phases);
    return { code, calls, dir, markerAtSend, out };
  } finally {
    console.error = err;
    console.log = log;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#14422 main roda as fases na ordem (fakes, sem publicação)", () => {
  it("edição --publish --from-drive: argumentos → lock da troca → Drive → plano → autorização do plano → KV → lock do corte → envio → solta os locks", async () => {
    const r = await run({});
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.deepEqual(r.calls, [
      "args",
      "replace-lock",
      "from-drive",
      "plan",
      "plan-authorization",
      "redirects",
      "corte-lock",
      `send:${DEST}`,
      "corte-lock-release",
      "replace-lock-release",
    ]);
    assert.deepEqual(r.markerAtSend, [true], "o marcador de envio está gravado quando a etapa do destino roda");
  });

  it("corte --publish --from-drive: argumentos → Drive → plano → vídeos do timer no R2 → autorização do corte → lock do timer → envio → solta o lock → agenda do corte", async () => {
    const r = await run({ corte: true });
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.deepEqual(r.calls, [
      "args",
      "from-drive",
      "plan",
      "corte-r2-timer",
      "corte-authorization",
      "corte-lock",
      `send:${DEST}`,
      "corte-lock-release",
      "corte-agendamento",
    ]);
    assert.deepEqual(r.markerAtSend, [true]);
  });

  it("dry-run do corte: para depois do plano, sem autorização, lock nem envio", async () => {
    // No corte o dry-run não monta manifesto (fora do plano com autorização, #12654): o plano fake basta.
    const r = await run({ corte: true, publish: false });
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.deepEqual(r.calls, ["args", "from-drive", "plan"]);
  });

  it("autorização do corte recusada: o exit code é o dela e nada é enviado nem trancado", async () => {
    const r = await run({
      corte: true,
      override: (calls) => ({
        authorizeCortePublish: () => {
          calls.push("corte-authorization");
          return 2;
        },
      }),
    });
    assert.equal(r.code, 2);
    assert.deepEqual(r.calls, ["args", "from-drive", "plan", "corte-r2-timer", "corte-authorization"]);
  });

  it("autorização do plano recusada: sem KV, sem envio, e o lock da troca é solto", async () => {
    const r = await run({
      override: (calls) => ({
        consumeShortsPlanAuthorization: async () => {
          calls.push("plan-authorization");
          return 2;
        },
      }),
    });
    assert.equal(r.code, 2);
    assert.deepEqual(r.calls, ["args", "replace-lock", "from-drive", "plan", "plan-authorization", "replace-lock-release"]);
  });

  it("lock do timer do corte ocupado: o destino dele não é enviado e a rodada sai 1", async () => {
    const r = await run({
      corte: true,
      override: (calls) => ({
        takeCorteManualLock: () => {
          calls.push("corte-lock");
          return { dests: [DEST], busy: "o timer está com o lock", release: () => calls.push("corte-lock-release") };
        },
      }),
    });
    assert.equal(r.code, 1);
    assert.ok(!r.calls.includes(`send:${DEST}`), r.calls.join(","));
    assert.deepEqual(r.calls, ["args", "from-drive", "plan", "corte-r2-timer", "corte-authorization", "corte-lock", "corte-lock-release", "corte-agendamento"]);
  });

  it("Drive recusado: o exit code é o dele e o plano não roda", async () => {
    const r = await run({
      override: (calls) => ({
        fetchShortsVideoFromDrive: async () => {
          calls.push("from-drive");
          return 75;
        },
      }),
    });
    assert.equal(r.code, 75);
    assert.deepEqual(r.calls, ["args", "replace-lock", "from-drive", "replace-lock-release"]);
  });

  it("a rodada real usa os módulos de cada fase", () => {
    assert.deepEqual(Object.keys(defaultShortsRunPhases).sort(), [
      "authorizeCortePublish",
      "buildShortsRunPlan",
      "consumeShortsPlanAuthorization",
      "ensureCorteTimerVideosInR2",
      "fetchShortsVideoFromDrive",
      "resolveShortsRunTarget",
      "sendDestinationItem",
      "syncCorteAgendamento",
      "takeCorteManualLock",
      "takeShortsReplaceLock",
      "updateShortVideoRedirects",
    ]);
    for (const [name, fn] of Object.entries(defaultShortsRunPhases)) assert.equal(typeof fn, "function", name);
  });
});

describe("#14422 helper da fonte do publisher", () => {
  it("todo módulo de scripts/publish-shorts/ tem lugar fixo na ordem da concatenação", () => {
    assert.deepEqual(publishShortsUnorderedModules(), [], "módulo novo: inclua em PUBLISH_SHORTS_MODULE_ORDER (test/_helpers/publish-shorts-source.ts)");
  });
});
