/**
 * Lote e-mail da Stack (13/12/2026):
 *   - #15505: DELETE 404 de um broadcast já cancelado no painel virava
 *     incidente — a reaprovação e o `--revoke` entravam em loop. Agora 404 no
 *     DELETE é exclusão confirmada (idempotente).
 *   - #15492: `--approve` na madrugada da segunda agendava o e-mail no Neo
 *     enquanto a task das 06:00 roda no `300` e só vê o registro pelo Drive:
 *     e-mail duplicado aos apoiadores. Agora, na própria segunda, o `--approve`
 *     deixa o e-mail para a task.
 *
 * Tudo com fakes: nenhum teste chama o Kit, o Circle nem o e-mail ao editor.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../scripts/lib/circle-stack-schedule.ts";
import { resolveWeeklyLinkedinCycle } from "../scripts/lib/weekly-linkedin-cycle.ts";
import { buildTagFilter, type CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import type { CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import {
  cancelScheduledCircleStackEmail,
  deleteBroadcastConfirmed,
  resolveStackEmailPaths,
  runCircleStackEmail,
  stackEmailApprovalSendAt,
  type StackEmailDeps,
} from "../scripts/publish-circle-stack-email-kit.ts";
import {
  resolveCyclePaths,
  runScheduledCircleStack,
  stackEmailApprovalDefersToTask,
} from "../scripts/publish-circle-stack-scheduled.ts";

const MONDAY = "261214"; // segunda 14/12/2026; o sábado do ciclo é 12/12
const CYCLE = resolveWeeklyLinkedinCycle(MONDAY)!.cycle;
const SATURDAY_NOON_UTC = "2026-12-12T15:00:00.000Z";
const SCHEDULED_REREAD = { subscriber_filter: buildTagFilter(42), status: "scheduled", send_at: SATURDAY_NOON_UTC };
const notFound = (id: number) => new KitApiError(`/broadcasts/${id}`, 404, "not found");

function selection(extra: Partial<CircleStackSelection> = {}): CircleStackSelection {
  return {
    cycle: CYCLE,
    contentWindow: ["261207", "261208", "261209", "261210", "261211"],
    destaques: [
      {
        editionDate: "261207",
        url: "https://openai.com/index/anuncio",
        title: "Modelo novo chega com preço menor",
        body: "A OpenAI lançou um modelo. Ele custa menos.",
        why: "Muda a conta de quem constrói.",
        destaqueN: 1,
      },
    ],
    lancamentos: [],
    useMelhor: [],
    radar: [
      {
        editionDate: "261208",
        url: "https://exemplo.com.br/noticia",
        title: "Cursor ganha agentes em segundo plano",
        body: "texto da newsletter",
        why: "",
        stackNote: "Agora o agente roda em segundo plano.",
      },
    ],
    weeklyEditions: [],
    ...extra,
  };
}

function setupEmailRoot() {
  const root = mkdtempSync(join(tmpdir(), "stack-15505-"));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ kit_stack: { audience_tag: "apoio-stack" } }));
  const paths = resolveStackEmailPaths(root, MONDAY);
  mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
  const raw = JSON.stringify(selection(), null, 2);
  writeFileSync(paths.selectionPath, raw);
  return { root, paths, sha: sha256Hex(raw) };
}

/** Kit fake cujo DELETE responde 404 (o broadcast já foi cancelado no painel). */
function kit(opts: { deleteError?: Error } = {}) {
  const created: CreateBroadcastInput[] = [];
  const deleteCalls: number[] = [];
  const deps: Partial<StackEmailDeps> = {
    writeFile: (p, c) => writeFileSync(p, c),
    findTagId: async () => 42,
    countTagMembers: async () => 3,
    createBroadcast: async (input) => {
      created.push(input);
      return { id: 900 + created.length };
    },
    getBroadcast: async () => SCHEDULED_REREAD,
    deleteBroadcast: async (id) => {
      deleteCalls.push(id);
      if (opts.deleteError) throw opts.deleteError;
    },
    resolveKitConfig: () => ({ ok: true, config: { apiKey: "k" } }) as ReturnType<StackEmailDeps["resolveKitConfig"]>,
    sleep: async () => {},
  };
  return { deps, created, deleteCalls };
}

const friday = new Date("2026-12-11T20:00:00.000Z");
const approveMode = (now: Date, sha: string) =>
  ({ kind: "send", force: false, sendAt: stackEmailApprovalSendAt(MONDAY, now), replaceScheduled: true, expectedSelectionSha256: sha }) as const;

describe("#15505: DELETE 404 é exclusão confirmada", () => {
  it("deleteBroadcastConfirmed: 404 no DELETE devolve null sem reler; outro erro segue falha", async () => {
    let rereads = 0;
    const getBroadcast = async () => {
      rereads++;
      return SCHEDULED_REREAD;
    };
    const cfg = { apiKey: "k" } as Parameters<typeof deleteBroadcastConfirmed>[2];
    assert.equal(await deleteBroadcastConfirmed(901, { deleteBroadcast: async () => { throw notFound(901); }, getBroadcast }, cfg), null);
    assert.equal(rereads, 0);
    const other = await deleteBroadcastConfirmed(901, { deleteBroadcast: async () => { throw new KitApiError("/broadcasts/901", 422, "x"); }, getBroadcast }, cfg);
    assert.match(other ?? "", /o DELETE falhou/);
    const plain = await deleteBroadcastConfirmed(901, { deleteBroadcast: async () => { throw new Error("rede"); }, getBroadcast }, cfg);
    assert.match(plain ?? "", /o DELETE falhou \(rede\)/);
  });

  it("reaprovação depois de cancelar no painel: DELETE 404 → substituição segue e cria o broadcast novo", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const first = kit();
    await runCircleStackEmail({ rootDir: root, dataRoot: root, publishMonday: MONDAY, mode: approveMode(friday, sha), log: () => {}, now: () => friday, deps: first.deps });
    assert.equal(first.created.length, 1);

    const edited = JSON.stringify(selection({ opening: "Abertura reescrita depois da 1ª aprovação." }), null, 2);
    writeFileSync(paths.selectionPath, edited);
    const later = new Date("2026-12-12T10:00:00.000Z");
    const k = kit({ deleteError: notFound(901) });
    const res = await runCircleStackEmail({
      rootDir: root,
      dataRoot: root,
      publishMonday: MONDAY,
      mode: approveMode(later, sha256Hex(edited)),
      log: () => {},
      now: () => later,
      deps: k.deps,
    });
    assert.equal(res.kind, "enviado");
    assert.deepEqual(k.deleteCalls, [901]);
    assert.equal(k.created.length, 1);
    const rec = JSON.parse(readFileSync(paths.publishedPath, "utf8"));
    assert.equal(rec.status, "sent");
    assert.equal(rec.selectionSha256, sha256Hex(edited));
  });

  it("--revoke depois de cancelar no painel: DELETE 404 → cancelado, registro removido", async () => {
    const { root, paths, sha } = setupEmailRoot();
    await runCircleStackEmail({ rootDir: root, dataRoot: root, publishMonday: MONDAY, mode: approveMode(friday, sha), log: () => {}, now: () => friday, deps: kit().deps });
    const k = kit({ deleteError: notFound(901) });
    const res = await cancelScheduledCircleStackEmail({ rootDir: root, dataRoot: root, publishMonday: MONDAY, log: () => {}, now: () => friday, deps: k.deps });
    assert.equal(res.kind, "cancelado");
    assert.equal(existsSync(paths.publishedPath), false);
  });
});

describe("#15492: --approve na própria segunda deixa o e-mail para a task", () => {
  it("stackEmailApprovalDefersToTask: só na segunda de publicação em BRT", () => {
    // Segunda 14/12 05:30 BRT = 08:30 UTC.
    assert.equal(stackEmailApprovalDefersToTask(new Date("2026-12-14T08:30:00.000Z"), MONDAY), true);
    // Segunda 00:10 BRT = 03:10 UTC.
    assert.equal(stackEmailApprovalDefersToTask(new Date("2026-12-14T03:10:00.000Z"), MONDAY), true);
    // Domingo 13/12 23:50 BRT = segunda 02:50 UTC: ainda domingo em BRT.
    assert.equal(stackEmailApprovalDefersToTask(new Date("2026-12-14T02:50:00.000Z"), MONDAY), false);
    assert.equal(stackEmailApprovalDefersToTask(friday, MONDAY), false);
  });

  function cycleSetup() {
    const dataRoot = mkdtempSync(join(tmpdir(), "stack-15492-"));
    const paths = resolveCyclePaths(dataRoot, MONDAY);
    mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
    writeFileSync(paths.selectionPath, JSON.stringify(selection(), null, 2));
    return { dataRoot, paths };
  }

  async function approveAt(now: Date) {
    const { dataRoot, paths } = cycleSetup();
    let scheduled = 0;
    const out: string[] = [];
    const saved = [console.log, console.warn, console.error];
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.warn = console.error = () => {};
    try {
      const code = await runScheduledCircleStack(["--approve", "--publish-monday", MONDAY, "--data-root", dataRoot], {
        rootDir: dataRoot,
        platformConfig: {},
        env: {},
        now: () => now,
        scheduleStackEmail: async () => {
          scheduled++;
          return { kind: "enviado", broadcastId: 901, sendAt: new Date(now.getTime() + 5 * 60_000).toISOString() };
        },
      });
      return { code, scheduled, out: out.join("\n"), approved: existsSync(paths.approvalPath) };
    } finally {
      [console.log, console.warn, console.error] = saved;
    }
  }

  it("segunda 05:30 BRT: aprovação do Circle gravada, e-mail NÃO agendado, exit 0", async () => {
    const r = await approveAt(new Date("2026-12-14T08:30:00.000Z"));
    assert.equal(r.code, 0);
    assert.equal(r.approved, true);
    assert.equal(r.scheduled, 0);
    assert.match(r.out, /NÃO agendado agora/);
    assert.match(r.out, /#15492/);
  });

  it("domingo à noite e sexta: o --approve segue agendando o e-mail", async () => {
    for (const now of [new Date("2026-12-14T02:50:00.000Z"), friday]) {
      const r = await approveAt(now);
      assert.equal(r.code, 0);
      assert.equal(r.scheduled, 1, now.toISOString());
    }
  });
});
