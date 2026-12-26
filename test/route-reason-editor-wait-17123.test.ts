/**
 * #17123: issue agendada que só esperava resposta do editor sumia do
 * /diaria-desbloqueia. O roteamento recusa esse caso em `agendada`; em
 * `develop` ela entra na bateria de perguntas, e a agendada por data segue fora.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectNonDateReason } from "../scripts/lib/route-reason-guard.ts";
import { classifyDesbloqueioCandidate } from "../scripts/lib/desbloqueia-scan.ts";

const issue = (labels: string[], body: string) => ({
  number: 1,
  title: "t",
  labels,
  body,
  state: "open",
  updatedAt: "2026-12-26T00:00:00Z",
  comments: [],
  commentsFetchError: null,
  dependencyState: null,
  now: new Date("2026-12-26T12:00:00Z"),
});

describe("#17123: espera por resposta do editor não é agendada", () => {
  it("recusa as razões que esperam o editor", () => {
    for (const reason of [
      // Razões reais da #17030 e da #17031.
      "correção do watchdog mergeada (#17066); cota do ChatGPT Plus volta em 26/12 19:10 BRT; fallback em outra conta é decisão do editor",
      "falso positivo corrigido (#17066); falta o editor confirmar se a GOOGLE_API_KEY do Hermes é free tier",
      "aguardando resposta do editor sobre o provider",
      "depende do editor escolher o preço",
      "esperando o editor decidir até 28/12",
      "decisão do editor pendente",
    ]) {
      assert.equal(detectNonDateReason(reason)?.category, "resposta-do-editor", reason);
    }
  });

  it("espera por data ou medição segue aceita", () => {
    for (const reason of [
      "aguardando a próxima execução da task, em 28/12",
      "medir o CTR depois de 2 semanas de dados",
      "por decisão do editor, reavaliar em 2027-01-05",
      "o editor decidiu retomar em 05/01",
      "aguardando a data que o editor escolheu: 05/01",
    ]) {
      assert.equal(detectNonDateReason(reason), null, reason);
    }
  });

  it("em develop a pergunta entra na bateria; agendada por data fica fora", () => {
    assert.equal(classifyDesbloqueioCandidate(issue(["develop-track"], ""))?.status, "precisa-pergunta");
    assert.equal(classifyDesbloqueioCandidate(issue([], "<!-- aguardando-ate: 2026-12-28 -->")), null);
  });
});
