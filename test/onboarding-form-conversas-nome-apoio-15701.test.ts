/**
 * #15701 — `onboarding-form-conversas.ts` mostra o nome (`first_name` do Kit,
 * vazio na falta, nunca adivinhado pelo e-mail) e se a pessoa é apoiadora
 * ativa, resolvido por `contacts.jsonl` (todos os e-mails do contato) contra o
 * retrato do mês. Tudo com fakes injetados: nenhuma chamada ao Kit nem leitura
 * de dado real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FORM_CONVERSA_SIM, type FormResponse } from "../scripts/lib/onboarding-form-contract.ts";
import { conversaRows, enrichConversaRows, renderConversaTable, resolveApoio } from "../scripts/onboarding-form-conversas.ts";

const R = (email: string, at: string): FormResponse => ({ email, submitted_at: at, answers: { conversa: FORM_CONVERSA_SIM } });
const month = { "apoio@outro.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 25 }, "parou@x.com": { isBacker: true, isPaidThisMonth: false } };
const contacts = [{ emails: ["form@x.com", "apoio@outro.com"] }];

describe("#15701 resolveApoio", () => {
  it("acha o apoiador que paga com outro e-mail do mesmo contato", () => {
    assert.deepEqual(resolveApoio("Form@x.com", contacts, month), { apoiador_ativo: true, apoio_valor: 25, apoio_email: "apoio@outro.com" });
  });
  it("só pelo e-mail do formulário daria 'não' (o erro que a issue relata)", () => {
    assert.equal(resolveApoio("form@x.com", [], month).apoiador_ativo, false);
  });
  it("e-mail do formulário que paga direto não traz apoio_email", () => {
    assert.deepEqual(resolveApoio("apoio@outro.com", [], month), { apoiador_ativo: true, apoio_valor: 25, apoio_email: "" });
  });
  it("sem retrato do mês é desconhecido, não 'não'", () => {
    assert.equal(resolveApoio("form@x.com", contacts, null).apoiador_ativo, null);
  });
  it("e-mail que não paga: false", () => {
    assert.equal(resolveApoio("parou@x.com", contacts, month).apoiador_ativo, false);
  });
});

describe("#15701 enrichConversaRows", () => {
  const rows = conversaRows([R("form@x.com", "2026-12-02T00:00:00Z"), R("semnome@x.com", "2026-12-01T00:00:00Z"), R("erro@x.com", "2026-11-30T00:00:00Z")]);
  const kitFirstName = async (e: string) => {
    if (e === "form@x.com") return "Ana";
    if (e === "erro@x.com") throw new Error("kit fora");
    return null;
  };

  it("nome do Kit com a fonte; vazio na falta ou no erro; nunca do endereço", async () => {
    const out = await enrichConversaRows(rows, { kitFirstName, contacts, monthStatuses: month });
    const by = Object.fromEntries(out.map((r) => [r.email, r]));
    assert.equal(by["form@x.com"].nome, "Ana");
    assert.equal(by["form@x.com"].nome_fonte, "Kit");
    assert.equal(by["semnome@x.com"].nome, "");
    assert.equal(by["semnome@x.com"].nome_fonte, "");
    assert.equal(by["erro@x.com"].nome, "");
  });

  it("sem Kit configurado o nome fica vazio", async () => {
    const out = await enrichConversaRows(rows, { contacts, monthStatuses: month });
    assert.ok(out.every((r) => r.nome === ""));
  });

  it("--json traz os dois campos e a tabela mostra nome (fonte) e valor pago", async () => {
    const out = await enrichConversaRows(rows, { kitFirstName, contacts, monthStatuses: month });
    const j = JSON.parse(JSON.stringify(out))[0];
    assert.equal(j.nome, "Ana");
    assert.equal(j.apoiador_ativo, true);
    assert.equal(j.apoio_valor, 25);
    const txt = renderConversaTable(out);
    assert.match(txt, /nome:\s+Ana \(Kit\)/);
    assert.match(txt, /apoiador:\s+sim R\$ 25 \(pelo e-mail apoio@outro\.com\)/);
  });
});
