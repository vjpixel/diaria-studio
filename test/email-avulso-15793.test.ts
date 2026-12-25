/**
 * #15793 — e-mail avulso aos assinantes (Kit + Brevo). Só mocks: nada toca
 * Kit nem Brevo, nem leitura.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AvulsoRefusal,
  buildAvulsoBrevoCampaignInput,
  buildAvulsoKitBroadcastInput,
  buildAvulsoKitDescription,
  chunkEmails,
  computeAudiencePreview,
  buildAvulsoBrevoContentUpdate,
  diffBrevoAvulsoList,
  ensureBrevoUnsubscribe,
  verifyBrevoCampaignContent,
  brevoContentAction,
  BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX,
  kitFilterForPublico,
  parseAvulsoSendAt,
  patchKitBroadcastKeepingSchedule,
  recipientsDivergenceWarning,
  runAvulso,
  validateAvulsoInput,
  verifyAvulsoKitFilter,
  type AvulsoDeps,
  type AvulsoInput,
  type AvulsoState,
  type KitActiveSubscriber,
} from "../scripts/lib/email-avulso.ts";
import { describeHtmlDivergence } from "../scripts/lib/brevo-html-verify.ts";
import { buildSegmentFilter, buildAllSubscribersFilter } from "../scripts/lib/kit-broadcasts.ts";
import { isKnownKitExtraSend, KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX } from "../scripts/lib/shared/kit-extra-send.ts";
import { parseAvulsoCli } from "../scripts/email-avulso.ts";
import type { KitBroadcastDetail } from "../scripts/lib/kit-client.ts";

const INPUT: AvulsoInput = {
  slug: "aula-delegue",
  subject: "Aula: delegue ao Claude",
  previewText: "Quarta, 12h",
  bodyHtml: "<p>Oi</p>",
  publico: "sem-frios",
};

const KIT: KitActiveSubscriber[] = [
  { email: "a@x.com", tags: [] },
  { email: "B@x.com", tags: [] },
  { email: "frio1@x.com", tags: ["frio"] },
  { email: "frio2@x.com", tags: ["suprimido"] },
  { email: "dois@x.com", tags: ["envio-brevo"] },
];
const BREVO = ["a@x.com", "dois@x.com", "soBrevo@x.com", "frio1@x.com"];

describe("prefixo registrado (#15793)", () => {
  it("description do script e a do broadcast 27675142 são envio extra conhecido", () => {
    assert.ok(buildAvulsoKitDescription("aula-delegue").startsWith(KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX));
    assert.equal(isKnownKitExtraSend(buildAvulsoKitDescription("aula-delegue")), true);
    assert.equal(isKnownKitExtraSend("diar.ia.br aula Delegue ao Claude — 16/12 12h"), true);
    assert.equal(isKnownKitExtraSend("outra coisa qualquer"), false);
  });
});

describe("montagem do payload", () => {
  it("broadcast Kit: public false, rascunho por padrão, description com prefixo", () => {
    const filter = buildSegmentFilter(599796);
    const p = buildAvulsoKitBroadcastInput(INPUT, filter, null);
    assert.equal(p.public, false);
    assert.equal(p.send_at, null);
    assert.equal(p.description, "diar.ia.br e-mail avulso — aula-delegue");
    assert.equal(p.preview_text, "Quarta, 12h");
    assert.deepEqual(p.subscriber_filter, filter);
    assert.equal(buildAvulsoKitBroadcastInput(INPUT, filter, "2026-12-16T15:00:00.000Z").send_at, "2026-12-16T15:00:00.000Z");
  });

  it("campanha Brevo: lista própria, remetente da diária e descadastro garantido", () => {
    const c = buildAvulsoBrevoCampaignInput(INPUT, { sender_name: "diar.ia.br", sender_email: "oi@x.com", reply_to: "r@x.com" }, 99);
    assert.deepEqual(c.recipients, { listIds: [99] });
    assert.deepEqual(c.sender, { name: "diar.ia.br", email: "oi@x.com" });
    assert.equal(c.replyTo, "r@x.com");
    assert.match(String(c.htmlContent), /\{\{ unsubscribe \}\}/);
    const already = "<p>x {{ unsubscribe }}</p>";
    assert.equal(ensureBrevoUnsubscribe(already), already);
  });

  it("valida assunto longo, slug ruim e corpo vazio", () => {
    assert.deepEqual(validateAvulsoInput(INPUT), []);
    assert.equal(validateAvulsoInput({ ...INPUT, subject: "x".repeat(71) }).length, 1);
    assert.equal(validateAvulsoInput({ ...INPUT, slug: "Aula Delegue" }).length, 1);
    assert.equal(validateAvulsoInput({ ...INPUT, bodyHtml: " " }).length, 1);
  });

  it("chunkEmails respeita o teto de 150 por chamada", () => {
    const parts = chunkEmails(Array.from({ length: 301 }, (_, i) => `${i}@x.com`));
    assert.deepEqual(parts.map((p) => p.length), [150, 150, 1]);
  });
});

describe("público COM e SEM frios e exclusão entre canais", () => {
  const p = computeAudiencePreview(KIT, BREVO, []);

  it("mostra os dois números do Kit", () => {
    assert.equal(p.kitAtivos, 5);
    assert.equal(p.kitFrios, 2);
    assert.equal(p.todos.kit, 5);
    assert.equal(p.semFrios.kit, 2); // a e b: frio, suprimido e envio-brevo ficam fora
  });

  it("quem está nos dois canais recebe só pelo Kit", () => {
    // COM frios: a@x, dois@x e frio1@x estão no Kit, então saem da Brevo; sobra só soBrevo.
    assert.deepEqual(p.todos.brevoEmails, ["sobrevo@x.com"]);
    assert.deepEqual(p.todos.brevoExcluded, ["a@x.com", "dois@x.com", "frio1@x.com"]);
    assert.equal(p.todos.total, 6);
    // SEM frios: dois@x (envio-brevo) e frio1@x voltam para a Brevo, pois o Kit não os entrega.
    assert.deepEqual(p.semFrios.brevoEmails, ["dois@x.com", "frio1@x.com", "sobrevo@x.com"]);
    assert.deepEqual(p.semFrios.brevoExcluded, ["a@x.com"]);
    assert.equal(p.semFrios.total, 5);
  });

  it("sem-frios mantém: suprimido e optout-diaria fora do Kit voltam pela Brevo (#15811, decisão do editor)", () => {
    const kit: KitActiveSubscriber[] = [
      { email: "ok@x.com", tags: [] },
      { email: "supr@x.com", tags: ["suprimido"] },
      { email: "optout@x.com", tags: ["optout-diaria"] },
    ];
    const q = computeAudiencePreview(kit, ["ok@x.com", "supr@x.com", "optout@x.com"], []);
    assert.deepEqual(q.semFrios.kitEmails, ["ok@x.com"]);
    assert.deepEqual(q.semFrios.brevoEmails, ["optout@x.com", "supr@x.com"]);
    assert.deepEqual(q.semFrios.brevoExcluded, ["ok@x.com"]);
  });

  it("nenhum e-mail aparece nos dois canais do mesmo público", () => {
    for (const c of [p.todos, p.semFrios]) {
      const kit = new Set(c.kitEmails);
      assert.deepEqual(c.brevoEmails.filter((e) => kit.has(e)), []);
    }
  });

  it("sondas do editor ficam nas duas pontas de propósito", () => {
    const seed = computeAudiencePreview([{ email: "sonda@x.com", tags: [] }], ["Sonda@x.com"], ["sonda@x.com"]);
    assert.deepEqual(seed.todos.brevoEmails, ["sonda@x.com"]);
    assert.equal(seed.todos.total, 2);
  });
});

describe("horário", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  it("lê AAAA-MM-DDTHH:mm em BRT", () => {
    const r = parseAvulsoSendAt("2026-12-16T12:00", now);
    assert.deepEqual(r, { ok: true, iso: "2026-12-16T15:00:00.000Z" });
  });
  it("aceita ISO com offset e recusa passado e lixo", () => {
    assert.deepEqual(parseAvulsoSendAt("2026-12-16T15:00:00Z", now), { ok: true, iso: "2026-12-16T15:00:00.000Z" });
    assert.equal(parseAvulsoSendAt("2026-12-14T12:00", now).ok, false);
    assert.equal(parseAvulsoSendAt("amanhã", now).ok, false);
  });
});

describe("conferências por releitura", () => {
  it("filtro: base inteira exige [] e segmento exige o mesmo id", () => {
    assert.equal(verifyAvulsoKitFilter([], buildAllSubscribersFilter()).ok, true);
    assert.equal(verifyAvulsoKitFilter(buildSegmentFilter(1), buildAllSubscribersFilter()).ok, false);
    assert.equal(verifyAvulsoKitFilter(buildSegmentFilter(599796), buildSegmentFilter(599796)).ok, true);
    assert.equal(verifyAvulsoKitFilter(buildSegmentFilter(2), buildSegmentFilter(599796)).ok, false);
    assert.equal(verifyAvulsoKitFilter(undefined, buildSegmentFilter(599796)).ok, false);
  });
  it("recipients divergente vira aviso", () => {
    assert.match(recipientsDivergenceWarning(1192, 1189) ?? "", /1192/);
    assert.equal(recipientsDivergenceWarning(1189, 1189), null);
    assert.equal(recipientsDivergenceWarning(undefined, 1189), null);
  });
  it("sem-frios sem segmento recusa em vez de cair na base inteira", () => {
    assert.throws(() => kitFilterForPublico("sem-frios", null), AvulsoRefusal);
    assert.deepEqual(kitFilterForPublico("sem-frios", 599796), buildSegmentFilter(599796));
  });
});

/** Dublê do Kit e da Brevo: guarda tudo o que seria escrito. */
function makeDeps(over: Partial<AvulsoDeps> = {}, opts: { zeroSendAtOnPatchWithout?: boolean } = {}) {
  const calls: string[] = [];
  const patches: Record<string, unknown>[] = [];
  const kitStore = new Map<number, KitBroadcastDetail>();
  let nextId = 100;
  let state: AvulsoState | null = null;
  // Lista `avulso-{slug}` da Brevo como o dublê a guarda (#15804).
  const avulsoList = new Set<string>();
  // Campanha da Brevo como o dublê a guarda: o que o POST/PUT gravaram por último (#15801).
  let brevoCampaign: { subject?: string; previewText?: string; htmlContent?: string } = {};
  const deps: AvulsoDeps = {
    listKitActive: async () => KIT,
    listBrevoListEmails: async () => BREVO,
    resolveKitFilter: async (publico) => kitFilterForPublico(publico, 599796),
    resolveTestTagId: async () => 7,
    kitCreateBroadcast: async (input) => {
      calls.push("kit.create");
      const b = { id: nextId++, send_at: input.send_at ?? null, status: input.send_at ? "scheduled" : "draft", subscriber_filter: input.subscriber_filter } as unknown as KitBroadcastDetail;
      kitStore.set(b.id, b);
      return b;
    },
    kitUpdateBroadcast: async (id, input) => {
      calls.push("kit.patch");
      patches.push(input as Record<string, unknown>);
      const cur = kitStore.get(id)!;
      const hasSendAt = Object.prototype.hasOwnProperty.call(input, "send_at");
      const sendAt = hasSendAt ? (input.send_at ?? null) : opts.zeroSendAtOnPatchWithout ? null : cur.send_at;
      const next = { ...cur, send_at: sendAt, status: sendAt ? "scheduled" : "draft" } as KitBroadcastDetail;
      kitStore.set(id, next);
      return next;
    },
    kitGetBroadcast: async (id) => kitStore.get(id)!,
    kitGetStats: async () => ({ recipients: 1192 }),
    brevoSender: () => ({ sender_name: "diar.ia.br", sender_email: "oi@x.com" }),
    brevoCreateList: async (name) => {
      calls.push(`brevo.list:${name}`);
      return 55;
    },
    brevoAddContacts: async (_id, emails) => {
      calls.push(`brevo.add:${emails.join(",")}`);
      for (const e of emails) avulsoList.add(e.toLowerCase());
    },
    brevoListContactsOf: async () => [...avulsoList],
    brevoRemoveContacts: async (_id, emails) => {
      calls.push(`brevo.remove:${emails.join(",")}`);
      for (const e of emails) avulsoList.delete(e.toLowerCase());
    },
    brevoCreateCampaign: async (payload) => {
      calls.push("brevo.campaign");
      brevoCampaign = { subject: payload.subject as string, previewText: payload.previewText as string, htmlContent: payload.htmlContent as string };
      return 9;
    },
    brevoUpdateContent: async (_id, content) => {
      calls.push("brevo.update");
      brevoCampaign = { ...content };
    },
    brevoSendTest: async (_id, to) => {
      calls.push(`brevo.test:${to.join(",")}`);
    },
    brevoSchedule: async (_id, at) => {
      calls.push(`brevo.schedule:${at}`);
    },
    brevoGetCampaign: async () => ({ ...brevoCampaign, status: "queued", scheduledAt: "2026-12-16T12:00:00.000-03:00" }),
    readState: () => state,
    writeState: (s) => {
      state = JSON.parse(JSON.stringify(s)) as AvulsoState;
    },
    log: () => {},
    ...over,
  };
  return { deps, calls, patches, kitStore, getState: () => state };
}

const RUN = { push: false, brevo: true, teste: false, sendAtIso: null as string | null };

describe("runAvulso", () => {
  it("dry-run não escreve nada e mostra o público", async () => {
    const { deps, calls } = makeDeps();
    const r = await runAvulso(INPUT, RUN, deps);
    assert.equal(calls.length, 0);
    assert.equal(r.preview.todos.total, 6);
    assert.equal(r.preview.semFrios.total, 5);
    assert.match(r.steps.join("\n"), /nada foi escrito/);
  });

  it("#16499: quem pediu exclusão sai da lista Brevo do público", async () => {
    const forgotten = new Set(BREVO.map((e) => e.toLowerCase()));
    const logs: string[] = [];
    const { deps } = makeDeps({
      forgetGuard: () => ({ size: 1, isForgotten: (e) => forgotten.has(e.toLowerCase()), tokenFor: () => "lgpd:x" }),
      log: (m) => void logs.push(m),
    });
    const r = await runAvulso(INPUT, RUN, deps);
    assert.equal(r.preview.brevoLista, 0);
    assert.equal(r.preview.todos.brevo, 0);
    assert.ok(logs.some((l) => /pulado\(s\) por LGPD/.test(l)), logs.join());
  });

  it("--horario e --teste sem --push são recusados antes de ler", async () => {
    const { deps } = makeDeps();
    await assert.rejects(runAvulso(INPUT, { ...RUN, sendAtIso: "2026-12-16T15:00:00.000Z" }, deps), AvulsoRefusal);
    await assert.rejects(runAvulso(INPUT, { ...RUN, teste: true }, deps), AvulsoRefusal);
  });

  it("push cria rascunho Kit e lista Brevo sem quem o Kit já cobre", async () => {
    const { deps, calls, getState } = makeDeps();
    const r = await runAvulso(INPUT, { ...RUN, push: true }, deps);
    assert.ok(calls.includes("kit.create"));
    assert.ok(calls.includes("brevo.list:avulso-aula-delegue"));
    // sem-frios: a@x já está no Kit, então só dois, frio1 e soBrevo vão para a lista.
    assert.ok(calls.includes("brevo.add:dois@x.com,frio1@x.com,sobrevo@x.com"));
    assert.equal(getState()?.kitBroadcastId, 100);
    assert.equal(getState()?.brevoCampaignId, 9);
    assert.ok(r.warnings.some((w) => /recipients/.test(w)), "divergência de recipients vira aviso");
  });

  it("segunda rodada reusa o broadcast e a lista (não duplica)", async () => {
    const { deps, calls } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    const before = calls.filter((c) => c === "kit.create" || c === "brevo.campaign").length;
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    assert.equal(calls.filter((c) => c === "kit.create" || c === "brevo.campaign").length, before);
  });

  it("queda no meio da carga da Brevo: a próxima rodada completa a carga em vez de pular (#15797)", async () => {
    let fail = true;
    const base = makeDeps();
    const { deps, calls, getState } = base;
    const okAdd = deps.brevoAddContacts;
    deps.brevoAddContacts = async (id, emails) => {
      if (fail) throw new Error("429");
      return okAdd(id, emails);
    };
    await assert.rejects(runAvulso(INPUT, { ...RUN, push: true }, deps), /429/);
    assert.equal(getState()?.brevoListId, 55);
    assert.notEqual(getState()?.brevoListLoaded, true);
    assert.equal(getState()?.brevoCampaignId, undefined, "campanha não sai para lista incompleta");
    fail = false;
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    assert.ok(calls.includes("brevo.add:dois@x.com,frio1@x.com,sobrevo@x.com"), "recarregou os contatos");
    assert.equal(calls.filter((c) => c.startsWith("brevo.list:")).length, 1, "não criou outra lista");
    assert.equal(getState()?.brevoListLoaded, true);
    assert.equal(getState()?.brevoCampaignId, 9);
    const addsBefore = calls.filter((c) => c.startsWith("brevo.add:")).length;
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    assert.equal(calls.filter((c) => c.startsWith("brevo.add:")).length, addsBefore, "carga concluída não repete");
  });

  it("corpo corrigido entre o rascunho e o agendamento chega à Brevo e é conferido (#15801)", async () => {
    const { deps, calls, getState } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    assert.ok(!calls.includes("brevo.update"), "campanha recém-criada já nasce com o texto atual");
    const fixed: AvulsoInput = { ...INPUT, subject: "Aula: delegue tudo ao Claude", previewText: "Quarta, 12h30", bodyHtml: "<p>Oi, corrigido</p>" };
    const at = "2026-12-16T15:00:00.000Z";
    const r = await runAvulso(fixed, { ...RUN, push: true, sendAtIso: at, confirmoTotal: 5 }, deps);
    const iUpdate = calls.indexOf("brevo.update");
    const iSchedule = calls.indexOf(`brevo.schedule:${at}`);
    assert.ok(iUpdate >= 0 && iUpdate < iSchedule, "o PUT do texto vem antes do agendamento");
    assert.equal(getState()?.brevoCampaignId, 9);
    const reread = await deps.brevoGetCampaign(9);
    assert.equal(reread.subject, fixed.subject);
    assert.equal(reread.previewText, fixed.previewText);
    assert.match(reread.htmlContent ?? "", /Oi, corrigido/);
    assert.match(r.steps.join("\n"), /atualizada com o texto desta rodada/);
  });

  it("Brevo que não grava o texto novo derruba a rodada antes de agendar (#15801)", async () => {
    const { deps, calls } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    deps.brevoUpdateContent = async () => {
      calls.push("brevo.update");
    };
    const fixed: AvulsoInput = { ...INPUT, bodyHtml: "<p>Oi, corrigido</p>" };
    const at = "2026-12-16T15:00:00.000Z";
    await assert.rejects(runAvulso(fixed, { ...RUN, push: true, sendAtIso: at, confirmoTotal: 5 }, deps), /htmlContent/);
    assert.ok(!calls.includes(`brevo.schedule:${at}`), "não agendou a Brevo com texto velho");
  });

  it("agendar sem --brevo com campanha Brevo no estado recusa com exit 5 antes de escrever (#15801)", async () => {
    const { deps, calls } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    const before = calls.length;
    await assert.rejects(
      runAvulso(INPUT, { ...RUN, brevo: false, push: true, sendAtIso: "2026-12-16T15:00:00.000Z", confirmoTotal: 2 }, deps),
      (e: unknown) => e instanceof AvulsoRefusal && e.code === 5 && /sem --brevo/.test(e.message),
    );
    assert.equal(calls.length, before, "nada escrito na recusa");
  });

  it("verifyBrevoCampaignContent: campo ausente na releitura é divergência", () => {
    const expected = buildAvulsoBrevoContentUpdate(INPUT);
    assert.equal(verifyBrevoCampaignContent({ ...expected }, expected).ok, true);
    assert.equal(verifyBrevoCampaignContent({ ...expected, htmlContent: `${expected.htmlContent}\r\n` }, expected).ok, true, "fim de linha e espaço final não contam");
    assert.equal(verifyBrevoCampaignContent({ subject: expected.subject, previewText: expected.previewText }, expected).ok, false);
    assert.equal(verifyBrevoCampaignContent({ ...expected, subject: "outro" }, expected).ok, false);
  });

  it("agendar exige --confirmo-total igual ao total do público", async () => {
    const { deps, calls } = makeDeps();
    const at = "2026-12-16T15:00:00.000Z";
    await assert.rejects(
      runAvulso(INPUT, { ...RUN, push: true, sendAtIso: at }, deps),
      (e: unknown) => e instanceof AvulsoRefusal && e.code === 4,
    );
    await assert.rejects(
      runAvulso(INPUT, { ...RUN, push: true, sendAtIso: at, confirmoTotal: 6 }, deps),
      (e: unknown) => e instanceof AvulsoRefusal && e.code === 4,
    );
    assert.equal(calls.length, 0, "recusa antes de escrever");
    const r = await runAvulso(INPUT, { ...RUN, push: true, sendAtIso: at, confirmoTotal: 5 }, deps);
    assert.match(r.steps.join("\n"), /agendado para 2026-12-16T15:00:00.000Z/);
    assert.ok(calls.includes(`brevo.schedule:${at}`));
  });

  it("#15804: quem entra no Kit depois do rascunho sai da lista da Brevo antes de agendar, e quem sai do Kit entra", async () => {
    let kit = KIT;
    const { deps, calls } = makeDeps({ listKitActive: async () => kit });
    const at = "2026-12-16T15:00:00.000Z";
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    // soBrevo@ passa a ser assinante do Kit (a Brevo não deve mais entregar); a@ sai do Kit.
    kit = [...KIT.filter((k) => k.email !== "a@x.com"), { email: "soBrevo@x.com", tags: [] }];
    const p = computeAudiencePreview(kit, BREVO);
    const total = INPUT.publico === "todos" ? p.todos.total : p.semFrios.total;
    calls.length = 0;
    const r = await runAvulso(INPUT, { ...RUN, push: true, sendAtIso: at, confirmoTotal: total }, deps);
    assert.ok(calls.some((c) => c.startsWith("brevo.remove:") && c.includes("sobrevo@x.com")), "soBrevo sai da lista");
    assert.ok(calls.some((c) => c.startsWith("brevo.add:") && c.includes("a@x.com")), "a entra na lista");
    assert.ok(calls.indexOf(`brevo.schedule:${at}`) > calls.findIndex((c) => c.startsWith("brevo.remove:")), "reconcilia antes de agendar");
    assert.match(r.steps.join("\n"), /reconciliada antes de agendar/);
  });

  it("#15804: lista que segue divergente depois da reconciliação derruba a rodada antes de agendar o Kit", async () => {
    const { deps, kitStore } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    deps.brevoRemoveContacts = async () => {};
    deps.brevoListContactsOf = async () => ["intruso@x.com"];
    await assert.rejects(runAvulso(INPUT, { ...RUN, push: true, sendAtIso: "2026-12-16T15:00:00.000Z", confirmoTotal: 5 }, deps), /divergente/);
    assert.ok([...kitStore.values()].every((b) => b.send_at === null), "Kit segue em rascunho");
  });

  it("diffBrevoAvulsoList compara por e-mail normalizado (#15804)", () => {
    assert.deepEqual(diffBrevoAvulsoList(["A@x.com", "b@x.com"], ["a@x.com", "c@x.com"]), { toAdd: ["c@x.com"], toRemove: ["b@x.com"] });
  });

  it("Brevo agendada fora do instante pedido derruba a rodada", async () => {
    const { deps } = makeDeps({ brevoGetCampaign: async () => ({ status: "queued", scheduledAt: "2026-12-16T13:00:00.000-03:00" }) });
    await assert.rejects(
      runAvulso(INPUT, { ...RUN, push: true, sendAtIso: "2026-12-16T15:00:00.000Z", confirmoTotal: 5 }, deps),
      /releitura/,
    );
  });

  it("teste do Kit vai só para a tag de teste e exige e-mail explícito", async () => {
    const { deps, calls, kitStore, getState } = makeDeps();
    await assert.rejects(runAvulso(INPUT, { ...RUN, push: true, teste: true }, deps), AvulsoRefusal);
    const t = await runAvulso(INPUT, { ...RUN, push: true, teste: true, testeEmail: "e@x.com", nowMs: Date.parse("2026-12-15T12:00:00Z") }, deps);
    assert.ok(calls.includes("brevo.test:e@x.com"));
    const testBroadcast = [...kitStore.values()].find((b) => b.send_at === "2026-12-15T12:02:00.000Z");
    assert.deepEqual(testBroadcast?.subscriber_filter, [{ all: [{ type: "tag", ids: [7] }] }]);
    assert.match(t.steps.join("\n"), /só a tag diaria-test-email/);
    assert.deepEqual(getState()?.kitTestBroadcastIds, [testBroadcast?.id], "id do broadcast de teste vai para o estado");
  });

  it("teste do Kit nasce em rascunho e só agenda depois de reler o filtro (#15811)", async () => {
    const { deps, calls, kitStore } = makeDeps();
    const created: (string | null)[] = [];
    const orig = deps.kitCreateBroadcast;
    deps.kitCreateBroadcast = async (input) => {
      created.push(input.send_at ?? null);
      return orig(input);
    };
    await runAvulso(INPUT, { ...RUN, brevo: false, push: true, teste: true, testeEmail: "e@x.com", nowMs: Date.parse("2026-12-15T12:00:00Z") }, deps);
    assert.deepEqual(created, [null, null], "principal e teste criados sem send_at");
    assert.ok(calls.includes("kit.patch"));
    assert.ok([...kitStore.values()].some((b) => b.send_at === "2026-12-15T12:02:00.000Z"));
  });

  it("teste do Kit com filtro descartado na releitura nunca é agendado (#15811)", async () => {
    const { deps, kitStore, getState } = makeDeps({ resolveTestTagId: async () => 7 });
    const origCreate = deps.kitCreateBroadcast;
    let n = 0;
    deps.kitCreateBroadcast = async (input) => {
      const b = await origCreate(input);
      n++;
      // O 2o create é o de teste: o Kit "descarta" o filtro de tag (base inteira).
      if (n === 2) kitStore.set(b.id, { ...kitStore.get(b.id)!, subscriber_filter: [] } as unknown as KitBroadcastDetail);
      return b;
    };
    await assert.rejects(
      runAvulso(INPUT, { ...RUN, brevo: false, push: true, teste: true, testeEmail: "e@x.com", nowMs: Date.parse("2026-12-15T12:00:00Z") }, deps),
      /NÃO foi agendado/,
    );
    const testId = getState()?.kitTestBroadcastIds?.[0];
    assert.ok(testId !== undefined);
    assert.equal(kitStore.get(testId)?.send_at, null, "teste segue em rascunho");
    assert.equal(kitStore.get(testId)?.status, "draft");
  });

  it("público do Kit vazio recusa no push em vez de cair na base inteira", async () => {
    const { deps, calls } = makeDeps({ listKitActive: async () => [{ email: "f@x.com", tags: ["frio"] }] });
    await assert.rejects(runAvulso(INPUT, { ...RUN, push: true }, deps), (e: unknown) => e instanceof AvulsoRefusal && e.code === 3);
    assert.equal(calls.length, 0);
  });

  it("broadcast já enviado não é editado", async () => {
    const { deps, kitStore } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    kitStore.set(100, { ...kitStore.get(100)!, status: "completed" });
    await assert.rejects(runAvulso(INPUT, { ...RUN, push: true }, deps), (e: unknown) => e instanceof AvulsoRefusal && e.code === 5);
  });

  it("estado criado com outro público é recusado", async () => {
    const { deps } = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, deps);
    await assert.rejects(runAvulso({ ...INPUT, publico: "todos" }, { ...RUN, push: true }, deps), (e: unknown) => e instanceof AvulsoRefusal && e.code === 5);
  });
});

describe("PATCH do Kit reenvia send_at e relê (#15793)", () => {
  it("todo PATCH leva send_at, mesmo com patch parcial", async () => {
    const { deps, patches, kitStore } = makeDeps();
    const created = await deps.kitCreateBroadcast(buildAvulsoKitBroadcastInput(INPUT, buildSegmentFilter(1), "2026-12-16T15:00:00.000Z"));
    await patchKitBroadcastKeepingSchedule(deps, created.id, { subject: "novo" }, "2026-12-16T15:00:00.000Z", buildSegmentFilter(1));
    assert.equal(patches.length, 1);
    assert.equal(patches[0].send_at, "2026-12-16T15:00:00.000Z");
    assert.equal(kitStore.get(created.id)?.send_at, "2026-12-16T15:00:00.000Z");
  });

  it("releitura com horário zerado derruba a rodada (regressão do PATCH que zerava send_at)", async () => {
    const { deps } = makeDeps({}, { zeroSendAtOnPatchWithout: true });
    const created = await deps.kitCreateBroadcast(buildAvulsoKitBroadcastInput(INPUT, buildSegmentFilter(1), "2026-12-16T15:00:00.000Z"));
    // Um chamador que esquecesse o send_at: o mock zera o horário e a conferência acusa.
    await deps.kitUpdateBroadcast(created.id, { subject: "sem send_at" });
    await assert.rejects(
      patchKitBroadcastKeepingSchedule(
        { kitUpdateBroadcast: async () => (await deps.kitGetBroadcast(created.id)), kitGetBroadcast: deps.kitGetBroadcast },
        created.id,
        {},
        "2026-12-16T15:00:00.000Z",
      ),
      /send_at relido/,
    );
  });
});

describe("releitura tolerante da Brevo (#15821)", () => {
  it("verifyBrevoCampaignContent tolera &amp; desfeito e utm reescrito, mas não link trocado nem utm removido", () => {
    const body = '<p><a href="https://x.com/p?utm_source=a&amp;utm_medium=b&amp;id=1">link</a></p>';
    const expected = buildAvulsoBrevoContentUpdate({ ...INPUT, bodyHtml: body });
    const reread = (html: string) => verifyBrevoCampaignContent({ ...expected, htmlContent: html }, expected).ok;
    assert.equal(reread(expected.htmlContent.replace(/&amp;/g, "&").replace("utm_source=a", "utm_source=brevo")), true);
    assert.equal(reread(expected.htmlContent.replace("id=1", "id=2")), false, "link de fato trocado continua divergindo");
    assert.equal(reread(expected.htmlContent.replace("utm_source=a&amp;", "")), true, "utm_source removido é reescrita da Brevo (#15826)");
  });

  it("#15826: trio utm removido ou utm_campaign cru com espaço é tolerado; utm_term/utm_content e link continuam comparados", () => {
    const ign = { ignoreUtmValues: true };
    const eq = (a: string, b: string) => describeHtmlDivergence(a, b, ign) === null;
    const camp = "diar.ia.br e-mail avulso — x";
    const withTrio = `<a href="https://x.com/p?utm_source=a&amp;utm_medium=b&amp;utm_campaign=${camp}&amp;id=1">l</a>`;
    assert.ok(eq(withTrio, '<a href="https://x.com/p?id=1">l</a>'), "trio removido por inteiro");
    assert.ok(eq('<a href="https://x.com/p?id=1&amp;utm_source=a&amp;utm_medium=b&amp;utm_campaign=c">l</a>', '<a href="https://x.com/p?id=1">l</a>'), "trio depois do id");
    assert.ok(eq('<a href="https://x.com/p?utm_source=a&amp;utm_medium=b&amp;utm_campaign=c">l</a>', '<a href="https://x.com/p">l</a>'), "query só de utm some junto com o ?");
    assert.ok(
      eq(`<a href="https://x.com/p?utm_source=a&utm_medium=b&utm_campaign=${camp}">l</a>`, '<a href="https://x.com/p?utm_source=brevo&utm_medium=email&utm_campaign=outro">l</a>'),
      "utm_campaign cru com espaço e travessão",
    );
    assert.ok(!eq('<a href="https://x.com/p?utm_source=a&amp;utm_term=1">l</a>', '<a href="https://x.com/p?utm_source=a&amp;utm_term=2">l</a>'), "utm_term trocado diverge");
    assert.ok(!eq('<a href="https://x.com/p?utm_content=a">l</a>', '<a href="https://x.com/p">l</a>'), "utm_content removido diverge");
    assert.ok(!eq(withTrio, withTrio.replace("id=1", "id=2")), "link trocado diverge");
    assert.notEqual(describeHtmlDivergence(withTrio, '<a href="https://x.com/p?id=1">l</a>'), null, "sem a opção nada é ignorado");
  });

  it("fluxo completo: PUT devolve HTML com &amp; desfeito e o agendamento não trava", async () => {
    const body = '<p><a href="https://x.com/p?utm_source=a&amp;utm_medium=b">link</a></p>';
    const { deps } = makeDeps();
    await runAvulso({ ...INPUT, bodyHtml: body }, { ...RUN, push: true }, deps);
    const fixed: AvulsoInput = { ...INPUT, bodyHtml: `${body}<p>corrigido</p>` };
    // Dublê que regrava como a Brevo: `&amp;` vira `&` e o utm_source é reescrito.
    let stored = { subject: "", previewText: "", htmlContent: "" };
    deps.brevoUpdateContent = async (_id, c) => {
      stored = { ...c, htmlContent: c.htmlContent.replace(/&amp;/g, "&").replace("utm_source=a", "utm_source=brevo") };
    };
    const at = "2026-12-16T15:00:00.000Z";
    deps.brevoGetCampaign = async () => ({ ...stored, status: "queued", scheduledAt: new Date(at).toISOString() });
    const r = await runAvulso(fixed, { ...RUN, push: true, sendAtIso: at, confirmoTotal: 5 }, deps);
    assert.match(r.steps.join("\n"), /agendada e confirmada por releitura/);
  });
});

describe("status da campanha Brevo antes do PUT de texto (#15822)", () => {
  const AT = "2026-12-16T15:00:00.000Z";
  type Seeded = ReturnType<typeof makeDeps>;

  /** Cria a campanha (rodada 1) e põe o dublê da Brevo no status e no texto pedidos. */
  async function seeded(status: string, sameText: boolean): Promise<Seeded & { next: AvulsoInput }> {
    const m = makeDeps();
    await runAvulso(INPUT, { ...RUN, push: true }, m.deps);
    const next: AvulsoInput = sameText ? INPUT : { ...INPUT, bodyHtml: "<p>Oi, corrigido</p>" };
    const stored = buildAvulsoBrevoContentUpdate(INPUT);
    let current = { ...stored };
    m.deps.brevoUpdateContent = async (_id, c) => {
      m.calls.push("brevo.update");
      current = { ...c };
    };
    let st = status;
    m.deps.brevoGetCampaign = async () => {
      m.calls.push("brevo.get");
      // Depois do PUT de agenda a Brevo fica queued, como na API de verdade.
      return { ...current, status: st, scheduledAt: new Date(AT).toISOString() };
    };
    const origSchedule = m.deps.brevoSchedule;
    m.deps.brevoSchedule = async (id, at) => {
      await origSchedule(id, at);
      if (st === "draft" || st === "suspended") st = "queued";
    };
    m.calls.length = 0;
    return { ...m, next };
  }

  it("draft: faz o PUT do texto e confere", async () => {
    const m = await seeded("draft", false);
    await runAvulso(m.next, { ...RUN, push: true, sendAtIso: AT, confirmoTotal: 5 }, m.deps);
    assert.ok(m.calls.includes("brevo.update"));
    assert.ok(m.calls.indexOf("brevo.get") < m.calls.indexOf("brevo.update"), "o status é lido antes do PUT");
  });

  it("queued com o texto igual: pula o PUT e ainda reagenda", async () => {
    const m = await seeded("queued", true);
    const r = await runAvulso(m.next, { ...RUN, push: true, sendAtIso: AT, confirmoTotal: 5 }, m.deps);
    assert.ok(!m.calls.includes("brevo.update"), "texto igual, sem PUT");
    assert.ok(m.calls.includes(`brevo.schedule:${AT}`));
    assert.match(r.steps.join("\n"), /PUT pulado/);
  });

  it("queued com o texto divergente: faz o PUT", async () => {
    const m = await seeded("queued", false);
    await runAvulso(m.next, { ...RUN, push: true, sendAtIso: AT, confirmoTotal: 5 }, m.deps);
    assert.ok(m.calls.includes("brevo.update"));
  });

  it("sent e in_process: recusa com AvulsoRefusal exit 5, sem PUT nem agenda", async () => {
    for (const status of ["sent", "in_process"]) {
      const m = await seeded(status, false);
      await assert.rejects(
        runAvulso(m.next, { ...RUN, push: true, sendAtIso: AT, confirmoTotal: 5 }, m.deps),
        (e: unknown) => e instanceof AvulsoRefusal && e.code === 5 && new RegExp(status).test(e.message),
        status,
      );
      assert.ok(!m.calls.includes("brevo.update"), `${status}: sem PUT`);
      assert.ok(!m.calls.some((c) => c.startsWith("brevo.schedule:")), `${status}: sem agendar`);
    }
  });

  it("brevoContentAction: suspended escreve, status desconhecido recusa", () => {
    const expected = buildAvulsoBrevoContentUpdate(INPUT);
    assert.equal(brevoContentAction({ status: "suspended" }, expected), "write");
    assert.equal(brevoContentAction({ status: "archive", ...expected }, expected), "refuse");
    assert.equal(brevoContentAction({ status: "banana", ...expected }, expected), "refuse");
    assert.equal(brevoContentAction({ status: "scheduled", ...expected }, expected), "skip");
  });

  it("orçamento: a pior rodada gasta no máximo BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX requisições /emailCampaigns", async () => {
    const m = await seeded("draft", false);
    m.deps.brevoSendTest = async (id, to) => {
      m.calls.push(`brevo.test:${to.join(",")}`);
      void id;
    };
    await runAvulso(m.next, { ...RUN, push: true, teste: true, testeEmail: "e@x.com", sendAtIso: AT, confirmoTotal: 5 }, m.deps);
    const campaignRequests = m.calls.filter((c) => c === "brevo.get" || c === "brevo.update" || c.startsWith("brevo.test:") || c.startsWith("brevo.schedule:")).length;
    assert.equal(campaignRequests, BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX);
  });
});

describe("CLI", () => {
  const files: Record<string, string> = { "corpo.html": "<p>oi</p>" };
  const read = (p: string): string => {
    if (!(p in files)) throw new Error("ENOENT");
    return files[p];
  };
  it("sem --push o pedido sai como dry-run e o público padrão é sem-frios", () => {
    const r = parseAvulsoCli(["--slug", "s", "--assunto", "A", "--preheader", "P", "--corpo", "corpo.html"], read);
    assert.ok(!("error" in r));
    if ("error" in r) return;
    assert.equal(r.push, false);
    assert.equal(r.input.publico, "sem-frios");
  });
  it("recusa público desconhecido, corpo ausente e total não inteiro", () => {
    const base = ["--slug", "s", "--assunto", "A", "--preheader", "P", "--corpo", "corpo.html"];
    assert.ok("error" in parseAvulsoCli([...base, "--publico", "ativos"], read));
    assert.ok("error" in parseAvulsoCli(["--slug", "s", "--assunto", "A", "--preheader", "P", "--corpo", "nao.html"], read));
    assert.ok("error" in parseAvulsoCli([...base, "--confirmo-total", "abc"], read));
  });
});
