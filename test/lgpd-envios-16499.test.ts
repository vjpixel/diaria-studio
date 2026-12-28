/**
 * lgpd-envios-16499.test.ts (#16499) — caminhos de envio e de entrada consultam
 * o registro de exclusão, e a retirada do pedido simula por padrão. Só fixtures
 * em pasta temporária; nenhuma rede.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../scripts/lgpd-forget.ts";
import { appendForgetRequest, splitForgotten, type ForgetGuard } from "../scripts/lib/lgpd-forget-ledger.ts";
import { dropForgottenCsvRows, dropForgottenEmails, forgetInStore, readForgetLedger } from "../scripts/lib/clarice-forget.ts";
import { listForgetRequests, openClariceDb } from "../scripts/lib/clarice-db.ts";
import { approveProductionEmail3Lot, runProductionKitLot } from "../scripts/onboarding-kit-transport-run.ts";
import { runPilotLot, type PilotKitDeps } from "../scripts/lib/onboarding-kit-pilot.ts";
import type { OnboardingKitLot } from "../scripts/lib/onboarding-kit-transport.ts";
import { runFollowupRound, type FollowupRoundDeps } from "../scripts/onboarding-followup-run.ts";
import { parseFollowupSnippet, resolveFollowupConfig } from "../scripts/lib/onboarding-followup.ts";
import { emptyStore, writeStore } from "../scripts/lib/onboarding-store.ts";
import { runKitApoioTagSync, type KitApoioTagSyncDeps } from "../scripts/lib/kit-apoio-tag-sync.ts";
import { computeAlarmDiffInput, diffApoioTags } from "../scripts/lib/apoio-nivel-sync.ts";
import { APOIO_OPT_IN_KINDS, prefEmailHash } from "../scripts/lib/shared/apoio-preferencias.ts";
import { buildCellCsv } from "../scripts/clarice-split-cells.ts";
import { assertImportUsable, prepareRampImport } from "../scripts/clarice-schedule-ramp.ts";

const EMAIL = "leitora@example.com";
const OUTRA = "outra@example.com";
const SECRET = "segredo-de-teste";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "lgpd-envios-"));
  dirs.push(d);
  return d;
}

const guardFor = (...emails: string[]) => (): ForgetGuard => ({
  size: emails.length,
  isForgotten: (e) => emails.includes(e),
  tokenFor: () => "lgpd:x",
});
const unreadable = (): ForgetGuard => {
  throw new Error("registro ilegível");
};

/** Qualquer chamada ao Kit reprova o teste. */
const untouchable = new Proxy({}, {
  get: (_t, p) => () => assert.fail(`não devia chamar o Kit: ${String(p)}`),
}) as PilotKitDeps;

const lot = (over: Partial<OnboardingKitLot> = {}) =>
  ({ lot_id: "pilot-x", kind: "email3", recipient_emails: [OUTRA, EMAIL], recipient_subscription_ids: ["1", "2"], tag_id: null, broadcast_id: null, tag_name: "t", status: "pending", ...over }) as OnboardingKitLot;

describe("separação de quem pediu exclusão", () => {
  it("registro ilegível lança, nunca vira 'não está no registro'", () => {
    assert.throws(() => splitForgotten([EMAIL], (e) => e, unreadable), /ilegível/);
  });

  it("sem item não abre o registro", () => {
    assert.deepEqual(splitForgotten([], (e: string) => e, unreadable), { kept: [], forgotten: [] });
  });
});

describe("lote do onboarding: última barreira antes do Kit", () => {
  const opts = { kitIdBySubscription: {}, subject: "s", content: "c", sendAtFn: () => "", allowUnechoedFilter: false };

  for (const [name, guard] of [["pedido registrado", guardFor(EMAIL)], ["registro ilegível", unreadable]] as const) {
    it(`produção, ${name}: nada é chamado nem o lote muda`, async () => {
      const l = lot();
      await assert.rejects(runProductionKitLot(untouchable, l, { ...opts, forgetGuard: guard }), (e: Error) => !e.message.includes(EMAIL));
      assert.equal(l.status, "pending");
    });
  }

  it("aprovação do e-mail 3 não agenda", async () => {
    await assert.rejects(
      approveProductionEmail3Lot(untouchable, lot({ tag_id: 1, broadcast_id: 2, status: "created" }), { sendAt: "2027-01-01T09:00:00Z", forgetGuard: guardFor(EMAIL) }),
      /pediram exclusão.*próximo --send.*--cancel-lot pilot-x/,
    );
  });

  it("piloto também recusa", async () => {
    await assert.rejects(
      runPilotLot(untouchable, lot({ tag_name: "onboarding-pilot-x" }), { ...opts, recipients: [EMAIL, OUTRA], forgetGuard: guardFor(EMAIL) }),
      /pediram exclusão/,
    );
  });
});

describe("follow-ups do onboarding", () => {
  const cohort = [EMAIL, OUTRA].map((email, i) => ({
    kit_subscriber_id: i + 1,
    email,
    cadastro_at: "2026-01-01T10:00:00.000Z",
  }));
  const snippet = parseFollowupSnippet('<!--\nassunto: "A"\npreview_text: "P"\n-->\nCorpo');
  const snippets = { apoio30: snippet, apoio90: snippet, apoio180: snippet, apoio360: snippet, form: null, form_lembrete: null };
  const run = async (forgetGuard: () => ForgetGuard) => {
    const storePath = join(tmp(), "store.json");
    writeStore(emptyStore(), storePath);
    const sent: string[] = [];
    const reads: number[] = [];
    const deps: FollowupRoundDeps = {
      forgetGuard,
      listActiveSubscribers: async () => cohort,
      getSubscriber: async (id) => {
        reads.push(id);
        return { state: "active", apoioNivel: "" };
      },
      listEnvioBrevoEmails: async () => [],
      fetchFormResponses: async () => [],
      runLot: async (l) => {
        sent.push(...l.recipient_emails);
        Object.assign(l, { broadcast_id: 1, tag_id: 1, status: "scheduled", send_at: l.created_at });
      },
    };
    const nowMs = Date.parse("2026-02-01T12:00:00Z");
    const result = await runFollowupRound({ storePath, send: true, cfg: resolveFollowupConfig({ enabled: true }), snippets, nowMs }, deps);
    return { result, sent, reads };
  };

  it("quem pediu exclusão não é lida nem entra no lote; os demais seguem", async () => {
    const { result, sent, reads } = await run(guardFor(EMAIL));
    assert.deepEqual(sent, [OUTRA]);
    assert.deepEqual(reads, [2]);
    assert.equal(result.run.counts.apoio30?.lgpd, 1);
  });

  it("registro ilegível: a rodada para sem enviar", async () => {
    await assert.rejects(run(unreadable), /ilegível/);
  });
});

describe("tags e campo de apoio", () => {
  const sync = async (over: { optOutMode?: "only" }) => {
    const added: string[] = [];
    const removed: string[] = [];
    const deps: KitApoioTagSyncDeps = {
      findTagId: async () => 7,
      createTag: async () => ({ id: 7 }),
      fetchTagMembers: async () => [{ id: 3, email: "antiga@example.com" }],
      fetchDesiredMembers: async () => [{ id: 1, email: EMAIL }, { id: 2, email: OUTRA }],
      applyAdd: async (m) => void added.push(m.email),
      applyRemove: async (m) => void removed.push(m.email),
    };
    await runKitApoioTagSync({
      tagName: "t", niveis: ["apoiador"], push: true, forceBlastRadius: true, log: () => {}, deps,
      forgetGuard: guardFor(EMAIL), ...over,
      ...(over.optOutMode ? { optOut: { kind: "diaria", hashes: new Set<string>() } as never } : {}),
    });
    return { added, removed };
  };

  it("não ganha tag de audiência; a remoção dos outros segue", async () => {
    assert.deepEqual(await sync({}), { added: [OUTRA], removed: ["antiga@example.com"] });
  });

  it("diff do apoio_nivel (sync e alarme): sem adição nem cobrança, mas limpa", () => {
    const desired = (contactId: string, email: string, level: "apoiador" | null) => ({ contactId, contactName: contactId, emails: [email], level, unresolved: false });
    const sub = (email: string, apoioNivel: string) => ({ email, subscriptionId: "1", apoioNivel });
    const guard = guardFor(EMAIL, "fora@example.com", "limpar@example.com");
    const input = [desired("a", EMAIL, "apoiador"), desired("b", OUTRA, "apoiador"), desired("c", "fora@example.com", "apoiador"), desired("d", "limpar@example.com", null)];
    const current = [sub(EMAIL, ""), sub(OUTRA, ""), sub("limpar@example.com", "apoiador")];
    for (const diff of [
      diffApoioTags(input as never, current as never, [], guard),
      computeAlarmDiffInput({ desired: input as never, current: current as never, pastSnapshots: [], currentMonth: "2026-12", dataError: null, forgetGuard: guard }).diff,
    ]) {
      assert.deepEqual(diff.toApply.map((e) => e.email), [OUTRA]);
      assert.deepEqual(diff.toRemove.map((e) => e.email), ["limpar@example.com"]);
      assert.deepEqual(diff.notSubscribed, []);
    }
  });

  it("prévia com a tag inexistente em modo only: o opt-in filtra, o opt-out não", async () => {
    const preview = async (kind: string) => {
      const r = await runKitApoioTagSync({
        tagName: "t", niveis: ["apoiador"], push: false, forceBlastRadius: false, log: () => {},
        optOutMode: "only", forgetGuard: guardFor(EMAIL),
        optOut: { kind, hashes: new Set([await prefEmailHash(EMAIL), await prefEmailHash(OUTRA)]) } as never,
        deps: {
          findTagId: async () => null,
          createTag: async () => assert.fail("dry-run não cria tag"),
          fetchTagMembers: async () => [],
          fetchDesiredMembers: async () => [{ id: 1, email: EMAIL }, { id: 2, email: OUTRA }],
          applyAdd: async () => {},
          applyRemove: async () => {},
        },
      });
      return [...r.diff.toAdd].sort();
    };
    assert.deepEqual(await preview(APOIO_OPT_IN_KINDS[0]), [OUTRA]);
    assert.deepEqual(await preview("diaria"), [EMAIL, OUTRA]);
  });
});

describe("importação na Clarice", () => {
  const opts = () => ({ ledgerPath: join(tmp(), "forget-requests.jsonl"), loadGuard: guardFor(EMAIL), log: () => {} });

  it("tira a linha e preserva o resto do CSV", () => {
    assert.equal(dropForgottenCsvRows(`EMAIL,NOME\n${EMAIL},A\n${OUTRA},"B, C"\n`, opts()), `EMAIL,NOME\n${OUTRA},"B, C"\n`);
  });

  it("sem ninguém a tirar, devolve o texto intacto", () => {
    const csv = `email,NOME\r\n${OUTRA},B\r\n`;
    assert.equal(dropForgottenCsvRows(csv, opts()), csv);
  });

  it("a lista de esquecimento da Clarice também vale", () => {
    const o = opts();
    writeFileSync(o.ledgerPath, JSON.stringify({ email: OUTRA, requested_at: "2026-11-01T00:00:00.000Z" }) + "\n");
    assert.deepEqual(dropForgottenEmails([EMAIL, OUTRA, "c@example.com"], o), ["c@example.com"]);
  });

  it("CSV sem coluna de e-mail e registro ilegível recusam a importação", () => {
    assert.throws(() => dropForgottenCsvRows("NOME\nA\n", opts()), /sem coluna de e-mail/);
    assert.throws(() => dropForgottenCsvRows(`EMAIL\n${OUTRA}\n`, { ...opts(), loadGuard: unreadable }), /ilegível/);
  });
});

describe("contagens e CSV depois do filtro", () => {
  const opts = () => ({ ledgerPath: join(tmp(), "forget-requests.jsonl"), loadGuard: guardFor(EMAIL), log: () => {} });

  it("o CSV da célula já vai a disco sem quem pediu", () => {
    const csv = buildCellCsv([{ email: EMAIL, NOME: "A", TIER: "1" }, { email: OUTRA, NOME: "B", TIER: "1" }], opts());
    assert.ok(!csv.includes(EMAIL), csv);
    assert.ok(csv.includes(OUTRA));
  });

  it("ramp: o esperado desconta só quem saiu, e a mensagem usa o esperado", () => {
    assert.equal(prepareRampImport(`email\n${EMAIL}\n${OUTRA}\n`, 2, opts()).expected, 1);
    assert.equal(prepareRampImport(`email\n${OUTRA}\n`, 1, opts()).expected, 1);
    assert.throws(
      () => assertImportUsable({ key: "w1", status: "import_incomplete", count: 2, expectedCount: 1, importedCount: 0 }, false),
      /esperado 1,/,
    );
  });
});

describe("retirada do pedido (--desfazer)", () => {
  function fixture() {
    const dir = tmp();
    const registry = join(dir, "lgpd/forget-ledger.jsonl");
    const store = join(dir, "clarice-subscribers/clarice-users.db");
    const ledger = join(dir, "clarice-subscribers/forget-requests.jsonl");
    mkdirSync(dirname(store), { recursive: true });
    appendForgetRequest(registry, EMAIL, SECRET, "2026-11-01", "teste");
    const db = openClariceDb(store);
    forgetInStore(db, { email: EMAIL, requestedAt: "2026-11-01T00:00:00.000Z" }, ledger);
    db.close();
    const call = async (args: string[], input = EMAIL) => {
      const out: string[] = [];
      const code = await main([...args, "--data-dir", dir], { input, env: { POLL_SECRET: SECRET }, log: (l) => out.push(l) });
      return { code, out: out.join("\n") };
    };
    const undoLog = join(dir, "lgpd/forget-undo.jsonl");
    return { registry, store, ledger, undoLog, call };
  }

  it("sem --execute só simula: nada muda e nada é registrado", async () => {
    const f = fixture();
    const before = [f.registry, f.ledger].map((p) => readFileSync(p, "utf8"));
    const { code, out } = await f.call(["--desfazer"]);
    assert.equal(code, 0, out);
    assert.match(out, /SIMULAÇÃO.*1 pedido\(s\).*1 da lista/);
    assert.deepEqual([f.registry, f.ledger].map((p) => readFileSync(p, "utf8")), before);
    const db = openClariceDb(f.store);
    assert.equal(listForgetRequests(db).length, 1);
    db.close();
    assert.equal(existsSync(f.undoLog), false);
  });

  it("simulação de quem não pediu sai 3", async () => {
    assert.equal((await fixture().call(["--desfazer"], OUTRA)).code, 3);
  });

  it("com --execute retira e registra sem o endereço", async () => {
    const f = fixture();
    const { code, out } = await f.call(["--desfazer", "--execute"], `${EMAIL}\n${EMAIL}`);
    assert.equal(code, 0, out);
    assert.equal(readForgetLedger(f.ledger).entries.length, 0);
    const text = readFileSync(f.undoLog, "utf8");
    assert.ok(!text.includes(EMAIL), "o registro da retirada não guarda o endereço");
    const entries = text.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.status), ["iniciado", "ok"]);
    assert.deepEqual([entries[1].registry_removed, entries[1].clarice_removed], [1, 1]);
  });

  it("--execute pede o endereço duas vezes", async () => {
    const f = fixture();
    assert.equal((await f.call(["--desfazer", "--execute"])).code, 2);
    assert.equal(existsSync(f.undoLog), false);
  });

  it("sem poder registrar, não retira", async () => {
    const f = fixture();
    mkdirSync(f.undoLog);
    const { code, out } = await f.call(["--desfazer", "--execute"], `${EMAIL}\n${EMAIL}`);
    assert.equal(code, 1, out);
    assert.equal(readForgetLedger(f.ledger).entries.length, 1);
  });
});
