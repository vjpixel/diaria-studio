/**
 * Lote Stack CLI (12/12/2026):
 *   - #15395: `publish-circle-stack-scheduled.ts --help` rodava a task de verdade
 *     (e-mail ao editor; numa segunda na janela, o post no Circle). `--help`/`-h`
 *     agora imprime o uso e sai 0 sem efeito, argv inválido sai 2 sem efeito, e o
 *     mesmo contrato vale para `publish-circle-stack-email-kit.ts` e
 *     `circle-stack-copy.ts`.
 *   - #15391: o `--approve` agenda o e-mail do Atualiza AI para o sábado 12:00
 *     BRT do ciclo (ou agora + 5 min); re-aprovação com outra seleção cancela e
 *     recria; `--revoke` cancela; seleção editada depois da aprovação não sai.
 *   - #15396: `publish-circle-stack.ts --add URL --section S` e `--remove URL`.
 *
 * Tudo com fakes: nenhum teste chama o Kit, o Circle nem o e-mail ao editor.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyCliAction, resolveCliAction } from "../scripts/lib/cli-args.ts";
import { buildCircleStackApproval, sha256Hex } from "../scripts/lib/circle-stack-schedule.ts";
import { resolveWeeklyLinkedinCycle } from "../scripts/lib/weekly-linkedin-cycle.ts";
import { buildTagFilter, type CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import { StackEmailGuardError, StackEmailIncidentError } from "../scripts/lib/circle-stack-email-channel.ts";
import type { CircleStackItem, CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import {
  STACK_EMAIL_CLI_SPEC,
  STACK_EMAIL_SEND_DELAY_MIN,
  cancelScheduledCircleStackEmail,
  resolveStackEmailPaths,
  runCircleStackEmail,
  stackEmailApprovalSendAt,
  stackEmailSaturdayNoon,
  type StackEmailDeps,
  type StackEmailRunOptions,
} from "../scripts/publish-circle-stack-email-kit.ts";
import {
  SCHEDULED_CLI_SPEC,
  describeApprovalStackEmail,
  stackEmailFromRecord,
  describeStackEmailCancel,
  resolveCyclePaths,
  runScheduledCircleStack,
  runScheduledCircleStackPublish,
  type ScheduledCircleStackDeps,
} from "../scripts/publish-circle-stack-scheduled.ts";
import { CIRCLE_STACK_COPY_CLI_SPEC, runCircleStackCopy } from "../scripts/circle-stack-copy.ts";
import { CLI_SPEC as PUBLISH_CLI_SPEC, runCircleStack, type RunCircleStackDeps } from "../scripts/publish-circle-stack.ts";
import { addCircleStackItem, dropStackCopyNote, removeCircleStackItem } from "../scripts/lib/circle-stack-swap.ts";
import { DEFAULT_CAPS } from "../scripts/lib/circle-stack-select.ts";
import type { PushMessage } from "../scripts/lib/push-notify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MONDAY = "261214"; // segunda 14/12/2026; o sábado do ciclo é 12/12
const CYCLE = resolveWeeklyLinkedinCycle(MONDAY)!.cycle;
const SATURDAY_NOON_UTC = "2026-12-12T15:00:00.000Z";

const silent = { out: () => {}, err: () => {} };

async function quietAll<T>(fn: () => Promise<T>): Promise<{ result: T; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const saved = [console.log, console.warn, console.error];
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.warn = (...a: unknown[]) => void err.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    return { result: await fn(), out, err };
  } finally {
    [console.log, console.warn, console.error] = saved;
  }
}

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

// ── #15395 ──────────────────────────────────────────────────────────────────

describe("#15395: --help não roda a task e argv inválido sai 2", () => {
  function scheduledSetup() {
    const dataRoot = mkdtempSync(join(tmpdir(), "stack-15395-"));
    const paths = resolveCyclePaths(dataRoot, MONDAY);
    mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
    const sel = JSON.stringify(selection(), null, 2);
    writeFileSync(paths.selectionPath, sel);
    writeFileSync(paths.approvalPath, JSON.stringify(buildCircleStackApproval(CYCLE, sel, new Date())));
    const calls: string[] = [];
    const deps: ScheduledCircleStackDeps = {
      rootDir: dataRoot,
      platformConfig: {},
      env: {},
      // Segunda de publicação, 07:00 BRT: dentro da janela e com o ciclo
      // aprovado — o cenário em que o --help ignorado publicaria de verdade.
      now: () => new Date("2026-12-14T10:00:00.000Z"),
      runPublish: async () => void calls.push("circle"),
      sendEmail: async (m: PushMessage) => {
        calls.push(`editor:${m.subject}`);
        return { ok: true as const };
      },
      runStackEmail: async () => {
        calls.push("stack-email");
        return { kind: "nao-tentado" };
      },
      scheduleStackEmail: async () => {
        calls.push("schedule-email");
        return { kind: "nao-tentado" };
      },
      cancelStackEmail: async () => {
        calls.push("cancel-email");
        return { kind: "sem-email" };
      },
    };
    return { dataRoot, paths, deps, calls };
  }

  it("--help e -h: uso no stdout, exit 0, nenhum envio, nenhum e-mail, aprovação intacta", async () => {
    for (const flag of ["--help", "-h"]) {
      const t = scheduledSetup();
      const before = readFileSync(t.paths.approvalPath, "utf8");
      const { result, out } = await quietAll(() => runScheduledCircleStack([flag], t.deps));
      assert.equal(result, 0, flag);
      assert.deepEqual(t.calls, [], flag);
      assert.match(out.join("\n"), /uso: npx tsx scripts\/publish-circle-stack-scheduled\.ts/);
      assert.equal(readFileSync(t.paths.approvalPath, "utf8"), before);
    }
  });

  it("--help junto de --approve/--revoke também só imprime o uso", async () => {
    for (const argv of [["--approve", "--help"], ["--revoke", "-h"]]) {
      const t = scheduledSetup();
      const { result } = await quietAll(() => runScheduledCircleStack(argv, t.deps));
      assert.equal(result, 0, argv.join(" "));
      assert.deepEqual(t.calls, []);
      assert.ok(existsSync(t.paths.approvalPath), "o --revoke não rodou");
    }
  });

  it("flag desconhecida, argumento solto, flag sem valor e --approve com --revoke: exit 2 sem efeito", async () => {
    for (const argv of [["--hlep"], ["--aprove"], ["help"], ["--publish-monday"], ["--approve", "--revoke"], ["--bogus", "--help"]]) {
      const t = scheduledSetup();
      const { result } = await quietAll(() => runScheduledCircleStack(argv, t.deps));
      assert.equal(result, 2, argv.join(" "));
      assert.deepEqual(t.calls, [], argv.join(" "));
      assert.ok(existsSync(t.paths.approvalPath));
    }
  });

  it("os usos documentados seguem passando pelo contrato", () => {
    for (const argv of [[], ["--approve", "--publish-monday", MONDAY], ["--revoke", "--publish-monday", MONDAY], ["--data-root", "/x"]]) {
      assert.equal(resolveCliAction(argv, SCHEDULED_CLI_SPEC).kind, "run", argv.join(" "));
    }
  });

  it("publish-circle-stack-email-kit.ts e circle-stack-copy.ts: --help sai 0, typo sai 2", () => {
    for (const spec of [STACK_EMAIL_CLI_SPEC, CIRCLE_STACK_COPY_CLI_SPEC]) {
      assert.equal(applyCliAction(["--help"], spec, silent), 0, spec.script);
      assert.equal(applyCliAction(["--publish-monday", MONDAY, "--sned"], spec, silent), 2, spec.script);
      assert.equal(applyCliAction(["--publish-monday"], spec, silent), 2, spec.script);
    }
    assert.equal(resolveCliAction(["--publish-monday", MONDAY, "--send", "--force"], STACK_EMAIL_CLI_SPEC).kind, "run");
    assert.equal(resolveCliAction(["--publish-monday", MONDAY, "--apply", "--copy-file", "/x.json"], CIRCLE_STACK_COPY_CLI_SPEC).kind, "run");
  });

  it("circle-stack-copy: --help não lê a seleção (que nem existe) e o typo sai 2", async () => {
    const root = mkdtempSync(join(tmpdir(), "stack-copy-15395-"));
    const help = await quietAll(() => runCircleStackCopy(["--help"], root));
    assert.equal(help.result, 0);
    const typo = await quietAll(() => runCircleStackCopy(["--publish-monday", MONDAY, "--aply"], root));
    assert.equal(typo.result, 2);
  });

  it("sem errorExit o contrato dos outros scripts segue saindo 1 (#12503)", () => {
    const { errorExit: _ignored, ...spec } = STACK_EMAIL_CLI_SPEC;
    assert.equal(applyCliAction(["--bogus"], { ...spec, usage: undefined }, silent), 1);
  });
});

// ── #15391 ──────────────────────────────────────────────────────────────────

const SCHEDULED_REREAD = { subscriber_filter: buildTagFilter(42), status: "scheduled", send_at: SATURDAY_NOON_UTC };
const notFound = (id: number) => new KitApiError(`/broadcasts/${id}`, 404, "not found");

function setupEmailRoot(sel: CircleStackSelection = selection()) {
  const root = mkdtempSync(join(tmpdir(), "stack-15391-"));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ kit_stack: { audience_tag: "apoio-stack" } }));
  const paths = resolveStackEmailPaths(root, MONDAY);
  mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
  const raw = JSON.stringify(sel, null, 2);
  writeFileSync(paths.selectionPath, raw);
  return { root, paths, sha: sha256Hex(raw) };
}

function kit(opts: { rereads?: Array<object | Error>; deleteThrows?: boolean } = {}) {
  const created: CreateBroadcastInput[] = [];
  const deleted: number[] = [];
  const rereads = [...(opts.rereads ?? [SCHEDULED_REREAD])];
  const deps: Partial<StackEmailDeps> = {
    writeFile: (p, c) => writeFileSync(p, c),
    findTagId: async () => 42,
    countTagMembers: async () => 3,
    createBroadcast: async (input) => {
      created.push(input);
      return { id: 900 + created.length };
    },
    getBroadcast: async () => {
      const next = rereads.length > 1 ? rereads.shift()! : rereads[0];
      if (next instanceof Error) throw next;
      return next as Awaited<ReturnType<StackEmailDeps["getBroadcast"]>>;
    },
    deleteBroadcast: async (id) => {
      if (opts.deleteThrows) throw new Error("422");
      deleted.push(id);
    },
    resolveKitConfig: () => ({ ok: true, config: { apiKey: "k" } }) as ReturnType<StackEmailDeps["resolveKitConfig"]>,
    sleep: async () => {},
  };
  return { deps, created, deleted };
}

const approveMode = (now: Date, sha: string) =>
  ({ kind: "send", force: false, sendAt: stackEmailApprovalSendAt(MONDAY, now), replaceScheduled: true, expectedSelectionSha256: sha }) as const;

function sendEmail(root: string, deps: Partial<StackEmailDeps>, now: Date, mode: StackEmailRunOptions["mode"]) {
  return runCircleStackEmail({ rootDir: root, dataRoot: root, publishMonday: MONDAY, mode, log: () => {}, now: () => now, deps });
}

const record = (p: { publishedPath: string }) => JSON.parse(readFileSync(p.publishedPath, "utf8"));

describe("#15391: horário do e-mail agendado na aprovação", () => {
  it("sábado 12:00 BRT da semana do ciclo", () => {
    assert.equal(stackEmailSaturdayNoon(MONDAY).toISOString(), SATURDAY_NOON_UTC);
    assert.throws(() => stackEmailSaturdayNoon("261215"), /não é uma segunda/);
  });

  it("aprovação antes do sábado 12:00 agenda no sábado; depois, agora + 5 min", () => {
    const friday = new Date("2026-12-11T20:00:00.000Z");
    assert.equal(stackEmailApprovalSendAt(MONDAY, friday), SATURDAY_NOON_UTC);
    // Caso real do 26w50: aprovado no sábado 12/12 às 12:22 BRT.
    const late = new Date("2026-12-12T15:22:00.000Z");
    assert.equal(stackEmailApprovalSendAt(MONDAY, late), new Date(late.getTime() + STACK_EMAIL_SEND_DELAY_MIN * 60_000).toISOString());
    // 11:58 BRT: o sábado 12:00 cai antes do atraso mínimo do Kit.
    const almost = new Date("2026-12-12T14:58:00.000Z");
    assert.equal(stackEmailApprovalSendAt(MONDAY, almost), new Date(almost.getTime() + STACK_EMAIL_SEND_DELAY_MIN * 60_000).toISOString());
  });
});

describe("#15391: runCircleStackEmail no modo de aprovação", () => {
  const friday = new Date("2026-12-11T20:00:00.000Z");

  it("agenda para o sábado 12:00 com as travas de sempre e grava o sha da seleção", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit();
    const res = await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    assert.equal(res.kind, "enviado");
    assert.equal(k.created.length, 1);
    assert.equal(k.created[0].send_at, SATURDAY_NOON_UTC);
    assert.deepEqual(k.created[0].subscriber_filter, buildTagFilter(42));
    assert.equal(k.created[0].public, false);
    assert.equal(record(paths).selectionSha256, sha);
    assert.equal(record(paths).sendAt, SATURDAY_NOON_UTC);
  });

  it("seleção diferente da aprovada: guard, nada criado", async () => {
    const { root, paths } = setupEmailRoot();
    const k = kit();
    await assert.rejects(sendEmail(root, k.deps, friday, approveMode(friday, "0".repeat(64))), (e: Error) => e instanceof StackEmailGuardError && /mudou depois da aprovação/.test(e.message));
    assert.equal(k.created.length, 0);
    assert.equal(existsSync(paths.publishedPath), false);
  });

  it("releitura que não confirma o agendamento cancela sozinho (mesma trava do envio de segunda)", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit({ rereads: [{ ...SCHEDULED_REREAD, status: "draft" }, notFound(901)] });
    await assert.rejects(sendEmail(root, k.deps, friday, approveMode(friday, sha)), (e: Error) => e instanceof StackEmailIncidentError && e.cancelled === true);
    assert.deepEqual(k.deleted, [901]);
    assert.equal(existsSync(paths.publishedPath), false);
  });

  it("re-aprovação com a MESMA seleção: já agendado, nada cancelado nem criado", async () => {
    const { root, sha } = setupEmailRoot();
    const k = kit();
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const again = await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    assert.equal(again.kind, "ja-enviado");
    assert.equal(k.created.length, 1);
    assert.deepEqual(k.deleted, []);
  });

  it("re-aprovação com OUTRA seleção antes do envio: cancela o anterior (404 conferido) e recria", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit({ rereads: [SCHEDULED_REREAD, notFound(901), SCHEDULED_REREAD] });
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const edited = JSON.stringify(selection({ opening: "Abertura reescrita depois da 1ª aprovação." }), null, 2);
    writeFileSync(paths.selectionPath, edited);
    const later = new Date("2026-12-12T10:00:00.000Z");
    const res = await sendEmail(root, k.deps, later, approveMode(later, sha256Hex(edited)));
    assert.equal(res.kind, "enviado");
    assert.deepEqual(k.deleted, [901]);
    assert.equal(k.created.length, 2);
    assert.equal(record(paths).broadcastId, 902);
    assert.equal(record(paths).selectionSha256, sha256Hex(edited));
  });

  it("#15424: o registro vira `pending` ANTES do DELETE; morte do processo ali não deixa `sent` de broadcast apagado", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit();
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const edited = JSON.stringify(selection({ opening: "Outra abertura, 2ª aprovação." }), null, 2);
    writeFileSync(paths.selectionPath, edited);
    let diskAtDelete: string | null = null;
    let dead = false;
    const dying: Partial<StackEmailDeps> = {
      ...k.deps,
      // Simula a morte do processo no DELETE: nenhuma escrita posterior acontece.
      writeFile: (p, c) => {
        if (dead) throw new Error("processo morto");
        writeFileSync(p, c);
      },
      deleteBroadcast: async () => {
        diskAtDelete = readFileSync(paths.publishedPath, "utf8");
        dead = true;
        throw new Error("processo morto");
      },
    };
    await assert.rejects(sendEmail(root, dying, friday, approveMode(friday, sha256Hex(edited))));
    assert.equal(JSON.parse(diskAtDelete!).status, "pending");
    // A leitura seguinte (task de segunda) nunca vê "já agendado" para o broadcast apagado.
    assert.equal(stackEmailFromRecord({ dataRoot: root, publishMonday: MONDAY })?.kind, "incidente");
  });

  it("#15424: re-aprovação com a MESMA seleção depois do envio diz que saiu com esta seleção", () => {
    const sunday = new Date("2026-12-13T12:00:00.000Z");
    const o = { kind: "ja-enviado", broadcastId: 901, sendAt: SATURDAY_NOON_UTC, selectionSha256: "a".repeat(64) } as const;
    assert.match(describeApprovalStackEmail(o, sunday, "a".repeat(64)), /já saiu com esta mesma seleção/);
    assert.match(describeApprovalStackEmail(o, sunday, "b".repeat(64)), /vale só para o Circle/);
  });

  it("cancelamento do anterior que não se confirma: incidente, nada criado, registro do anterior intacto", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit();
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const before = readFileSync(paths.publishedPath, "utf8");
    writeFileSync(paths.selectionPath, JSON.stringify(selection({ opening: "Outra abertura." }), null, 2));
    const k2 = kit({ deleteThrows: true });
    const editedSha = sha256Hex(readFileSync(paths.selectionPath, "utf8"));
    await assert.rejects(sendEmail(root, k2.deps, friday, approveMode(friday, editedSha)), (e: Error) => e instanceof StackEmailIncidentError && /não pôde ser cancelado/.test(e.message));
    assert.equal(k2.created.length, 0);
    assert.equal(readFileSync(paths.publishedPath, "utf8"), before);
  });

  it("re-aprovação depois que o e-mail já saiu: já enviado, nada tocado", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit();
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    writeFileSync(paths.selectionPath, JSON.stringify(selection({ opening: "Mudou no domingo." }), null, 2));
    const sunday = new Date("2026-12-13T12:00:00.000Z");
    const res = await sendEmail(root, k.deps, sunday, approveMode(sunday, sha256Hex(readFileSync(paths.selectionPath, "utf8"))));
    assert.equal(res.kind, "ja-enviado");
    assert.deepEqual(k.deleted, []);
    assert.equal(k.created.length, 1);
    assert.match(describeApprovalStackEmail({ kind: "ja-enviado", broadcastId: 901, sendAt: SATURDAY_NOON_UTC }, sunday), /já saiu .* vale só para o Circle/);
  });
});

describe("#15391: cancelScheduledCircleStackEmail (--revoke)", () => {
  const friday = new Date("2026-12-11T20:00:00.000Z");
  const cancel = (root: string, deps: Partial<StackEmailDeps>, now: Date) =>
    cancelScheduledCircleStackEmail({ rootDir: root, dataRoot: root, publishMonday: MONDAY, log: () => {}, now: () => now, deps });

  it("sem registro: sem-email, nada chamado", async () => {
    const { root } = setupEmailRoot();
    const k = kit();
    assert.equal((await cancel(root, k.deps, friday)).kind, "sem-email");
    assert.deepEqual(k.deleted, []);
  });

  it("agendado no futuro: apaga, confere o 404 e tira o registro", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit({ rereads: [SCHEDULED_REREAD, notFound(901)] });
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const res = await cancel(root, k.deps, friday);
    assert.equal(res.kind, "cancelado");
    assert.deepEqual(k.deleted, [901]);
    assert.equal(existsSync(paths.publishedPath), false);
    assert.match(describeStackEmailCancel(res), /cancelado/);
  });

  it("já saiu: ja-saiu, nada tocado", async () => {
    const { root, paths, sha } = setupEmailRoot();
    const k = kit();
    await sendEmail(root, k.deps, friday, approveMode(friday, sha));
    const res = await cancel(root, k.deps, new Date("2026-12-13T12:00:00.000Z"));
    assert.equal(res.kind, "ja-saiu");
    assert.deepEqual(k.deleted, []);
    assert.ok(existsSync(paths.publishedPath));
  });

  it("DELETE falhando: incidente, registro fica", async () => {
    const { root, paths, sha } = setupEmailRoot();
    await sendEmail(root, kit().deps, friday, approveMode(friday, sha));
    await assert.rejects(cancel(root, kit({ deleteThrows: true }).deps, friday), StackEmailIncidentError);
    assert.ok(existsSync(paths.publishedPath));
  });
});

describe("#15391: --approve e --revoke ligam o e-mail; a task de segunda lê o registro", () => {
  const friday = () => new Date("2026-12-11T20:00:00.000Z");

  function cycleSetup() {
    const dataRoot = mkdtempSync(join(tmpdir(), "stack-15391-sched-"));
    const paths = resolveCyclePaths(dataRoot, MONDAY);
    mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
    const raw = JSON.stringify(selection(), null, 2);
    writeFileSync(paths.selectionPath, raw);
    return { dataRoot, paths, raw };
  }

  it("--approve grava a aprovação e agenda o e-mail com o sha da seleção aprovada", async () => {
    const { dataRoot, paths, raw } = cycleSetup();
    const seen: string[] = [];
    const { result, out } = await quietAll(() =>
      runScheduledCircleStack(["--approve", "--publish-monday", MONDAY, "--data-root", dataRoot], {
        rootDir: dataRoot,
        platformConfig: {},
        env: {},
        now: friday,
        scheduleStackEmail: async (_p, s) => {
          seen.push(s);
          return { kind: "enviado", broadcastId: 901, sendAt: SATURDAY_NOON_UTC };
        },
      }),
    );
    assert.equal(result, 0);
    assert.ok(existsSync(paths.approvalPath));
    assert.deepEqual(seen, [sha256Hex(raw)]);
    assert.match(out.join("\n"), /apoiadores Clube\+ \(Kit\) agendado para 12\/12 12:00 BRT/);
  });

  it("e-mail recusado na aprovação: exit 1, aprovação do Circle mantida", async () => {
    const { dataRoot, paths } = cycleSetup();
    const { result, err } = await quietAll(() =>
      runScheduledCircleStack(["--approve", "--publish-monday", MONDAY, "--data-root", dataRoot], {
        rootDir: dataRoot,
        platformConfig: {},
        env: {},
        now: friday,
        scheduleStackEmail: async () => ({ kind: "recusado", reason: 'tag "apoio-stack" vazia' }),
      }),
    );
    assert.equal(result, 1);
    assert.ok(existsSync(paths.approvalPath));
    assert.match(err.join("\n"), /NÃO foi agendado/);
  });

  it("--revoke apaga a aprovação e cancela o e-mail; falha no cancelamento é exit 1", async () => {
    for (const fails of [false, true]) {
      const { dataRoot, paths, raw } = cycleSetup();
      writeFileSync(paths.approvalPath, JSON.stringify(buildCircleStackApproval(CYCLE, raw, new Date())));
      let cancelled = 0;
      const { result } = await quietAll(() =>
        runScheduledCircleStack(["--revoke", "--publish-monday", MONDAY, "--data-root", dataRoot], {
          rootDir: dataRoot,
          platformConfig: {},
          env: {},
          now: friday,
          cancelStackEmail: async () => {
            cancelled++;
            if (fails) throw new StackEmailIncidentError("DELETE 500");
            return { kind: "cancelado", broadcastId: 901, sendAt: SATURDAY_NOON_UTC };
          },
        }),
      );
      assert.equal(cancelled, 1);
      assert.equal(existsSync(paths.approvalPath), false);
      assert.equal(result, fails ? 1 : 0);
    }
  });

  it("segunda sem Circle (seleção editada depois): o aviso diz que o e-mail já foi agendado, não 'não saiu'", async () => {
    const { dataRoot, paths } = cycleSetup();
    // Sem aprovação válida (o editor mexeu na seleção), mas o e-mail saiu no sábado.
    const emailPaths = resolveStackEmailPaths(dataRoot, MONDAY);
    writeFileSync(emailPaths.publishedPath, JSON.stringify({ status: "sent", cycle: CYCLE, broadcastId: 901, sendAt: SATURDAY_NOON_UTC }));
    const emails: PushMessage[] = [];
    let ranEmail = 0;
    const res = await runScheduledCircleStackPublish(paths, {
      rootDir: dataRoot,
      platformConfig: {},
      env: {},
      now: () => new Date("2026-12-14T09:00:00.000Z"),
      runPublish: async () => assert.fail("não deveria publicar"),
      sendEmail: async (m) => {
        emails.push(m);
        return { ok: true as const };
      },
      runStackEmail: async () => {
        ranEmail++;
        return { kind: "nao-tentado" };
      },
    });
    assert.equal(res.outcome.kind, "nao-enviado");
    assert.equal(ranEmail, 0);
    assert.equal(res.stackEmail?.kind, "ja-enviado");
    assert.doesNotMatch(emails[0].body, /também não saiu/);
    assert.equal(res.exitCode, 0);
  });
});

// ── #15396 ──────────────────────────────────────────────────────────────────

const it_ = (over: Partial<CircleStackItem>): CircleStackItem => ({ editionDate: "261202", url: "https://ex.com/x", title: "Item", body: "Corpo.", why: "", ...over });

describe("#15396: addCircleStackItem / removeCircleStackItem / dropStackCopyNote", () => {
  const base = (over: Partial<CircleStackSelection> = {}): CircleStackSelection =>
    selection({
      lancamentos: [it_({ url: "https://ex.com/l1", title: "Lançamento um", stackNote: "N1." })],
      radar: [it_({ url: "https://ex.com/r1", title: "Radar um", stackNote: "Nota um." })],
      ...over,
    });

  it("--add acrescenta no fim da seção, manual, e avisa do stackNote", () => {
    const res = addCircleStackItem(base(), "lancamentos", it_({ url: "https://ex.com/gemini", title: "Skills do Gemini no Chrome" }), DEFAULT_CAPS);
    assert.deepEqual(res.selection.lancamentos.map((i) => i.url), ["https://ex.com/l1", "https://ex.com/gemini"]);
    assert.equal(res.selection.lancamentos[1].manual, true);
    assert.ok(res.warnings.some((w) => /stackNote/.test(w) && /--manifest/.test(w)), res.warnings.join("\n"));
  });

  it("--add recusa seção no teto, URL repetida e URL descartada", () => {
    const full = base({ radar: Array.from({ length: DEFAULT_CAPS.radar }, (_, i) => it_({ url: `https://ex.com/r${i}` })) });
    assert.throws(() => addCircleStackItem(full, "radar", it_({ url: "https://ex.com/novo" }), DEFAULT_CAPS), /teto da seção .* --swap/);
    assert.throws(() => addCircleStackItem(base(), "radar", it_({ url: "https://ex.com/l1/" }), DEFAULT_CAPS), /já está na seleção/);
    const ex = base({ excluded: [{ url: "https://ex.com/fora" }] });
    assert.throws(() => addCircleStackItem(ex, "radar", it_({ url: "https://ex.com/fora" }), DEFAULT_CAPS), /excluded/);
  });

  it("--remove tira da seção e grava url + título em excluded; abertura que cita avisa", () => {
    const sel = base({ opening: "Nesta semana, o Lançamento um muda tudo." });
    const res = removeCircleStackItem(sel, "https://ex.com/l1");
    assert.equal(res.section, "lancamentos");
    assert.deepEqual(res.selection.lancamentos, []);
    assert.deepEqual(res.selection.excluded?.map((e) => [e.url, e.title]), [["https://ex.com/l1", "Lançamento um"]]);
    assert.ok(res.warnings.some((w) => /abertura/.test(w)), res.warnings.join("\n"));
    assert.throws(() => removeCircleStackItem(sel, "https://ex.com/nao"), /não está em nenhuma seção/);
  });

  it("dropStackCopyNote tira só a nota do item; sem a nota devolve null", () => {
    const copy = JSON.stringify({ cycle: CYCLE, opening: "a", notes: [{ url: "https://ex.com/l1", stackNote: "x" }, { url: "https://ex.com/r1", stackNote: "y" }] });
    const next = JSON.parse(dropStackCopyNote(copy, "https://ex.com/l1/")!);
    assert.deepEqual(next.notes.map((n: { url: string }) => n.url), ["https://ex.com/r1"]);
    assert.equal(next.opening, "a");
    assert.equal(dropStackCopyNote(copy, "https://ex.com/zzz"), null);
    assert.throws(() => dropStackCopyNote("{", "https://ex.com/l1"));
  });
});

const RADAR_IN = "https://ex.com/radar-replit";
const EDITION_MD = [
  "**DESTAQUE 1 | 🚀 LANÇAMENTO**",
  "",
  "**[Cursor lança agentes em segundo plano para programação](https://cursor.com/blog/background-agents)**",
  "",
  "O Cursor passou a rodar agentes de programação em segundo plano.",
  "",
  "Por que isso importa:",
  "",
  "Quem constrói produto ganha um agente que trabalha sozinho.",
  "",
  "---",
  "",
  "**📡 RADAR**",
  "",
  "**[n8n ganha conector de agentes com MCP](https://ex.com/radar-n8n)**",
  "O n8n passou a ter conector de agentes com MCP.",
  "",
  `**[Replit cria protótipo de app com agentes](${RADAR_IN})**`,
  "O Replit passou a criar protótipos de apps com agentes.",
  "",
].join("\n");

function setupRun() {
  const dataRoot = mkdtempSync(join(tmpdir(), "circle-stack-15396-"));
  const dir = join(dataRoot, "data", "editions", "261020");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), EDITION_MD, "utf8");
  const selectionPath = join(dataRoot, "data", "weekly", "26w43", "_internal", "circle-stack-selection.json");
  const deps: RunCircleStackDeps = {
    rootDir: ROOT,
    platformConfig: { circle_stack: { enabled: true } },
    env: {},
    translateCall: () => JSON.stringify({ items: [] }),
    send: async () => {
      throw new Error("não deveria enviar");
    },
    ghRun: () => ({ status: 0, stdout: "[]", stderr: "" }),
    topVideo: async () => null,
  };
  return { selectionPath, deps, base: ["--publish-monday", "261026", "--data-root", dataRoot, "--no-translate"] };
}

describe("#15396: runCircleStack --add / --remove", () => {
  it("--remove tira o item, grava excluded e limpa a nota de circle-stack-copy.json; --add o traz de outra URL", async () => {
    const t = setupRun();
    await quietAll(() => runCircleStack(t.base, t.deps));
    const first = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    assert.ok(first.radar.some((r) => r.url === RADAR_IN), JSON.stringify(first.radar.map((r) => r.url)));
    const copyPath = join(t.selectionPath, "..", "circle-stack-copy.json");
    writeFileSync(copyPath, JSON.stringify({ cycle: "26w43", opening: "a", notes: [{ url: RADAR_IN, stackNote: "Nota do Replit." }] }));

    await quietAll(() => runCircleStack([...t.base, "--remove", RADAR_IN], t.deps));
    const after = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    assert.ok(!after.radar.some((r) => r.url === RADAR_IN));
    assert.ok(after.excluded?.some((e) => e.url === RADAR_IN && typeof e.title === "string"));
    assert.deepEqual(JSON.parse(readFileSync(copyPath, "utf8")).notes, []);

    // A URL descartada não volta por --add (tem de sair do excluded antes).
    await assert.rejects(runCircleStack([...t.base, "--add", RADAR_IN, "--section", "radar"], t.deps), /excluded/);
  });

  it("--add acrescenta um candidato da semana na seção pedida", async () => {
    const t = setupRun();
    await quietAll(() => runCircleStack(t.base, t.deps));
    const first = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    first.radar = first.radar.filter((r) => r.url !== RADAR_IN);
    writeFileSync(t.selectionPath, JSON.stringify(first), "utf8");
    const { err } = await quietAll(() => runCircleStack([...t.base, "--add", RADAR_IN, "--section", "radar"], t.deps));
    const after = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    const added = after.radar[after.radar.length - 1];
    assert.equal(added.url, RADAR_IN);
    assert.equal(added.manual, true);
    assert.ok(err.some((w) => /stackNote/.test(w)), err.join("\n"));
  });

  it("recusa combinações inválidas antes de mexer na seleção", async () => {
    const t = setupRun();
    await quietAll(() => runCircleStack(t.base, t.deps));
    const before = readFileSync(t.selectionPath, "utf8");
    const cases: Array<[string[], RegExp]> = [
      [["--add", RADAR_IN], /exige --section/],
      [["--section", "radar"], /só vale junto com --add/],
      [["--add", RADAR_IN, "--section", "destaques"], /--section/],
      [["--add", RADAR_IN, "--section", "radar", "--publish"], /--publish/],
      [["--remove", RADAR_IN, "--reselect"], /--reselect/],
      [["--remove", RADAR_IN, "--add", RADAR_IN, "--section", "radar"], /excludentes/],
      [["--add", "https://ex.com/nao-saiu", "--section", "radar"], /não saiu em nenhuma edição/],
    ];
    for (const [extra, re] of cases) {
      await assert.rejects(quietAll(() => runCircleStack([...t.base, ...extra], t.deps)), re, extra.join(" "));
      assert.equal(readFileSync(t.selectionPath, "utf8"), before, extra.join(" "));
    }
  });

  it("o contrato do argv aceita --add/--section/--remove", () => {
    assert.equal(resolveCliAction(["--publish-monday", "261026", "--add", RADAR_IN, "--section", "radar"], PUBLISH_CLI_SPEC).kind, "run");
    assert.equal(resolveCliAction(["--publish-monday", "261026", "--remove", RADAR_IN], PUBLISH_CLI_SPEC).kind, "run");
    assert.equal(resolveCliAction(["--remove"], PUBLISH_CLI_SPEC).kind, "error");
  });
});
