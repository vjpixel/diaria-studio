/**
 * #16067 item 3: apoiador sem assinante ativo ganha como SUGESTÃO o assinante
 * da mesma caixa com `+`. Nunca vira mutação, e o endereço completo não entra
 * no alarme (nem no e-mail, nem na issue pública).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findEmailMatchCandidates } from "../scripts/lib/apoio-email-heuristics.ts";
import { diffApoioTags, type DesiredApoioLevel } from "../scripts/lib/apoio-nivel-sync.ts";
import { buildNotSubscribedAlarmEmail, summarizeNotSubscribed } from "../scripts/lib/apoios-diff-alarm.ts";
import { toNotSubscribedFinding } from "../scripts/apoios-diff-alarm.ts";

const sub = (subscriptionId: string, email: string) => ({ subscriptionId, email });
const noForget = () => ({ size: 0, isForgotten: () => false, tokenFor: () => "lgpd:?" });
// Sufixo longo e nome sem relação: nenhuma das heurísticas antigas casa.
const KNOWN = "leitorx@example.com";
const PLUS = "leitorx+boletins-diarios@example.com";

describe("findEmailMatchCandidates: mesma caixa com + (#16067)", () => {
  for (const [label, known, other] of [
    ["assinante com +", KNOWN, PLUS],
    ["apoia.se com +", PLUS, KNOWN],
    ["sufixos diferentes", "leitorx+apoio@example.com", PLUS],
  ]) {
    it(label, () => {
      const found = findEmailMatchCandidates("Fulana", [known], [sub("1", other)]);
      assert.deepEqual(found.map((c) => [c.subscriptionId, c.reason]), [["1", "plus-alias"]]);
    });
  }

  it("outro domínio ou outra parte antes do + não é a mesma caixa", () => {
    const found = findEmailMatchCandidates("Fulana", [KNOWN], [
      sub("1", "leitorx+boletins-diarios@example.org"),
      sub("2", "outrapessoa+leitorx@example.com"),
    ]);
    assert.equal(found.filter((c) => c.reason === "plus-alias").length, 0);
  });

  it("a sugestão por + vem antes dos candidatos mais fracos", () => {
    const found = findEmailMatchCandidates("Fulana", [KNOWN], [sub("1", "fulana@example.com"), sub("2", PLUS)]);
    assert.deepEqual(found.map((c) => c.reason), ["plus-alias", "name-in-local-part"]);
  });
});

describe("relatório e alarme (#16067)", () => {
  const desired: DesiredApoioLevel[] = [
    { contactId: "c1", contactName: "Fulana", emails: [KNOWN], level: "mantenedor", unresolved: false },
  ];
  const diff = () => diffApoioTags(desired, [{ subscriptionId: "77", email: PLUS, apoioNivel: "" }], [], noForget);

  it("só sugere: nenhuma mutação sai do candidato", () => {
    const d = diff();
    assert.deepEqual([d.toApply, d.toRemove, d.unchanged], [[], [], []]);
    assert.equal(d.notSubscribed[0].candidates[0].reason, "plus-alias");
  });

  it("e-mail do alarme cita o assinante por id e endereço mascarado", () => {
    const { body } = buildNotSubscribedAlarmEmail(summarizeNotSubscribed(diff().notSubscribed));
    assert.match(body, /sugestão .*"\+".*assinante Kit 77 \(l\*\*\*@example\.com\)/);
    assert.ok(!body.includes(PLUS) && !body.includes(KNOWN));
  });

  it("sugestão que aparece depois muda a assinatura, não a chave da issue", () => {
    const entries = summarizeNotSubscribed(diff().notSubscribed);
    const before = toNotSubscribedFinding(entries.map((e) => ({ ...e, plusAlias: [] })));
    const after = toNotSubscribedFinding(entries);
    assert.equal(before.contentSignature, undefined);
    assert.match(after.contentSignature ?? "", /^[0-9a-f]{64}$/);
    assert.equal(after.fingerprint, before.fingerprint);
    assert.ok(!after.body.includes(after.contentSignature!));
  });

  it("issue pública só conta a sugestão, sem endereço nem domínio", () => {
    const { body } = toNotSubscribedFinding(summarizeNotSubscribed(diff().notSubscribed));
    assert.match(body, /1 na mesma caixa com "\+"/);
    assert.ok(!body.includes("@") && !body.includes("example.com"));
  });
});
