/**
 * #17266: a seção "Por quanto tempo guardamos" cita o tipo de aparelho da aula
 * e o prazo do resultado do quiz de nível de IA.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderPrivacyPage } from "../workers/arquivo/src/render-privacy.ts";
import { QUIZ_NIVEL_TTL_SECONDS } from "../scripts/lib/shared/quiz-nivel.ts";

const html = renderPrivacyPage();
const retencao = html.slice(html.indexOf("<h2>Por quanto tempo guardamos</h2>"), html.indexOf("<h2>Seus direitos</h2>"));

describe("#17266: retenção na política de privacidade", () => {
  it("a frase da aula cita o tipo de aparelho", () => {
    assert.ok(retencao.includes("guardamos nome, e-mail, WhatsApp e tipo de aparelho até você pedir a exclusão."));
  });

  it("diz o prazo do quiz, igual ao TTL do KV, e a exclusão antes dele", () => {
    const dias = QUIZ_NIVEL_TTL_SECONDS / 86400;
    assert.ok(
      retencao.includes(
        `O registro das respostas e do resultado do quiz de nível de IA, sem nome nem e-mail, é apagado ${dias} dias depois de gravado, ou antes, no pedido de exclusão, quando dá para ligá-lo ao seu cadastro.`,
      ),
    );
  });

  it("#17269: a cópia no Kit não tem prazo e sai no pedido de exclusão", () => {
    assert.ok(
      retencao.includes(
        "o nível, a autoavaliação e o código do quiz ficam no seu cadastro no Kit, sem prazo, até você pedir a exclusão.",
      ),
    );
    assert.ok(retencao.includes("pode ter ficado no Kit como origem da inscrição e continuar lá depois da exclusão."));
  });

  it("#17269: a coleta da aula cita o resultado do quiz e a autoavaliação", () => {
    const aula = html.split("<li>").find((li) => li.startsWith("<strong>Inscrição na aula gratuita</strong>")) ?? "";
    assert.match(aula, /vão junto o nível, a autoavaliação quando houver e um código/);
  });

  it("#17271: diz que o endereço é limpo antes do pixel, sem negar o que a Meta pode ter recebido", () => {
    assert.match(html, /A página os tira do endereço antes de o pixel da Meta registrar a visita/);
    assert.match(html, /Até dezembro de 2026, o pixel pode ter recebido o endereço com esses dados\./);
  });
});
