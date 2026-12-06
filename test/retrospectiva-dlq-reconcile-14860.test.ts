/**
 * #14860 item 3 — post do Worker da Retrospectiva que caiu na DLQ.
 *
 * Caso real (ciclo 2611-12): `instagram:d1` com a entry
 * `queue:2026-12-05T12:00:00.000Z:60d2a8e7-969a-c0f1-264a-f54306fc00ef` na DLQ
 * (`media_publish HTTP 400: Media ID is not available`), mas `done` no state e
 * `scheduled` no store. Antes do fix: o `--dry-run` dava `skipped` (o editor
 * nunca sabia), e o `--force` tentava cancelar a entry, recebia "já saiu da
 * fila" e recusava o reenvio. Agora a reconciliação pré-dispatch contra o
 * `GET /dlq` marca `failed` e o post sai de novo sem `--force` e sem DELETE.
 * Worker indisponível: aviso, e o comportamento de antes.
 *
 * Fetch do Worker sempre mockado (`fetchWorkerDlq`): nada toca a rede.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readRetrospectivaDivulgacaoState,
  retrospectivaDivulgacaoStatePath,
  writeRetrospectivaDivulgacaoState,
  type RetrospectivaHistoria,
  type RetrospectivaPostKey,
} from "../scripts/lib/mensal/retrospectiva-divulgacao.ts";
import { retrospectivaPublicCtaCurto } from "../scripts/lib/mensal/retrospectiva-social.ts";
import { resolveRetrospectivaPostScheduledAts } from "../scripts/lib/mensal/retrospectiva-schedule.ts";
import { buildDoneChannelState, withChannelState } from "../scripts/lib/artigo-especial-state.ts";
import {
  RETROSPECTIVA_SOCIAL_DESTAQUE,
  retrospectivaSocialPublishedPath,
  runRetrospectivaSocialDispatch,
  type HistoriaImages,
  type RunRetrospectivaSocialOptions,
  type SocialDispatchInput,
} from "../scripts/publish-retrospectiva-social.ts";
import { readSocialPublished } from "../scripts/lib/social-published-store.ts";
import { verifyWorkerDispatch, type FetchJsonFn } from "../scripts/verify-social-worker-dispatch.ts";

process.env.DIARIA_QUIET_SCHEDULE_LOG = "1";

const CONFIG = {
  publishing: {
    social: {
      timezone: "America/Sao_Paulo",
      fallback_schedule: { d1_time: "10:00", d2_time: "12:30", d3_time: "17:30", day_offset: 0 },
    },
  },
};
const NOW = Date.parse("2026-10-02T12:00:00Z");
const CICLO = "2609-10";
const H: RetrospectivaHistoria[] = ["d1", "d2", "d3"];
const P1 = "Em setembro, pesquisadores acharam mais de 15 mil edições feitas por agentes num site alemão.";
const P2 = "Em parte das mensagens, os próprios bots combinavam como contornar as regras da empresa que os criou.";
const P3 = "A Retrospectiva de Setembro conta o que veio depois e o que esses casos têm em comum.";
const CORPO = `${P1}\n\n${P2}\n\n${P3}\n`;
const CURTO = `Agentes fizeram 15 mil edições num site alemão e combinavam como burlar as regras. A retrospectiva conta o resto.\n\n${retrospectivaPublicCtaCurto(CICLO)}\n`;
const TEXTS = Object.fromEntries(H.map((h) => [h, { corpo: CORPO, curto: CURTO }])) as Record<RetrospectivaHistoria, { corpo: string; curto: string }>;
const TITLES = { d1: "Agentes saem do teste e invadem governos", d2: "Modelos mais capazes, com risco e preço menor", d3: "Empresas brasileiras põem agentes para trabalhar" };
const ALL: RetrospectivaPostKey[] = (["linkedin_pagina", "facebook", "instagram", "threads", "x"] as const).flatMap((ch) =>
  H.map((h) => `${ch}:${h}` as RetrospectivaPostKey),
);
const cardsFor = (h: string) => ({
  cover: `https://img/${h}-cover.jpg`,
  p1: `https://img/${h}-p1.jpg`,
  p2: `https://img/${h}-p2.jpg`,
  p3: `https://img/${h}-p3.jpg`,
  cta: `https://img/${h}-cta.jpg`,
});

// Caso real do #14860 (ciclo 2611-12, instagram:d1).
const QUEUE_KEY = "queue:2026-12-05T12:00:00.000Z:60d2a8e7-969a-c0f1-264a-f54306fc00ef";
const DLQ_KEY = "dlq:2026-12-05T12:00:00.000Z:60d2a8e7-969a-c0f1-264a-f54306fc00ef";
const LAST_ERROR = "Instagram carrossel: media_publish HTTP 400: Media ID is not available (parent_id=18142870876757373)";
const UUID = "60d2a8e7-969a-c0f1-264a-f54306fc00ef";
/**
 * Key do reenvio como o Worker a monta: o uuid vem da `idempotency_key`
 * (rede + ciclo + história), então é o MESMO da entry que caiu na DLQ; só o
 * horário muda.
 */
const reenvioKey = (scheduledAt: string) => `queue:${new Date(scheduledAt).toISOString()}:${UUID}`;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "retro-14860-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const SCHEDULE = resolveRetrospectivaPostScheduledAts(CONFIG, { baseDate: "2026-10-10", now: NOW });

/** State com os 15 posts `done` e o store da d1 com o Instagram `scheduled` (o estado real do ciclo 2611-12). */
function seedDoneWithScheduledIg(): void {
  let s = readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), CICLO);
  for (const k of ALL) s = withChannelState(s, k, buildDoneChannelState("2026-12-04T22:00:00Z", null));
  writeRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), s);
  mkdirSync(join(tmp, "_internal"), { recursive: true });
  writeFileSync(
    retrospectivaSocialPublishedPath(tmp, "d1"),
    JSON.stringify({
      posts: [
        {
          platform: "instagram",
          destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
          url: null,
          status: "scheduled",
          scheduled_at: "2026-12-05T09:00:00-03:00",
          worker_queue_key: QUEUE_KEY,
          historia: "d1",
        },
      ],
    }),
  );
}

function opts(over: Partial<RunRetrospectivaSocialOptions> = {}) {
  const calls: Array<{ ch: string; input: SocialDispatchInput }> = [];
  const cancels: string[] = [];
  let dlqFetches = 0;
  const o: RunRetrospectivaSocialOptions = {
    cycle: CICLO,
    cycleDir: tmp,
    posts: ["instagram:d1"],
    texts: TEXTS,
    titles: TITLES,
    resolveScheduledAts: () => SCHEDULE,
    prepareImages: async (hs) => Object.fromEntries(hs.map((h) => [h, { cards: cardsFor(h), pendingUpload: false } satisfies HistoriaImages])),
    force: new Set(),
    dryRun: false,
    disabled: {},
    xChannelId: "buffer-x",
    missingCredentials: {},
    dispatchers: {
      linkedin: async () => {
        throw new Error("não esperado");
      },
      facebook: async () => {
        throw new Error("não esperado");
      },
      worker: async (ch, input) => {
        calls.push({ ch, input });
        return { platform: ch, destaque: RETROSPECTIVA_SOCIAL_DESTAQUE, url: null, status: "scheduled", scheduled_at: input.scheduledAt, worker_queue_key: reenvioKey(input.scheduledAt) };
      },
      cancelWorker: async (key) => {
        cancels.push(key);
        return { alreadyGone: true }; // a entry da DLQ já saiu da fila
      },
    },
    verifyWorker: async (p) => ({ updated: p, changes: 0, inQueue: 1 }),
    fetchWorkerDlq: async () => {
      dlqFetches++;
      return [{ key: DLQ_KEY, last_error: LAST_ERROR }];
    },
    now: NOW,
    ...over,
  };
  return { o, calls, cancels, dlqFetches: () => dlqFetches };
}

describe("#14860 — reconciliação pré-dispatch contra a DLQ do Worker", () => {
  it("--dry-run: o post que caiu na DLQ deixa de ser `skipped` e vira `dry-run` com o horário; nada gravado", async () => {
    seedDoneWithScheduledIg();
    const stateBefore = readFileSync(retrospectivaDivulgacaoStatePath(tmp), "utf8");
    const storeBefore = readFileSync(retrospectivaSocialPublishedPath(tmp, "d1"), "utf8");
    const { o, calls, cancels } = opts({ dryRun: true });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(r.results.length, 1);
    const ig = r.results[0];
    assert.equal(ig.action, "dry-run");
    assert.ok(ig.action === "dry-run");
    assert.equal(ig.scheduledAt, SCHEDULE.d1.instagram);
    assert.deepEqual(r.dlqReconciled, [
      { key: "instagram:d1", workerQueueKey: QUEUE_KEY, status: "failed", reason: `worker_dlq: ${LAST_ERROR}`, persisted: false },
    ]);
    assert.match(r.warnings.join("\n"), /instagram:d1: o post agendado .* caiu na DLQ.*Media ID is not available.*nada gravado/);
    assert.equal(calls.length + cancels.length, 0);
    assert.equal(readFileSync(retrospectivaDivulgacaoStatePath(tmp), "utf8"), stateBefore);
    assert.equal(readFileSync(retrospectivaSocialPublishedPath(tmp, "d1"), "utf8"), storeBefore);
  });

  it("sem a reconciliação (comportamento antigo, para contraste): o mesmo cenário dá `skipped`", async () => {
    seedDoneWithScheduledIg();
    const { o } = opts({ dryRun: true, fetchWorkerDlq: undefined });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(r.results[0].action, "skipped");
  });

  it("envio real sem --force: grava failed (store e state) com o last_error e reenvia sem DELETE da entry antiga", async () => {
    seedDoneWithScheduledIg();
    const { o, calls, cancels } = opts();
    // O store e o state gravados ANTES do dispatch (o upsert do reenvio substitui a entry depois).
    let atDispatch: { store: unknown; state: unknown } | null = null;
    const worker = o.dispatchers.worker;
    o.dispatchers.worker = async (ch, input) => {
      const old = readSocialPublished(retrospectivaSocialPublishedPath(tmp, "d1")).posts.find((p) => p.worker_queue_key === QUEUE_KEY);
      const st = readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), CICLO).channels["instagram:d1"];
      atDispatch = { store: { status: old?.status, failure_reason: old?.failure_reason, worker_dlq_key: old?.worker_dlq_key }, state: { status: st?.status, reason: st?.reason } };
      return worker(ch, input);
    };
    const r = await runRetrospectivaSocialDispatch(o);
    assert.deepEqual(cancels, [], "a entry da DLQ não é cancelada");
    assert.deepEqual(calls.map((c) => `${c.ch}:${c.input.historia}`), ["instagram:d1"]);
    assert.equal(r.results[0].action, "dispatched");
    assert.equal(r.dlqReconciled[0].persisted, true);
    assert.deepEqual(atDispatch, {
      store: { status: "failed", failure_reason: `worker_dlq: ${LAST_ERROR}`, worker_dlq_key: DLQ_KEY },
      state: { status: "failed", reason: `reconciliação pré-dispatch (#14860): worker_dlq: ${LAST_ERROR}` },
    });
    const posts = readSocialPublished(retrospectivaSocialPublishedPath(tmp, "d1")).posts.filter((p) => p.platform === "instagram");
    assert.ok(posts.some((p) => p.worker_queue_key === reenvioKey(SCHEDULE.d1.instagram) && p.status === "scheduled"));
    // Depois do reenvio o state volta a `done`.
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), CICLO).channels["instagram:d1"]?.status, "done");
  });

  it("--force sobre entry na DLQ: não recusa ('já saiu da fila') nem tenta DELETE — reenvia", async () => {
    seedDoneWithScheduledIg();
    const { o, calls, cancels } = opts({ force: new Set(["instagram:d1"]) });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.deepEqual(cancels, []);
    assert.equal(calls.length, 1);
    assert.equal(r.results[0].action, "dispatched");
    assert.doesNotMatch(r.results.map((x) => ("reason" in x ? x.reason : "")).join(), /já saiu da fila/);
  });

  it("Worker indisponível: aviso, nada muda — dry-run segue `skipped` e --force mantém a recusa de antes", async () => {
    seedDoneWithScheduledIg();
    const down = async (): Promise<never> => {
      throw new Error("Worker HTTP 503 em https://w/dlq");
    };
    const dry = opts({ dryRun: true, fetchWorkerDlq: down });
    const r = await runRetrospectivaSocialDispatch(dry.o);
    assert.equal(r.results[0].action, "skipped");
    assert.deepEqual(r.dlqReconciled, []);
    assert.match(r.warnings.join("\n"), /reconciliação com a DLQ do Worker NÃO rodou \(Worker HTTP 503.*instagram:d1/);

    const forced = opts({ force: new Set(["instagram:d1"]), fetchWorkerDlq: down });
    const r2 = await runRetrospectivaSocialDispatch(forced.o);
    assert.deepEqual(forced.cancels, [QUEUE_KEY], "sem a DLQ, o --force tenta cancelar como antes");
    assert.equal(forced.calls.length, 0);
    assert.match(String((r2.results[0] as { reason?: string }).reason), /já saiu da fila/);
    assert.equal(readSocialPublished(retrospectivaSocialPublishedPath(tmp, "d1")).posts[0].status, "scheduled", "nunca supõe DLQ");
  });

  it("entry fora da DLQ (ainda na fila ou já disparada): nada muda, nem promove a published", async () => {
    seedDoneWithScheduledIg();
    const { o } = opts({ dryRun: true, fetchWorkerDlq: async () => [{ key: "dlq:2026-12-05T12:00:00.000Z:outro-uuid", last_error: "x" }] });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(r.results[0].action, "skipped");
    assert.deepEqual(r.dlqReconciled, []);
    assert.deepEqual(r.warnings, []);
  });

  it("send_unknown na DLQ: store vira send_unknown (post pode ter saído), state intocado, nada reenviado", async () => {
    seedDoneWithScheduledIg();
    const { o, calls, cancels } = opts({ fetchWorkerDlq: async () => [{ key: DLQ_KEY, last_error: "send_unknown: timeout no media_publish" }] });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(calls.length + cancels.length, 0);
    assert.equal(r.results[0].action, "skipped");
    assert.equal(r.dlqReconciled[0].status, "send_unknown");
    assert.equal(readSocialPublished(retrospectivaSocialPublishedPath(tmp, "d1")).posts[0].status, "send_unknown");
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), CICLO).channels["instagram:d1"]?.status, "done");
    assert.match(r.warnings.join("\n"), /PODE ter saído/);
  });

  it("gravação parcial: store gravado e state falhou — a mensagem diz por arquivo o que foi gravado e o que falhou", async () => {
    seedDoneWithScheduledIg();
    const { o } = opts({
      dlqReconcileWriters: {
        store: (p, pub) => writeFileSync(p, JSON.stringify(pub)),
        state: () => {
          throw new Error("EACCES state");
        },
      },
    });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(r.dlqReconciled[0].persisted, false);
    const msg = r.stateWriteErrors.join("\n");
    assert.match(msg, /d1: reconciliação com a DLQ gravada só em parte/);
    assert.match(msg, /store \S+divulgacao-social-d1-published\.json: gravado/);
    assert.match(msg, /state \S+divulgacao-published\.json: NÃO gravado \(EACCES state\)/);
    assert.doesNotMatch(msg, /store[^;]*segue dizendo "agendado"/, "o store foi gravado: não pode dizer que segue agendado");
  });

  it("gravação parcial inversa e falha total: cada arquivo reportado pelo que de fato aconteceu", async () => {
    seedDoneWithScheduledIg();
    const inv = opts({
      dlqReconcileWriters: {
        store: () => {
          throw new Error("EIO store");
        },
        state: () => {},
      },
    });
    const r = await runRetrospectivaSocialDispatch(inv.o);
    assert.match(r.stateWriteErrors.join(), /só em parte — store \S+: NÃO gravado \(EIO store\) — segue dizendo "agendado"; state \S+: gravado/);

    seedDoneWithScheduledIg(); // o reenvio acima trocou a entry do store
    const none = opts({
      dlqReconcileWriters: {
        store: () => {
          throw new Error("EIO store");
        },
        state: () => {
          throw new Error("EIO state");
        },
      },
    });
    const r2 = await runRetrospectivaSocialDispatch(none.o);
    assert.match(r2.stateWriteErrors.join(), /gravada em nenhum arquivo — store .*NÃO gravado \(EIO store\).*state .*NÃO gravado \(EIO state\)/);
  });

  it("reenvio com o MESMO uuid: o verify pós-dispatch não casa a entry nova com a DLQ antiga, e a execução seguinte não a marca failed", async () => {
    seedDoneWithScheduledIg();
    const newKey = reenvioKey(SCHEDULE.d1.instagram);
    // Worker real depois do reenvio: a entry nova na fila, a falha antiga ainda na DLQ (nunca é apagada).
    const fetchJson: FetchJsonFn = async (url) =>
      url.endsWith("/list") ? { count: 1, items: [{ key: newKey }] } : { count: 1, items: [{ key: DLQ_KEY, last_error: LAST_ERROR }] };
    const { o, calls } = opts({
      verifyWorker: (p) => verifyWorkerDispatch(p, "https://w", "t", fetchJson, new Date(NOW), { maxAttempts: 1 }),
    });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(calls.length, 1);
    assert.equal(r.results[0].action, "dispatched");
    assert.equal(r.verifyError, null);
    const ig = () => readSocialPublished(retrospectivaSocialPublishedPath(tmp, "d1")).posts.find((p) => p.platform === "instagram");
    assert.equal(ig()?.worker_queue_key, newKey);
    assert.equal(ig()?.status, "scheduled", "a entry nova não pode herdar a falha da DLQ antiga");
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), CICLO).channels["instagram:d1"]?.status, "done");

    // Próxima execução: a DLQ ainda tem a falha antiga, com o mesmo uuid.
    const next = opts();
    const r2 = await runRetrospectivaSocialDispatch(next.o);
    assert.deepEqual(r2.dlqReconciled, []);
    assert.deepEqual(r2.warnings, []);
    assert.equal(r2.results[0].action, "skipped");
    assert.equal(next.calls.length, 0);
    assert.equal(ig()?.status, "scheduled");
  });

  it("mesmo uuid, horário diferente da DLQ: não casa (dry-run segue skipped)", async () => {
    seedDoneWithScheduledIg();
    const { o } = opts({
      dryRun: true,
      fetchWorkerDlq: async () => [{ key: `dlq:2026-12-04T12:00:00.000Z:${UUID}`, last_error: LAST_ERROR }],
    });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(r.results[0].action, "skipped");
    assert.deepEqual(r.dlqReconciled, []);
  });

  it("sem post do Worker agendado no store: não consulta a DLQ", async () => {
    const { o, dlqFetches } = opts({ dryRun: true });
    await runRetrospectivaSocialDispatch(o);
    assert.equal(dlqFetches(), 0);
  });

  it("post pulado por --skip (fora de `posts`) não é reconciliado", async () => {
    seedDoneWithScheduledIg();
    const { o, dlqFetches } = opts({ dryRun: true, posts: ["threads:d1"] });
    const r = await runRetrospectivaSocialDispatch(o);
    assert.equal(dlqFetches(), 0);
    assert.deepEqual(r.dlqReconciled, []);
  });
});
