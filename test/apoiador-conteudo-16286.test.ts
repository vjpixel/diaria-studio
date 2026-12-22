/**
 * test/apoiador-conteudo-16286.test.ts (#16286)
 *
 * Conteúdo da página do apoiador conferido com tokens reais em 22/12/2026:
 * retrospectivas no ar fora da lista, caneca que se contradizia, seção vazia na
 * Comunidade, dois nomes para a mesma recompensa e "0 meses de Hora Prática".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  APOIADOR_BENEFICIOS,
  APOIADOR_NIVEIS_ORDEM,
  arquivoDoBeneficio,
  beneficiosDoNivel,
  manualDeBolsoRotulo,
} from "../scripts/lib/shared/apoiador-beneficios.ts";
import { CANECA_MESES, nucleoContagem } from "../scripts/lib/shared/apoiador-meses.ts";
import { APOIO_EMAIL_KIND_INFO, type ApoioEmailKind } from "../scripts/lib/shared/apoio-preferencias.ts";
import {
  MANUAL_DE_BOLSO_PUBLICADOS,
  MANUAL_DE_BOLSO_TITULOS,
  avisoManualForaDaLista,
} from "../scripts/lib/shared/manual-de-bolso.ts";
import {
  RETROSPECTIVAS_PUBLICADAS,
  avisoRetrospectivaForaDaLista,
} from "../scripts/lib/shared/retrospectiva-index.ts";
import { verifyRetrospectivaPage } from "../scripts/verify-retrospectiva-page.ts";
import { renderApoiadorPage, renderContagem, renderSecaoBonus } from "../workers/apoiador/src/pagina.ts";

const pagina = (nivel: (typeof APOIADOR_NIVEIS_ORDEM)[number], kinds: readonly ApoioEmailKind[] = ["diaria"]) =>
  renderApoiadorPage({
    emailMascarado: "le***@x.com",
    nivel,
    token: "a".repeat(32),
    tokenConteudo: "b".repeat(32),
    optouts: [],
    kinds,
    salvo: false,
  });

describe("#16286 — retrospectivas publicadas", () => {
  it("setembro, outubro e novembro de 2026 estão na lista, do mais recente para o mais antigo", () => {
    for (const p of ["2609", "2610", "2611"]) assert.ok(RETROSPECTIVAS_PUBLICADAS.includes(p), p);
    const mensais = RETROSPECTIVAS_PUBLICADAS.filter((p) => /^\d{4}$/.test(p) && !p.startsWith("20"));
    assert.deepEqual(mensais, [...mensais].sort().reverse());
  });

  it("a página do apoiador lista todas as mensais publicadas", () => {
    const html = pagina("apoiador");
    for (const p of RETROSPECTIVAS_PUBLICADAS.filter((x) => /^\d{4}$/.test(x) && !x.startsWith("20"))) {
      assert.ok(html.includes(`https://retrospectiva.diar.ia.br/${p}?t=`), p);
    }
  });

  it("mês no ar fora da lista vira aviso no verify; na lista ou fora do ar, não", async () => {
    const no = (status: number) =>
      (async () => new Response('<div id="retrospectiva-paywall">', { status })) as unknown as typeof fetch;
    const readKv = async () => "<html>completo</html>";
    const fora = await verifyRetrospectivaPage("9901-02", { fetchImpl: no(200), readKv });
    assert.equal(fora.verdict, "live", "o aviso não bloqueia");
    assert.ok(fora.warnings.some((w) => w.includes("RETROSPECTIVAS_PUBLICADAS")));
    const dentro = await verifyRetrospectivaPage("2611-12", { fetchImpl: no(200), readKv });
    assert.deepEqual(dentro.warnings, []);
    const caida = await verifyRetrospectivaPage("9901-02", { fetchImpl: no(500), readKv });
    assert.deepEqual(caida.warnings, []);
    const seco = (async () => new Response("<p>paywall</p>", { status: 200 })) as unknown as typeof fetch;
    const semTrecho = await verifyRetrospectivaPage("9901-02", { fetchImpl: seco, readKv });
    assert.equal(semTrecho.verdict, "live");
    assert.ok(!semTrecho.warnings.some((w) => w.includes("RETROSPECTIVAS_PUBLICADAS")), "sem trecho não entra na lista");
    assert.equal(avisoRetrospectivaForaDaLista("2611"), null);
  });
});

describe("#16286 — Manual de Bolso com o tema", () => {
  it("todo guia publicado tem título, e o link mostra título e mês", () => {
    for (const aamm of MANUAL_DE_BOLSO_PUBLICADOS) assert.ok(MANUAL_DE_BOLSO_TITULOS[aamm]?.trim(), aamm);
    const rotulos = arquivoDoBeneficio("manual-de-bolso", "tok").map((l) => l.rotulo);
    assert.ok(rotulos.includes("As 6 partes de um bom prompt (dezembro de 2026)"));
    assert.equal(manualDeBolsoRotulo("2701", {}), "Manual de Bolso de janeiro de 2027");
  });

  it("guia fora da lista ou sem título vira aviso", () => {
    assert.equal(avisoManualForaDaLista("2612"), null);
    assert.match(avisoManualForaDaLista("2701", ["2612"], {})!, /PUBLICADOS e MANUAL_DE_BOLSO_TITULOS/);
    assert.match(avisoManualForaDaLista("2701", ["2701"], {})!, /falta em MANUAL_DE_BOLSO_TITULOS/);
  });
});

describe("#16286 — bônus por nível na página", () => {
  it("nenhum nível tem a seção 'O que você tem' vazia", () => {
    for (const n of APOIADOR_NIVEIS_ORDEM) {
      assert.ok(beneficiosDoNivel(n).length > 0, n);
      assert.match(pagina(n), /<h2>O que você tem<\/h2>\s*<div class="bonus">/, n);
    }
    assert.match(pagina("amigo"), /Nome na lista de quem apoia/);
    assert.match(pagina("amigo"), /Desconto em cursos e aulas da diar\.ia\.br/);
  });

  it("sem bônus não sai o título da seção", () => {
    assert.equal(renderSecaoBonus(""), "");
    assert.match(renderSecaoBonus("<p>x</p>"), /O que você tem/);
  });

  it("o aviso sobre o descadastro vem antes do botão de salvar", () => {
    for (const html of [pagina("amigo"), pagina("apoiador", ["retrospectiva"])]) {
      const aviso = html.indexOf("Seu apoio continua igual");
      assert.ok(aviso > 0 && aviso < html.indexOf("Salvar escolhas"));
    }
  });

  it("a Sala do Núcleo aparece só para o Núcleo", () => {
    assert.match(pagina("patrono"), /<strong>Sala do Núcleo<\/strong>/);
    assert.doesNotMatch(pagina("apoiador"), /Sala do Núcleo/);
  });

  it("bônus e e-mail da mesma recompensa têm o mesmo nome", () => {
    for (const b of APOIADOR_BENEFICIOS) {
      if (b.kind) assert.equal(b.titulo, APOIO_EMAIL_KIND_INFO[b.kind].label, b.id);
    }
  });
});

describe("#16286 — caneca e Hora Prática", () => {
  it("a descrição da caneca diz a regra dos meses", () => {
    const caneca = APOIADOR_BENEFICIOS.find((b) => b.id === "caneca")!;
    assert.match(caneca.descricao, new RegExp(`${CANECA_MESES} meses`));
    assert.doesNotMatch(caneca.descricao, /mês em que você entra/);
  });

  it("no mês de entrada não sai '0 meses'; depois sai a contagem", () => {
    const zero = nucleoContagem("2026-12-01", "2026-12-22");
    assert.match(renderContagem("hora-pratica", zero), /desde 01\/12\/2026\.</);
    assert.match(renderContagem("caneca", zero), />Você completa os 6 meses em 01\/06\/2027\.</);
    assert.doesNotMatch(renderContagem("hora-pratica", zero) + renderContagem("caneca", zero), /\b0 (de|meses)/);
    const dois = nucleoContagem("2026-12-01", "2027-02-02");
    assert.match(renderContagem("hora-pratica", dois), /: 2 meses de Hora Prática\./);
    assert.match(renderContagem("caneca", dois), /2 de 6 meses\. Você completa/);
  });
});
