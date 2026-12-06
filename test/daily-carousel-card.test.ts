/**
 * daily-carousel-card.test.ts (#6005 Parte B)
 *
 * Cobre o miolo PURE de `scripts/lib/daily-carousel-card.ts`:
 *   - splitIntoParagraphCards: 1:1 no caso comum, resiliente a desvio.
 *   - buildCarouselSlideTexts: 3 parágrafos + CTA, kicker de posição.
 *   - resolveCarouselImageUrls: tudo-ou-nada (qualquer slide ausente -> null).
 *
 * `renderCarouselSlides` (chama sharp de verdade via `renderFlatCard`) não é
 * exercitado aqui — mesma disciplina de `weekly-flat-card.test.ts`, que só
 * testa o SVG puro (`buildFlatCardSvg`) e o cache, nunca o render real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  splitIntoParagraphCards,
  splitParagraphIntoTwoBlocks,
  buildCarouselSlideTexts,
  carouselSlideFilename,
  carouselImageKeys,
  resolveCarouselImageUrls,
  CAROUSEL_SLIDE_SLOTS,
  findOverflowingCarouselSlides,
  DAILY_CAROUSEL_LAYOUT,
  DAILY_CAROUSEL_BODY_SIZE,
  DAILY_CAROUSEL_HANDLE,
  DAILY_CAROUSEL_MICRO_CTA,
  DAILY_CAROUSEL_CTA_KICKER,
  DAILY_CAROUSEL_CTA_TITLE,
  hashCarouselSlideTexts,
  MIN_CAROUSEL_BLOCK_CHARS,
} from "../scripts/lib/daily-carousel-card.ts";
import { measureFlatCardBody, buildFlatCardSvg } from "../scripts/lib/weekly-flat-card.ts";
import { createHash } from "node:crypto";
import { INSTAGRAM_CTA_LINE } from "../scripts/lib/social-cta-lines.ts";
import { COLORS } from "../scripts/lib/shared/design-tokens.ts";

describe("splitIntoParagraphCards (pure)", () => {
  it("caso comum: exatamente 3 parágrafos (separados por linha em branco) -> passthrough 1:1", () => {
    const body = "Primeiro parágrafo aqui.\n\nSegundo parágrafo aqui.\n\nTerceiro parágrafo aqui.";
    const result = splitIntoParagraphCards(body, 3);
    assert.deepEqual(result, ["Primeiro parágrafo aqui.", "Segundo parágrafo aqui.", "Terceiro parágrafo aqui."]);
  });

  it("normaliza espaços internos (quebras de linha simples dentro de um parágrafo viram espaço)", () => {
    const body = "Linha 1\nLinha 2 do mesmo parágrafo.\n\nSegundo.\n\nTerceiro.";
    const result = splitIntoParagraphCards(body, 3);
    assert.equal(result[0], "Linha 1 Linha 2 do mesmo parágrafo.");
  });

  it("MAIS parágrafos que o alvo: mantém os primeiros N-1, funde o resto no último (nunca descarta conteúdo)", () => {
    const body = "Um.\n\nDois.\n\nTrês.\n\nQuatro.";
    const result = splitIntoParagraphCards(body, 3);
    assert.equal(result.length, 3);
    assert.deepEqual(result.slice(0, 2), ["Um.", "Dois."]);
    assert.equal(result[2], "Três. Quatro.");
  });

  it("MENOS parágrafos que o alvo: divide o mais longo em sentenças até atingir o alvo", () => {
    const body = "Curto.\n\nEste é um parágrafo bem mais longo. Tem duas frases claras. Devia dar pra dividir.";
    const result = splitIntoParagraphCards(body, 3);
    assert.equal(result.length, 3);
    assert.equal(result[0], "Curto.");
  });

  it("texto de 1 frase só (não dá pra dividir mais): retorna menos que o alvo, nunca lança", () => {
    const body = "Uma frase única sem mais nada.";
    const result = splitIntoParagraphCards(body, 3);
    assert.ok(result.length >= 1 && result.length < 3);
  });

  it("corpo vazio -> array vazio", () => {
    assert.deepEqual(splitIntoParagraphCards("", 3), []);
  });
});

describe("buildCarouselSlideTexts (pure)", () => {
  it("#14841: CTA final faz UM pedido só (assinar), com o motivo e o @ em negrito; sem 'link da bio', 'Segue' nem 'Salve'", () => {
    const { cta } = buildCarouselSlideTexts("Um.\n\nDois.\n\nTrês.");
    assert.equal(cta.kicker, "Newsletter grátis");
    assert.match(cta.title, /todo dia útil/);
    assert.match(cta.title, /5 minutos de leitura/);
    assert.match(cta.title, /Assine pelo link no perfil \*\*@diar\.ia\.br\*\*/);
    assert.doesNotMatch(cta.title, /link da bio|Segue|[Ss]alve/);
    assert.equal((cta.title.match(/\*\*[^*]+\*\*/g) ?? []).length, 1, "um trecho em negrito só");
    // o texto padrão cabe no card de 62px (invariante carousel-text-overflow)
    assert.deepEqual(findOverflowingCarouselSlides("Um.\n\nDois.\n\nTrês."), []);
  });

  it("#14841: override de teste do CTA (#8681) ainda vence e passa pela quebra em 2 blocos", () => {
    const t = "Primeira frase do teste com algum tamanho. Segunda frase do teste com tamanho.";
    const { cta } = buildCarouselSlideTexts("Um.\n\nDois.\n\nTrês.", { title: t });
    assert.equal(cta.title, splitParagraphIntoTwoBlocks(t));
  });

  it("produz p1/p2/p3 (kicker de posição) + cta (DAILY_CAROUSEL_CTA_TITLE, #14841)", () => {
    // Parágrafos curtos demais pra ter ponto de corte viável (#6136 item 2)
    // -> splitParagraphIntoTwoBlocks devolve o texto inalterado, título
    // continua um match exato.
    const genericText = "Um.\n\nDois.\n\nTrês.\n\n#InteligenciaArtificial #Agentes";
    const texts = buildCarouselSlideTexts(genericText);
    assert.equal(texts.p1.title, "Um.");
    assert.equal(texts.p2.title, "Dois.");
    assert.equal(texts.p3.title, "Três.");
    assert.equal(texts.p1.kicker, "01 / 03");
    assert.equal(texts.p3.kicker, "03 / 03");
    // #14841: o card final tem corpo próprio, já com a quebra explícita
    // (motivo + pedido); a legenda segue com INSTAGRAM_CTA_LINE.
    assert.equal(texts.cta.title, DAILY_CAROUSEL_CTA_TITLE);
    assert.match(texts.cta.title, /\n\n/, "CTA em 2 blocos: motivo e pedido");
    assert.notEqual(texts.cta.title, splitParagraphIntoTwoBlocks(INSTAGRAM_CTA_LINE));
    for (const slot of CAROUSEL_SLIDE_SLOTS) assert.equal(texts[slot].footer, "diar.ia.br");
  });

  it("#6086 item a/b: p1/p2/p3 carregam handle + micro-CTA; o CTA final NÃO (seria redundante lá)", () => {
    const genericText = "Um.\n\nDois.\n\nTrês.\n\n#InteligenciaArtificial";
    const texts = buildCarouselSlideTexts(genericText);
    for (const slot of ["p1", "p2", "p3"] as const) {
      assert.equal(texts[slot].handle, DAILY_CAROUSEL_HANDLE);
      assert.equal(texts[slot].microCta, DAILY_CAROUSEL_MICRO_CTA);
    }
    assert.equal(texts.cta.handle, undefined);
    assert.equal(texts.cta.microCta, undefined);
  });

  it("#6136 item 1: p1/p2/p3 pedem rodapé compacto (só handle); o CTA final NÃO (não tem handle pra compactar)", () => {
    const genericText = "Um.\n\nDois.\n\nTrês.\n\n#InteligenciaArtificial";
    const texts = buildCarouselSlideTexts(genericText);
    for (const slot of ["p1", "p2", "p3"] as const) assert.equal(texts[slot].compactHandle, true);
    assert.equal(texts.cta.compactHandle, undefined);
  });

  it("#14841: kicker do CTA final é 'Newsletter grátis' (o pedido de assinatura foi para o corpo)", () => {
    const genericText = "Um.\n\nDois.\n\nTrês.\n\n#InteligenciaArtificial";
    const texts = buildCarouselSlideTexts(genericText);
    assert.equal(texts.cta.kicker, DAILY_CAROUSEL_CTA_KICKER);
  });

  it("remove o bloco de hashtags antes de dividir em parágrafos (splitBodyAndTags)", () => {
    const genericText = "Um.\n\nDois.\n\nTrês.\n\n#Tag1 #Tag2 #Tag3";
    const texts = buildCarouselSlideTexts(genericText);
    for (const slot of ["p1", "p2", "p3"] as const) {
      assert.doesNotMatch(texts[slot].title, /#Tag/);
    }
  });

  it("#6136 item 2: parágrafo com fronteira de sentença viável sai quebrado em 2 blocos (\\n\\n)", () => {
    const longo =
      "Primeira frase do parágrafo, com informação relevante pro leitor. Segunda frase fecha a ideia com mais contexto.";
    const genericText = `${longo}\n\nDois.\n\nTrês.\n\n#Tag`;
    const texts = buildCarouselSlideTexts(genericText);
    assert.match(texts.p1.title, /\n\n/);
  });
});

describe("splitParagraphIntoTwoBlocks (pure, #6136 item 2)", () => {
  it("texto curto demais (sem fronteira de sentença nem de palavra) volta inalterado", () => {
    assert.equal(splitParagraphIntoTwoBlocks("Um."), "Um.");
    assert.equal(splitParagraphIntoTwoBlocks(""), "");
  });

  it("2 frases -> quebra na fronteira de sentença mais próxima do meio", () => {
    const texto = "Primeira frase aqui. Segunda frase fecha o parágrafo com mais contexto.";
    const result = splitParagraphIntoTwoBlocks(texto);
    const [first, second] = result.split("\n\n");
    assert.equal(`${first} ${second}`.replace(/\s+/g, " "), texto);
    assert.ok(first.endsWith("."), "1º bloco deveria terminar em fronteira de sentença");
  });

  it("1 frase só sem vírgula -> NÃO divide (#7253, era o bug: caía pra fronteira de PALAVRA arbitrária)", () => {
    const texto = "Uma frase unica mas bem mais longa sem ponto final nenhum no meio dela toda";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result, texto, "sem fronteira de sentença, o bloco deve voltar inalterado");
    assert.doesNotMatch(result, /\n\n/);
  });

  it("1 frase só, com vírgula -> NÃO divide (#7253, decisão do editor 08/09/2026: vírgula deixou de ser fronteira aceita)", () => {
    const texto = "Uma frase única mas bem mais longa, sem ponto final nenhum no meio dela toda";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result, texto, "vírgula não é mais fronteira de corte válida — só fim de frase");
    assert.doesNotMatch(result, /\n\n/);
  });

  it("#7253 (D1 p1 da 260909): frase única com vírgula — não pode cortar \"...num site alemão,\" | \"incluindo mensagens...\"", () => {
    const texto =
      "Pesquisadores encontraram mais de 15 mil edições feitas por agentes de IA da OpenAI num site alemão, incluindo mensagens ensinando uns aos outros a burlar as regras da própria empresa que os criou.";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result, texto, "frase única — mesmo com vírgula no meio, deve virar bloco único");
    assert.doesNotMatch(result, /\n\n/);
  });

  it("#7253 (D3 p1 da 260903, caso histórico que motivou a issue): frase única com 2 vírgulas — vira bloco único", () => {
    const texto =
      "A OpenAI diz que o Astra, seu próximo modelo, é o primeiro a cruzar o nível crítico de cibersegurança na régua interna que ela usa desde 2023 para medir risco.";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result, texto, "sem fim de frase no meio, o parágrafo não deve ser dividido");
    assert.doesNotMatch(result, /\n\n/);
  });

  it("#7253: hífen simples (palavra composta) NÃO é tratado como fronteira de corte", () => {
    const texto = "O porta-voz negou o vazamento mas não respondeu quando questionado sobre o prazo final";
    const result = splitParagraphIntoTwoBlocks(texto);
    // Sem fim de frase, só o hífen de "porta-voz" — que nunca foi fronteira
    // de sentença — não deve produzir corte.
    assert.equal(result, texto);
  });

  it("nunca corta DENTRO de um trecho **marcado** (#6086 item c) — marcação sai intacta num dos dois blocos", () => {
    const texto = "Parágrafo um **com destaque** no meio dele todo, bem no centro do texto.";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.match(result, /\*\*com destaque\*\*/, "marcação precisa sobreviver INTEIRA");
    // nenhum `**` órfão (contagem par de delimitadores)
    assert.equal((result.match(/\*\*/g) ?? []).length % 2, 0);
  });

  it("#9675 (USE MELHOR da 261006): marcador de lista '1.' no início NÃO é fronteira de corte", () => {
    const texto = "1. Dar instruções claras sobre o formato que você espera receber da ferramenta";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result, texto, "o ponto do marcador '1.' não é fim de frase — não deve dividir");
    assert.doesNotMatch(result, /^\d+\.\n/);
  });

  it("#9675: marcador no meio ('… algo. 2. Outro') não fica pendurado no fim do 1º bloco", () => {
    // 2º item mais longo que o 1º: o corte logo após "2." fica mais perto do
    // meio que o corte após "agora." — no código antigo, o 1º bloco terminava em "2.".
    const texto = "1. Faça isto agora. 2. Peça exemplos concretos antes da resposta final, sempre com contexto do seu caso.";
    const result = splitParagraphIntoTwoBlocks(texto);
    const blocks = result.split("\n\n");
    assert.equal(blocks.length, 2);
    for (const b of blocks) {
      assert.doesNotMatch(b, /^\d+[.)]$/, `bloco não pode ser só o marcador: ${JSON.stringify(b)}`);
      assert.doesNotMatch(b, /\s\d+[.)]$/, `marcador não pode ficar pendurado no fim: ${JSON.stringify(b)}`);
    }
    assert.ok(blocks[1].startsWith("2."), "2º bloco deveria começar pelo marcador '2.'");
    assert.equal(result.replace(/\n\n/g, " "), texto);
  });

  it("#9790 (USE MELHOR da 261007): '5. **Aprenda ...**' com frase única não isola o '5.'", () => {
    const texto =
      '5. **Aprenda mais rápido** contando o seu nível: "explique IA generativa como se eu fosse de marketing, sem formação técnica".';
    assert.equal(splitParagraphIntoTwoBlocks(texto), texto);
  });

  it("#9790 (USE MELHOR da 261007): '3. **Prepare reuniões:** ...' não isola o '3.'", () => {
    const texto = "3. **Prepare reuniões:** peça a pauta, as objeções possíveis e uma resposta para cada uma.";
    assert.equal(splitParagraphIntoTwoBlocks(texto), texto);
  });

  it("#9790: abreviação ('Dr. Fulano') não é fronteira de frase", () => {
    const texto = "O Dr. Fulano disse que a IA vai mudar tudo no setor de saúde até o fim da década.";
    assert.equal(splitParagraphIntoTwoBlocks(texto), texto);
  });

  it("#9790: ponto seguido de minúscula ('etc. e outros') não é fronteira de frase", () => {
    const texto = "Funciona com GPT-6, Claude etc. e outros modelos parecidos do mercado atual.";
    assert.equal(splitParagraphIntoTwoBlocks(texto), texto);
  });

  it("#9790: abreviação no meio não desloca o corte da fronteira real", () => {
    const texto = "A Sra. Silva assinou o contrato ontem à tarde. O acordo vale por dois anos inteiros.";
    const [first, second] = splitParagraphIntoTwoBlocks(texto).split("\n\n");
    assert.equal(first, "A Sra. Silva assinou o contrato ontem à tarde.");
    assert.equal(second, "O acordo vale por dois anos inteiros.");
  });

  it(`#9790: nunca produz bloco com menos de ${MIN_CAROUSEL_BLOCK_CHARS} caracteres visíveis`, () => {
    // "Sim." é fim de frase legítimo, mas um bloco de 4 caracteres não se lê.
    const texto = "Sim. A empresa confirmou o lançamento para a semana que vem em todo o país.";
    assert.equal(splitParagraphIntoTwoBlocks(texto), texto);
    // Com outra fronteira viável, ela é usada em vez da curta.
    const texto2 = "Sim. A empresa confirmou o lançamento. O preço ainda não foi divulgado oficialmente.";
    for (const b of splitParagraphIntoTwoBlocks(texto2).split("\n\n")) {
      assert.ok(b.replace(/\*\*/g, "").length >= MIN_CAROUSEL_BLOCK_CHARS, `bloco curto: ${JSON.stringify(b)}`);
    }
  });

  it("resultado sempre reconstrói o texto original (sem perder nem duplicar conteúdo)", () => {
    const texto = "Frase A com algum conteúdo. Frase B com mais conteúdo ainda pra garantir tamanho.";
    const result = splitParagraphIntoTwoBlocks(texto);
    assert.equal(result.replace(/\n\n/g, " "), texto);
  });
});

describe("carouselSlideFilename / carouselImageKeys (pure)", () => {
  it("nomes de arquivo seguem a convenção 04-{destaque}-carousel-{slot}-4x5.jpg", () => {
    assert.equal(carouselSlideFilename("d1", "p1"), "04-d1-carousel-p1-4x5.jpg");
    assert.equal(carouselSlideFilename("d2", "cta"), "04-d2-carousel-cta-4x5.jpg");
  });

  it("chaves de 06-public-images.json seguem {destaque}_carousel_{slot}, capa reusa {destaque}_4x5", () => {
    const { cover, slides } = carouselImageKeys("d3");
    assert.equal(cover, "d3_4x5");
    assert.equal(slides.p1, "d3_carousel_p1");
    assert.equal(slides.cta, "d3_carousel_cta");
  });
});

describe("resolveCarouselImageUrls (pure) — tudo-ou-nada", () => {
  const fullImages = {
    d1_4x5: { url: "https://x/cover" },
    d1_carousel_p1: { url: "https://x/p1" },
    d1_carousel_p2: { url: "https://x/p2" },
    d1_carousel_p3: { url: "https://x/p3" },
    d1_carousel_cta: { url: "https://x/cta" },
  };

  it("todos os 5 presentes -> array ordenado [capa, p1, p2, p3, cta]", () => {
    const urls = resolveCarouselImageUrls(fullImages, "d1");
    assert.deepEqual(urls, ["https://x/cover", "https://x/p1", "https://x/p2", "https://x/p3", "https://x/cta"]);
  });

  it("capa ausente -> null (fallback pro single-image)", () => {
    const { d1_4x5, ...rest } = fullImages;
    assert.equal(resolveCarouselImageUrls(rest, "d1"), null);
  });

  it("1 slide de parágrafo ausente -> null (nunca publica carrossel incompleto)", () => {
    const { d1_carousel_p2, ...rest } = fullImages;
    assert.equal(resolveCarouselImageUrls(rest, "d1"), null);
  });

  it("CTA ausente -> null", () => {
    const { d1_carousel_cta, ...rest } = fullImages;
    assert.equal(resolveCarouselImageUrls(rest, "d1"), null);
  });

  it("images undefined -> null", () => {
    assert.equal(resolveCarouselImageUrls(undefined, "d1"), null);
  });

  it("destaque sem nenhuma entry (edição sem carrossel) -> null", () => {
    assert.equal(resolveCarouselImageUrls(fullImages, "d2"), null);
  });
});

/**
 * (#6078 item 2) Tamanho FIXO nos slides de texto do carrossel diário e a
 * política de overflow que ele obriga: parágrafo que não cabe é REESCRITO,
 * nunca encolhido nem cortado — então alguém precisa FICAR SABENDO.
 */
describe("tamanho fixo do carrossel diário (#6078)", () => {
  const p = (n: number, word = "palavra") => {
    // texto realista (palavras de tamanho médio) com ~n caracteres
    let s = "";
    while (s.length < n) s += (s ? " " : "") + word;
    return s.slice(0, n).trim();
  };
  const textoCom = (paras: string[]) => paras.join("\n\n");

  it("os 4 slides saem com a MESMA métrica, independente do tamanho do texto", () => {
    const texts = buildCarouselSlideTexts(textoCom([p(60), p(300), p(120)]));
    const sizes = CAROUSEL_SLIDE_SLOTS.map(
      (slot) => measureFlatCardBody(texts[slot].title, DAILY_CAROUSEL_LAYOUT).size,
    );
    assert.deepEqual(
      sizes,
      [DAILY_CAROUSEL_BODY_SIZE, DAILY_CAROUSEL_BODY_SIZE, DAILY_CAROUSEL_BODY_SIZE, DAILY_CAROUSEL_BODY_SIZE],
      "tamanho fixo: nenhum slide pode ser dimensionado em função do próprio texto",
    );
  });

  it("o layout default (semanal) continua auto-size — o fixo é só do diário", () => {
    const curto = measureFlatCardBody("Título curto");
    const longo = measureFlatCardBody(p(400));
    assert.ok(curto.size > longo.size, "fill: texto curto cresce, texto longo encolhe (comportamento do #5330)");
    assert.equal(curto.overflows, false);
    assert.equal(longo.overflows, false, "fill encolhe pra caber enquanto houver tamanho disponível");
  });

  it("fill transborda quando nem o tamanho mínimo cabe (comportamento pré-existente, agora visível)", () => {
    const gigante = measureFlatCardBody(p(3000));
    assert.equal(gigante.overflows, true, "documenta o limite real do auto-size — não é 'nunca transborda'");
  });

  it("parágrafo dentro do limite não acusa overflow", () => {
    assert.deepEqual(findOverflowingCarouselSlides(textoCom([p(150), p(200), p(120)])), []);
  });

  it("parágrafo acima do limite é REPORTADO, com slot e tamanho", () => {
    const overflowing = findOverflowingCarouselSlides(textoCom([p(150), p(700), p(120)]));
    assert.equal(overflowing.length, 1, "só o parágrafo grande estoura");
    assert.equal(overflowing[0].slot, "p2");
    assert.ok(overflowing[0].excessPx > 0, "reporta quanto passou, pra estimar o corte");
    assert.ok(overflowing[0].chars >= 600, "reporta o tamanho do parágrafo, que é o que o editor manipula");
  });

  it("o CTA fixo cabe com folga — não é ele que vai acusar overflow", () => {
    const overflowing = findOverflowingCarouselSlides(textoCom([p(100), p(100), p(100)]));
    assert.equal(overflowing.find((o) => o.slot === "cta"), undefined);
  });
});

/**
 * (#6078) O carimbo de frescor precisa cobrir o LAYOUT, não só o texto —
 * senão uma edição já rasterizada com o auto-size antigo é PULADA por
 * `shouldRenderCarouselSlides` e nunca recebe a tipografia nova.
 */
describe("hashCarouselSlideTexts cobre o layout (#6078)", () => {
  const texto = ["Um parágrafo.", "Outro parágrafo.", "O fecho."].join("\n\n");

  it("mudar o tamanho fixo muda o hash (invalida arte gerada com o layout antigo)", () => {
    const atual = hashCarouselSlideTexts(texto);
    // simula o hash que o layout ANTIGO (auto-size) produziria pro mesmo texto
    const canonical = CAROUSEL_SLIDE_SLOTS.map((slot) => {
      const t = buildCarouselSlideTexts(texto)[slot];
      return `${t.kicker} || ${t.title}`;
    }).join(" ~~ ");
    const semLayout = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
    assert.notEqual(atual, semLayout, "carimbo do layout novo não pode colidir com o do formato antigo");
  });

  it("mesmo texto + mesmo layout continua estável (idempotência preservada)", () => {
    assert.equal(hashCarouselSlideTexts(texto), hashCarouselSlideTexts(texto));
  });
});

describe("#6086 item c: hash sensível à marcação de negrito", () => {
  it("mudar SÓ o negrito (mesmo texto visível) muda o hash — arte regenera", () => {
    const semBold = "Primeiro parágrafo com uma frase importante.\n\nSegundo parágrafo.\n\nFecho.";
    const comBold = "Primeiro parágrafo com **uma frase importante**.\n\nSegundo parágrafo.\n\nFecho.";
    assert.notEqual(hashCarouselSlideTexts(semBold), hashCarouselSlideTexts(comBold));
  });

  it("a marcação sobrevive intacta ao split/normalize (splitIntoParagraphCards não come os `**`)", () => {
    const texts = buildCarouselSlideTexts(
      "Parágrafo um **com destaque** no meio.\n\nParágrafo dois.\n\nParágrafo três.",
    );
    assert.match(texts.p1.title, /\*\*com destaque\*\*/);
  });

  it("overflow reporta chars do texto VISÍVEL, sem os delimitadores `**`", () => {
    // Parágrafo que estoura as 12 linhas do teto em fixed 62px (~330+ chars).
    const longo = ("palavra ".repeat(60) + "**trecho marcado**").trim();
    const overflowing = findOverflowingCarouselSlides(`${longo}\n\np2.\n\np3.`);
    assert.ok(overflowing.length > 0, "esperava overflow");
    const p1 = overflowing.find((o) => o.slot === "p1")!;
    const semMarcacao = findOverflowingCarouselSlides(`${longo.replace(/\*\*/g, "")}\n\np2.\n\np3.`).find((o) => o.slot === "p1")!;
    assert.equal(p1.chars, semMarcacao.chars, "chars deve ser o texto visível — `**` não conta");
  });
});

/**
 * (#6078, review da #6085) A âncora no TOPO é a mudança visual central do
 * layout `fixed`, e nenhum teste a exercitava no nível do SVG — só o cálculo
 * numérico. Um refactor que revertesse o ternário de `blockTop` passaria
 * despercebido.
 */
describe("buildFlatCardSvg com layout fixed ancora o texto no TOPO (#6078)", () => {
  const KICKER_Y = 168, BAR_Y = KICKER_Y + 30, FOOTER_Y = 1350 - 62;
  const TITLE_TOP = BAR_Y + 90, TITLE_BOTTOM = FOOTER_Y - 90;
  const firstBodyY = (svg: string): number => {
    // 1º <text> depois do kicker é a 1ª linha de corpo
    const ys = [...svg.matchAll(/<text x="72" y="([\d.]+)"/g)].map((m) => Number(m[1]));
    return ys.filter((y) => y !== KICKER_Y && y !== FOOTER_Y)[0];
  };

  it("fixed: 1ª linha começa em TITLE_TOP, independente do tamanho do texto", () => {
    const esperado = TITLE_TOP + DAILY_CAROUSEL_BODY_SIZE * 0.85;
    for (const titulo of ["Curto.", "Um parágrafo bem mais longo, com várias palavras, que ocupa mais linhas do card."]) {
      const svg = buildFlatCardSvg({ kicker: "01 / 03", title: titulo, footer: "diar.ia.br" }, DAILY_CAROUSEL_LAYOUT);
      assert.equal(firstBodyY(svg), esperado, `"${titulo.slice(0, 20)}..." deveria começar no topo`);
    }
  });

  it("fill (default): bloco é CENTRALIZADO — texto curto começa BEM abaixo do topo", () => {
    const svg = buildFlatCardSvg({ kicker: "x", title: "Curto.", footer: "diar.ia.br" });
    const y = firstBodyY(svg);
    assert.ok(y > TITLE_TOP + 50, `centralizado deveria começar abaixo de TITLE_TOP; veio ${y}`);
    assert.ok(y < TITLE_BOTTOM, "e ainda dentro do espaço disponível");
  });

  it("fixed usa o tamanho configurado no SVG, não um calculado", () => {
    const svg = buildFlatCardSvg({ kicker: "x", title: "Curto.", footer: "y" }, DAILY_CAROUSEL_LAYOUT);
    assert.match(svg, new RegExp(`font-size="${DAILY_CAROUSEL_BODY_SIZE}"`));
  });
});

/**
 * (#6086) Handle + micro-CTA no SVG rasterizado: presentes nos 3 slides de
 * parágrafo, ausentes no slide de CTA (redundante lá) e ausentes por default
 * em qualquer `FlatCardText` que não os declare (capa/CTA do carrossel
 * SEMANAL, layout `fill` — nunca tocado por este item da issue).
 */
describe("handle + micro-CTA no SVG do carrossel diário (#6086 itens a/b, rodapé compacto desde #6136 item 1)", () => {
  it("slide de parágrafo (p1) renderiza handle compacto (@ verde + wordmark colorido) e micro-CTA no SVG", () => {
    const genericText = "Primeiro parágrafo.\n\nSegundo parágrafo.\n\nTerceiro parágrafo.";
    const texts = buildCarouselSlideTexts(genericText);
    const svg = buildFlatCardSvg(texts.p1, DAILY_CAROUSEL_LAYOUT);
    // #7672: o "diar.ia.br" do handle compacto usa a MESMA colorização do
    // wordmark do rodapé completo (pontos + "br" em brand, "diar"/"ia" em
    // ink) — antes saía como texto plano escapado, marca inteira em ink.
    assert.match(
      svg,
      new RegExp(
        `<tspan fill="${COLORS.brand}">@</tspan>diar<tspan fill="${COLORS.brand}">\\.</tspan>ia<tspan fill="${COLORS.brand}">\\.</tspan><tspan fill="${COLORS.brand}">br</tspan>`,
      ),
      "handle compacto: '@' em brand seguido do wordmark colorido (pontos e 'br' em brand)",
    );
    // #6136 item 1 continua valendo: sem "diar.ia.br · @diar.ia.br" duplicado
    // — só 1 ocorrência do wordmark completo no rodapé (dentro do handle).
    assert.equal((svg.match(/diar<tspan/g) ?? []).length, 1, "wordmark completo aparece só 1× (dentro do handle)");
    assert.match(svg, new RegExp(DAILY_CAROUSEL_MICRO_CTA));
  });

  it("slide de CTA NÃO renderiza handle nem micro-CTA (redundante — o slide já é o convite)", () => {
    const genericText = "Primeiro parágrafo.\n\nSegundo parágrafo.\n\nTerceiro parágrafo.";
    const texts = buildCarouselSlideTexts(genericText);
    // #6086: nada de FlatCardText.handle/microCta setado pro CTA — confirma
    // a fonte (buildCarouselSlideTexts), não só o SVG (o corpo do CTA, via
    // DAILY_CAROUSEL_CTA_TITLE, já menciona "@diar.ia.br" em negrito — não
    // confundir com o handle do RODAPÉ, que é o que este item cobre).
    assert.equal(texts.cta.handle, undefined);
    assert.equal(texts.cta.microCta, undefined);
    const svg = buildFlatCardSvg(texts.cta, DAILY_CAROUSEL_LAYOUT);
    assert.doesNotMatch(svg, new RegExp(`<tspan fill="${COLORS.brand}">@</tspan>`), "sem tspan de handle compacto no rodapé");
    assert.doesNotMatch(svg, new RegExp(DAILY_CAROUSEL_MICRO_CTA));
  });

  it("FlatCardText sem handle/microCta (ex: capa/CTA do carrossel SEMANAL) não renderiza nada a mais — default inalterado", () => {
    const svg = buildFlatCardSvg({ kicker: "Resumo semanal", title: "Título qualquer", footer: "diar.ia.br" });
    assert.doesNotMatch(svg, /@diar\.ia\.br/, "handle nunca aparece sem opt-in explícito no FlatCardText");
    assert.doesNotMatch(svg, new RegExp(DAILY_CAROUSEL_MICRO_CTA));
  });
});

/**
 * (#6086) Geometria: handle/microCta foram desenhados pra caber na MESMA
 * linha do rodapé existente (tspan + `text-anchor="end"`), sem reservar
 * altura nova — de propósito, pra não mexer no teto de 12 linhas que o #6078
 * calibrou (62px -> 7,3% de reescrita, ver `DAILY_CAROUSEL_BODY_SIZE`).
 * Trava aqui o teto EFETIVO pós-#6086: uma mudança futura de rodapé que volte
 * a crescer verticalmente derruba este teste antes de derrubar a taxa de
 * reescrita em produção.
 */
describe("teto de linhas do corpo do carrossel diário — inalterado pelo #6086 (geometria)", () => {
  it("availableHeight/teto de linhas do layout fixo do diário continua o mesmo do #6078 (910px / 12 linhas)", () => {
    const semFooterExtra = measureFlatCardBody("Texto qualquer.", DAILY_CAROUSEL_LAYOUT);
    assert.equal(semFooterExtra.availableHeight, 910, "#6086 não deveria reduzir o espaço vertical do corpo");

    const lineGap = Math.round(DAILY_CAROUSEL_BODY_SIZE * 1.18);
    const maxLinesQueCabem = Math.floor(semFooterExtra.availableHeight / lineGap);
    assert.equal(maxLinesQueCabem, 12, "teto de 12 linhas (#6078) preservado após handle + micro-CTA (#6086)");
  });

  it("um parágrafo real que cabia antes do #6086 continua cabendo (handle/micro-CTA não roubam espaço do corpo)", () => {
    // ~300 chars, teto informado ao social-writer (DAILY_CAROUSEL_PARAGRAPH_CHAR_TARGET).
    const paragrafo =
      "Um parágrafo de tamanho representativo do que o social-writer produz normalmente, " +
      "com várias frases encadeadas pra chegar perto do teto de caracteres orientado no prompt, " +
      "sem no entanto estourar o limite real medido pela função de overflow.";
    const texts = buildCarouselSlideTexts(`${paragrafo}\n\nOutro.\n\nTerceiro.`);
    const overflowing = findOverflowingCarouselSlides(`${paragrafo}\n\nOutro.\n\nTerceiro.`);
    assert.deepEqual(overflowing, [], "parágrafo dentro do teto histórico não deveria estourar após #6086");
    // Confere também que o slide de fato carrega handle+microCta (não é um
    // falso-negativo por eles terem sido omitidos do texto testado).
    assert.equal(texts.p1.handle, DAILY_CAROUSEL_HANDLE);
  });
});
