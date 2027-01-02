import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { votoPorPessoa } from "../scripts/lib/pergunta-frequencia-resultado.ts";
import {
  FREQUENCIA_KIT_FIELD as F,
  gravarEConferir,
  planejarGravacao,
} from "../scripts/pergunta-frequencia-gravar-kit.ts";

const semEsquecidos = () => ({ isForgotten: () => false }) as never;
const votos = votoPorPessoa([
  { edition: "261224", sent: [], opens: [], votes: { "todo-dia": ["a@x.com", "b@x.com"], "os-dois": ["c@x.com"] } },
  { edition: "261228", sent: [], opens: [], votes: { "uma-vez-por-semana": ["A@x.com"], "todo-dia": ["c@x.com"], "os-dois": ["c@x.com"] } },
]);
// Formato: https://developers.kit.com/api-reference/subscribers/get-a-subscriber
const assinantes = [
  { id: 1, email_address: "a@x.com", fields: { [F]: null } },
  { id: 3, email_address: "c@x.com", fields: { [F]: "os-dois" } },
];

describe("gravação do voto de frequência no Kit (#16510)", () => {
  it("vale a edição mais recente, indefinido é limpo e apagado do Kit é contado", () => {
    const p = planejarGravacao(votos, assinantes, semEsquecidos);
    assert.deepEqual(p.votantes, [{ id: 1, valor: "uma-vez-por-semana" }]);
    assert.deepEqual(p.limpar, [3]);
    assert.equal(p.foraDoKit["todo-dia"], 1);
    assert.equal(p.sobras, 0);
  });

  it("confere pela releitura: PATCH que não pega vira divergência", async () => {
    const plano = planejarGravacao(votos, [...assinantes, { id: 2, email_address: "b@x.com", fields: { [F]: null } }], semEsquecidos);
    const kit = new Map<number, string>([[3, "os-dois"]]);
    const ler = async (id: number) => kit.get(id) ?? "";
    const ok = await gravarEConferir(plano, { patch: async (id, v) => void kit.set(id, v), ler });
    assert.equal(ok.confere, true);
    assert.equal(ok.conferido["uma-vez-por-semana"], 1);
    kit.clear();
    kit.set(3, "os-dois");
    const falha = await gravarEConferir(plano, { patch: async () => {}, ler });
    assert.equal(falha.confere, false);
    assert.equal(falha.divergentes, 3);
  });

  it("não confere com votante fora do Kit ou campo sobrando; nova rodada não regrava", async () => {
    const plano = planejarGravacao(
      votos,
      [
        { id: 1, email_address: "a@x.com", fields: { [F]: "uma-vez-por-semana" } },
        { id: 9, email_address: "z@x.com", fields: { [F]: "os-dois" } },
      ],
      semEsquecidos,
    );
    assert.deepEqual(plano.votantes, [{ id: 1, valor: "uma-vez-por-semana" }]);
    assert.equal(plano.sobras, 1);
    const r = await gravarEConferir(plano, {
      patch: async () => assert.fail("não devia gravar"),
      ler: async () => "uma-vez-por-semana",
    });
    assert.equal(r.divergentes, 0);
    assert.equal(r.confere, false);
  });

  // `fields` defasado na listagem: #6425, docstring de listAllKitSubscribers (scripts/lib/kit-subscribers.ts).
  it("indefinido vazio na listagem e preenchido na leitura por ID é limpo (#18224)", async () => {
    const plano = planejarGravacao(votos, [{ id: 3, email_address: "c@x.com", fields: { [F]: null } }], semEsquecidos);
    assert.deepEqual(plano.limpar, [3]);
    const kit = new Map<number, string>([[3, "todo-dia"]]);
    const ler = async (id: number) => kit.get(id) ?? "";
    const r = await gravarEConferir(plano, { patch: async (id, v) => void kit.set(id, v), ler });
    assert.equal(kit.get(3), "");
    assert.equal(r.limpos, 1);
    assert.equal(r.divergentes, 0);
    kit.set(3, "todo-dia");
    const falha = await gravarEConferir(plano, { patch: async () => {}, ler });
    assert.equal(falha.divergentes, 1);
    assert.equal(falha.confere, false);
  });

  it("votante com a listagem defasada e outro valor na leitura por ID recebe PATCH (#18233)", async () => {
    const plano = planejarGravacao(votos, [{ id: 1, email_address: "a@x.com", fields: { [F]: "uma-vez-por-semana" } }], semEsquecidos);
    const kit = new Map<number, string>([[1, "todo-dia"]]);
    const r = await gravarEConferir(plano, {
      patch: async (id, v) => void kit.set(id, v),
      ler: async (id) => kit.get(id) ?? "",
    });
    assert.equal(kit.get(1), "uma-vez-por-semana");
    assert.equal(r.gravados, 1);
    assert.equal(r.divergentes, 0);
  });

  it("indefinido já vazio na leitura por ID não recebe PATCH (#18224)", async () => {
    const plano = planejarGravacao(votos, [{ id: 3, email_address: "c@x.com", fields: { [F]: "os-dois" } }], semEsquecidos);
    const r = await gravarEConferir(plano, { patch: async () => assert.fail("não devia gravar"), ler: async () => "" });
    assert.equal(r.limpos, 0);
    assert.equal(r.divergentes, 0);
  });
});
