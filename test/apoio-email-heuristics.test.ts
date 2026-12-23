/**
 * test/apoio-email-heuristics.test.ts (#4490 causa 3)
 *
 * Regressão pura pra `scripts/lib/apoio-email-heuristics.ts` — nenhuma rede,
 * nenhum I/O. Cobre os 4 casos reais citados na issue #4490 (CARLOS, Renata,
 * Caio, Marina) mais o caso "sem match nenhum" (nunca inventa candidato).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { findEmailMatchCandidates } from "../scripts/lib/apoio-email-heuristics.ts";

describe("findEmailMatchCandidates (#4490 causa 3)", () => {
  it("(a) local-part normalizado sem pontuação — CARLOS", () => {
    const candidates = findEmailMatchCandidates(
      "Carlos",
      ["carlos.prado@online.example.edu"],
      [{ subscriptionId: "sub-1", email: "carlosprado@example.com" }, { subscriptionId: "sub-2", email: "leitor.ficticio@gmail.com" }],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].subscriptionId, "sub-1");
    assert.equal(candidates[0].email, "carlosprado@example.com");
    assert.equal(candidates[0].reason, "local-part");
    assert.match(candidates[0].detail, /local-part normalizado/);
  });

  it("(b) nome do contato aparece no local-part — Renata", () => {
    const candidates = findEmailMatchCandidates(
      "Renata",
      ["alias.oculto.8q@example.com"],
      [{ subscriptionId: "sub-1", email: "renataandradecontato@example.com" }],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].email, "renataandradecontato@example.com");
    assert.equal(candidates[0].reason, "name-in-local-part");
    assert.match(candidates[0].detail, /nome do contato aparece no local-part/);
  });

  it("(c) domínio próprio similar ao nome do contato — Caio", () => {
    const candidates = findEmailMatchCandidates(
      "Caio Rocha",
      ["santos.rocha.h@example.com"],
      [{ subscriptionId: "sub-1", email: "news@caiorocha.example" }],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].email, "news@caiorocha.example");
    assert.equal(candidates[0].reason, "own-domain");
    assert.match(candidates[0].detail, /domínio.*parece pessoal/);
  });

  it("(c) domínio público comum (gmail) NUNCA conta como 'domínio próprio', mesmo com nome parecido", () => {
    const candidates = findEmailMatchCandidates("Ana", ["outroemail@x.com"], [
      { subscriptionId: "sub-1", email: "ana@gmail.com" },
    ]);
    // "ana" é curto (<4) então nem heurística (b)/(c) tentam de qualquer
    // forma — cenário reforça que provedores comuns não geram falso positivo
    // por domínio.
    assert.deepEqual(candidates, []);
  });

  it("(d) local-part parecido (typo/variação) com e-mail já conhecido — Marina", () => {
    const candidates = findEmailMatchCandidates(
      "Marina",
      ["mcardoso@example.com"],
      [{ subscriptionId: "sub-1", email: "macardoso@example.net" }],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].email, "macardoso@example.net");
    assert.equal(candidates[0].reason, "typo-variant");
    assert.match(candidates[0].detail, /parecido com mcardoso@example\.com/);
  });

  it("sem match nenhum — nunca inventa candidato", () => {
    const candidates = findEmailMatchCandidates(
      "Zeca",
      ["zeca@example.com"],
      [
        { subscriptionId: "sub-1", email: "completamentediferente@outrodominio.com" },
        { subscriptionId: "sub-2", email: "maria@gmail.com" },
      ],
    );
    assert.deepEqual(candidates, []);
  });

  it("nunca duplica o mesmo assinante mesmo se batesse em mais de uma heurística", () => {
    // "carlos.sarno" bate (a) local-part normalizado E teoricamente poderia
    // bater (b)/(d) — só 1 entrada deve sair pra este subscriptionId.
    const candidates = findEmailMatchCandidates(
      "Carlos Prado",
      ["carlos.prado@online.example.edu"],
      [{ subscriptionId: "sub-1", email: "carlosprado@example.com" }],
    );
    assert.equal(candidates.length, 1);
  });

  it("(c) #16211: subdomínio 'mail' não é comparado com o nome do contato", () => {
    const candidates = findEmailMatchCandidates("Caio", ["contato.conhecido@example.com"], [
      { subscriptionId: "sub-1", email: "robo-77@mail.agentexpto.com" },
      { subscriptionId: "sub-2", email: "robo-78@mail.agentexpto.com.br" },
    ]);
    assert.deepEqual(candidates, []);
  });

  it("(c) #16211: domínio pessoal segue sugerido, com e sem subdomínio e sob sufixo composto", () => {
    for (const email of [
      "x@fulanil.com",
      "x@mail.fulanil.com",
      "x@fulanil.com.br",
      "x@mail.fulanil.com.br",
      "x@fulanil.adv.br",
      "x@mail.fulanil.eng.br",
    ]) {
      const candidates = findEmailMatchCandidates("Fulanil", ["contato.conhecido@example.com"], [
        { subscriptionId: "sub-1", email },
      ]);
      assert.deepEqual(
        candidates.map((c) => [c.email, c.reason]),
        [[email, "own-domain"]],
      );
    }
  });

  it("(c) #16211: subdomínio de provedor público não vira domínio próprio", () => {
    const candidates = findEmailMatchCandidates("Gmaill", ["contato.conhecido@example.com"], [
      { subscriptionId: "sub-1", email: "x@corp.gmail.com" },
    ]);
    assert.deepEqual(candidates, []);
  });

  it("lista vazia de subscriptions -> nenhum candidato", () => {
    assert.deepEqual(findEmailMatchCandidates("Qualquer", ["a@x.com"], []), []);
  });
});

describe("domínio próprio sob sufixo composto (#16223)", () => {
  for (const domain of ["fulanil.ia.br", "fulanil.adm.br", "fulanil.psi.br", "fulanil.com.pt"]) {
    it(`sugere x@${domain} para o contato Fulanil`, () => {
      const candidates = findEmailMatchCandidates(
        "Fulanil",
        ["outro@gmail.com"],
        [{ subscriptionId: "sub-1", email: `x@${domain}` }],
      );
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].reason, "own-domain");
    });
  }
});
