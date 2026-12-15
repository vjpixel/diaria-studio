/**
 * strip-publisher-suffix.test.ts (#2140, extended #2664 + #2672)
 *
 * Testes de regressão para `stripPublisherSuffix`, `stripTrailingPeriod`
 * e `normalizeItemTitle`:
 *
 * # stripPublisherSuffix (#2140, #2664)
 *   - Pipe ` | `: G1, CNN Brasil (casos reais #2140)
 *   - Traço ` - `: Canaltech (caso real #2664)
 *   - Travessão ` — `: veículo conhecido
 *   - Anti-FP: "OpenAI lança GPT-5 - o maior modelo" NÃO strippado (#2664)
 *   - Anti-FP: prefixo curto (< MIN_PREFIX_LEN) → preservar original
 *   - Sem separador → inalterado
 *
 * # stripTrailingPeriod (#2672)
 *   - Ponto final único → strip (caso real: "...November 2025.")
 *   - `?`, `!`, `…`, `...` → preservar
 *   - Sem ponto → inalterado
 *
 * # normalizeItemTitle (#2664 + #2672)
 *   - Sufixo de veículo + ponto: chain completo
 *   - Caso real #2664: "...veja como - Canaltech" → strip sufixo
 *   - Caso real #2672: "...November 2025." → strip ponto
 *   - Ordem correta: sufixo ANTES do ponto (ex: "Evento importante aconteceu. - Canaltech"
 *     → "Evento importante aconteceu" — prefixo precisa ter >= MIN_PREFIX_LEN chars,
 *     senão o guard anti-FP recusa o strip; ver teste abaixo #2716 item 5b)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  stripPublisherSuffix,
  stripTrailingPeriod,
  stripYoutubeWatchWrapper,
  normalizeItemTitle,
  MIN_PREFIX_LEN,
  KNOWN_DASH_PUBLISHERS,
  suffixMatchesUrlHost,
} from "../scripts/lib/strip-publisher-suffix.ts";

// ===========================================================================
// stripPublisherSuffix — pipe ` | ` (comportamento original #2140)
// ===========================================================================

describe("stripPublisherSuffix — pipe ` | ` (#2140)", () => {
  it("remove sufixo simples '| G1' (caso real #2140)", () => {
    assert.equal(
      stripPublisherSuffix(
        "Especialistas criticam modelo de regulamentação da IA no Brasil | G1",
      ),
      "Especialistas criticam modelo de regulamentação da IA no Brasil",
    );
  });

  it("remove múltiplos segmentos '| Blogs | CNN Brasil' (caso real #2140)", () => {
    assert.equal(
      stripPublisherSuffix(
        "Gigantes da IA terão IPOs bilionários, mas há quem tema uma nova bolha | Blogs | CNN Brasil",
      ),
      "Gigantes da IA terão IPOs bilionários, mas há quem tema uma nova bolha",
    );
  });

  it(`preserva título quando prefixo antes do ' | ' tem < ${MIN_PREFIX_LEN} chars`, () => {
    const input = "IA no Brasil | G1"; // prefixo "IA no Brasil" = 12 chars
    assert.equal(stripPublisherSuffix(input), input);
  });

  it(`preserva título quando prefixo tem exatamente ${MIN_PREFIX_LEN - 1} chars (< limite)`, () => {
    const prefix = "x".repeat(MIN_PREFIX_LEN - 1);
    const input = `${prefix} | Veículo`;
    assert.equal(stripPublisherSuffix(input), input);
  });

  it(`faz strip quando prefixo tem exatamente ${MIN_PREFIX_LEN} chars (= limite)`, () => {
    const prefix = "x".repeat(MIN_PREFIX_LEN);
    assert.equal(
      stripPublisherSuffix(`${prefix} | Veículo`),
      prefix,
    );
  });

  it("retorna título inalterado quando não há ' | '", () => {
    const input = "OpenAI lança novo modelo sem sufixo";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("retorna string vazia inalterada", () => {
    assert.equal(stripPublisherSuffix(""), "");
  });

  it("NÃO toca em pipe sem espaços (|SemEspaços|)", () => {
    const input = "Título|SemEspaços|Pipe";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("NÃO toca em pipe com espaço de um lado só", () => {
    const input = "Título |SemEspaçoDepois";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("C8: prefixo curto — retorna title original (sem strip de whitespace)", () => {
    const input = "  curto | G1  ";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("C8: sem ' | ' — retorna title original (sem normalizar whitespace)", () => {
    const input = "  Título sem pipe  ";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("remove espaços extras ao redor do prefixo", () => {
    assert.equal(
      stripPublisherSuffix("  Título com espaço extra   | Veículo  "),
      "Título com espaço extra",
    );
  });

  it("retorna só o prefixo antes do 1º ' | ', ignorando os subsequentes", () => {
    assert.equal(
      stripPublisherSuffix("Título longo suficiente | Seção A | Seção B | Veículo"),
      "Título longo suficiente",
    );
  });
});

// ===========================================================================
// stripPublisherSuffix — traço/travessão (#2664)
// ===========================================================================

describe("stripPublisherSuffix — traço ` - ` e travessão ` — ` (#2664)", () => {
  // Caso real da issue #2664
  it("CASO REAL #2664: remove ' - Canaltech' do título", () => {
    assert.equal(
      stripPublisherSuffix(
        "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo; veja como - Canaltech",
      ),
      "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo; veja como",
    );
  });

  it("remove sufixo via travessão ' — Veículo' quando veículo é conhecido", () => {
    assert.equal(
      stripPublisherSuffix("Google anuncia Gemini 2.5 Pro com melhorias significativas — TechCrunch"),
      "Google anuncia Gemini 2.5 Pro com melhorias significativas",
    );
  });

  it("remove ' - TechTudo' (veículo brasileiro conhecido)", () => {
    assert.equal(
      stripPublisherSuffix("Como usar o Copilot no Windows 11 passo a passo - TechTudo"),
      "Como usar o Copilot no Windows 11 passo a passo",
    );
  });

  // Anti-falso-positivo crítico: "OpenAI lança GPT-5 - o maior modelo" NÃO é veículo
  it("ANTI-FP: NÃO strip ' - o maior modelo' (não é veículo conhecido)", () => {
    const input = "OpenAI lança GPT-5 - o maior modelo";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("ANTI-FP: NÃO strip ' - uma análise técnica aprofundada' (frase, não veículo)", () => {
    const input = "Novos modelos de IA chegam em 2026 - uma análise técnica aprofundada";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("ANTI-FP: NÃO strip ' - Como funciona na prática' (chamada de reportagem)", () => {
    const input = "Meta Connect 2025 - Como funciona na prática";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("remove sufixo via ÚLTIMA ocorrência do traço ('título - sub - Canaltech')", () => {
    assert.equal(
      stripPublisherSuffix(
        "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo - veja como - Canaltech",
      ),
      "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo - veja como",
    );
  });

  it("preserva título quando prefixo antes do traço tem < MIN_PREFIX_LEN chars", () => {
    // Prefixo curto + veículo conhecido → NÃO strip (anti-FP de prefix curto)
    const input = "IA nova - G1"; // "IA nova" = 7 chars < 15
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("KNOWN_DASH_PUBLISHERS contém Canaltech (minúsculo)", () => {
    assert.ok(KNOWN_DASH_PUBLISHERS.has("canaltech"));
  });

  it("match case-insensitive via lowercase do sufixo", () => {
    // Sufixo em maiúsculas — deve ser lowercased antes da lookup
    assert.equal(
      stripPublisherSuffix("Meta anuncia novo headset de realidade virtual - CANALTECH"),
      "Meta anuncia novo headset de realidade virtual",
    );
  });

  it("pipe + traço: strip pipe PRIMEIRO, depois traço", () => {
    // "Título | Seção - Canaltech" → strip pipe → "Título" (prefixo antes de " | ")
    // Note: pipe é mais amplo (strip tudo após 1º " | "), então "Título" não tem traço
    assert.equal(
      stripPublisherSuffix("Título suficientemente longo aqui | Seção - Canaltech"),
      "Título suficientemente longo aqui",
    );
  });
});

describe("stripPublisherSuffix — bullet ` • ` (#2984)", () => {
  // Caso real da issue #2984
  it("CASO REAL #2984: remove ' - SquadHub' do título", () => {
    assert.equal(
      stripPublisherSuffix("Como Usar o Copilot em 2026 - SquadHub"),
      "Como Usar o Copilot em 2026",
    );
  });

  it("CASO REAL #2984: remove ' • Tecnoblog' do título", () => {
    assert.equal(
      stripPublisherSuffix("Criadores da Luzia lançam assistente de IA no WhatsApp • Tecnoblog"),
      "Criadores da Luzia lançam assistente de IA no WhatsApp",
    );
  });

  it("remove sufixo via bullet ' • Veículo' quando veículo é conhecido (case-insensitive)", () => {
    assert.equal(
      stripPublisherSuffix("Google anuncia Gemini 2.5 Pro com melhorias significativas • CANALTECH"),
      "Google anuncia Gemini 2.5 Pro com melhorias significativas",
    );
  });

  it("ANTI-FP: NÃO strip ' • destaque da semana' (não é veículo conhecido)", () => {
    const input = "OpenAI lança GPT-5 • destaque da semana";
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("preserva título quando prefixo antes do bullet tem < MIN_PREFIX_LEN chars", () => {
    const input = "IA nova • G1"; // "IA nova" = 7 chars < 15
    assert.equal(stripPublisherSuffix(input), input);
  });

  it("remove sufixo via ÚLTIMA ocorrência entre traço e bullet misturados", () => {
    assert.equal(
      stripPublisherSuffix("Como usar o novo recurso de IA - veja o passo a passo • Tecnoblog"),
      "Como usar o novo recurso de IA - veja o passo a passo",
    );
  });

  it("KNOWN_DASH_PUBLISHERS contém squadhub e tecnoblog (minúsculo)", () => {
    assert.ok(KNOWN_DASH_PUBLISHERS.has("squadhub"));
    assert.ok(KNOWN_DASH_PUBLISHERS.has("tecnoblog"));
  });
});

// ===========================================================================
// stripTrailingPeriod (#2672)
// ===========================================================================

describe("stripTrailingPeriod (#2672)", () => {
  // Caso real da issue #2672
  it("CASO REAL #2672: remove ponto final de título com número de versão", () => {
    assert.equal(
      stripTrailingPeriod(
        "AINews: OpenAI reports median internal Codex output tokens grew 56x since November 2025.",
      ),
      "AINews: OpenAI reports median internal Codex output tokens grew 56x since November 2025",
    );
  });

  it("remove ponto final de título simples", () => {
    assert.equal(
      stripTrailingPeriod("OpenAI lança novo modelo de linguagem."),
      "OpenAI lança novo modelo de linguagem",
    );
  });

  it("preserva '?' (pontuação intencional)", () => {
    const input = "Será que a IA vai tomar os empregos?";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("preserva '!' (pontuação intencional)", () => {
    const input = "Meta anuncia investimento bilionário!";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("preserva '…' (reticências unicode, intencional)", () => {
    const input = "OpenAI vai lançar modelo de raciocínio ainda mais poderoso…";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("preserva '...' (reticências ascii, intencional)", () => {
    const input = "O futuro da IA generativa...";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("preserva '..' (dois pontos — raro mas não é ponto único)", () => {
    const input = "Versão 2.0 lançada..";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("NÃO strip título sem ponto final", () => {
    const input = "Google anuncia novidades no I/O 2026";
    assert.equal(stripTrailingPeriod(input), input);
  });

  it("NÃO strip string vazia", () => {
    assert.equal(stripTrailingPeriod(""), "");
  });

  it("remove ponto final com espaços ao redor (trimEnd() aplicado)", () => {
    // O ponto é eliminado e o resultado é trimmed à direita
    assert.equal(
      stripTrailingPeriod("  OpenAI lança modelo.  "),
      "OpenAI lança modelo",
    );
  });

  // #2693 item 4 — whitespace asymmetry documentada (contrato pinado, não bug):
  // o ramo "sem ponto final" preserva leading/trailing whitespace do chamador
  // (mesma convenção de stripPipeSuffix/stripDashSuffix); o ramo "com ponto"
  // descarta AMBOS os lados (leading incluso) porque opera sobre `trimmed`.
  // Ver docstring de `stripTrailingPeriod` para o raciocínio completo.
  it("#2693 item 4: ASSIMETRIA — sem ponto final preserva leading whitespace...", () => {
    assert.equal(stripTrailingPeriod("  Hello  "), "  Hello  ");
  });

  it("#2693 item 4: ...mas com ponto final descarta leading whitespace também", () => {
    assert.equal(stripTrailingPeriod("  Hello.  "), "Hello");
  });
});

// ===========================================================================
// normalizeItemTitle — chain completo (#2664 + #2672)
// ===========================================================================

describe("normalizeItemTitle — chain completo (#2664 + #2672)", () => {
  it("CASO REAL #2664: strip sufixo Canaltech", () => {
    assert.equal(
      normalizeItemTitle(
        "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo; veja como - Canaltech",
      ),
      "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo", // #9380: cauda "; veja como" também sai
    );
  });

  it("CASO REAL #2672: strip ponto final de título AINews", () => {
    assert.equal(
      normalizeItemTitle(
        "AINews: OpenAI reports median internal Codex output tokens grew 56x since November 2025.",
      ),
      "AINews: OpenAI reports median internal Codex output tokens grew 56x since November 2025",
    );
  });

  it("ordem correta: sufixo ANTES do ponto (título com ponto + sufixo Canaltech)", () => {
    // #2716 item 5b: exemplo corrigido — "evento. - Canaltech" (prefixo "evento",
    // 6 chars) NÃO refletia o guard MIN_PREFIX_LEN (15): um prefixo tão curto faria
    // stripDashSuffix recusar o strip, então esse exemplo nunca se comportaria como
    // descrito. O título real usado abaixo tem prefixo bem acima do guard.
    // "...; veja como. - Canaltech" (prefixo >> MIN_PREFIX_LEN chars):
    //   1. stripTrailingPeriod (pre-pass) → sem efeito (não termina em ponto)
    //   2. stripPublisherSuffix → "...; veja como."  (strip Canaltech, ponto exposto)
    //   3. stripTrailingPeriod → "...; veja como"    (strip ponto)
    assert.equal(
      normalizeItemTitle(
        "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo; veja como. - Canaltech",
      ),
      "ChatGPT consegue fazer check-up do seu PC sem abrir nenhum arquivo", // #9380: cauda "; veja como" também sai
    );
  });

  it("ANTI-FP: NÃO strip sufixo legítimo com traço no meio do título", () => {
    const input = "OpenAI lança GPT-5 - o maior modelo da história da IA";
    assert.equal(normalizeItemTitle(input), input);
  });

  it("preserva '?' e '!' (pontuação intencional) — não confunde com ponto", () => {
    const input = "Será que a IA vai tomar os empregos?";
    assert.equal(normalizeItemTitle(input), input);
  });

  it("preserva '…' (reticências) — não confunde com ponto", () => {
    const input = "O futuro da IA generativa…";
    assert.equal(normalizeItemTitle(input), input);
  });

  it("pipe + ponto: strip pipe ENTÃO ponto", () => {
    assert.equal(
      normalizeItemTitle(
        "Especialistas criticam modelo de regulamentação da IA no Brasil | G1.",
      ),
      "Especialistas criticam modelo de regulamentação da IA no Brasil",
    );
  });

  it("título limpo (sem sufixo, sem ponto) — retorna inalterado", () => {
    const input = "Google anuncia novidades no I/O 2026";
    assert.equal(normalizeItemTitle(input), input);
  });

  it("#3647: 2 sufixos de veículo encadeados (' - Reuters - CNN Brasil') removidos numa única chamada", () => {
    // `stripDashSuffix` só remove a ÚLTIMA camada de sufixo por chamada — sem
    // loop, uma única invocação de `normalizeItemTitle` deixaria "Reuters"
    // sobrando. A função precisa repetir a passada até estabilizar.
    const input = "Empresa anuncia resultado importante - Reuters - CNN Brasil";
    assert.equal(normalizeItemTitle(input), "Empresa anuncia resultado importante");
  });

  it("#3647: normalizeItemTitle é idempotente — chamar 2x dá o mesmo resultado de chamar 1x", () => {
    const input = "Empresa anuncia resultado importante - Reuters - CNN Brasil";
    const once = normalizeItemTitle(input);
    const twice = normalizeItemTitle(once);
    assert.equal(twice, once, "uma 2ª chamada não deve remover mais nenhuma camada");
    assert.equal(once, "Empresa anuncia resultado importante");
  });
});

// ===========================================================================
// stripYoutubeWatchWrapper (#4826)
// ===========================================================================

describe("stripYoutubeWatchWrapper (#4826)", () => {
  it("caso real da issue: wrapper + sufixo de canal dentro das aspas", () => {
    assert.equal(
      stripYoutubeWatchWrapper(
        'Watch "AI just created a brand new virus. Should we be scared? | BBC News" on YouTube',
      ),
      "AI just created a brand new virus. Should we be scared? | BBC News",
    );
  });

  it("wrapper simples sem sufixo de canal", () => {
    assert.equal(
      stripYoutubeWatchWrapper('Watch "OpenAI apresenta o novo modelo" on YouTube'),
      "OpenAI apresenta o novo modelo",
    );
  });

  it("variante sem 'on YouTube': canal colado FORA das aspas com pipe", () => {
    assert.equal(
      stripYoutubeWatchWrapper('Watch "Como a IA vai mudar tudo" | CNN Brasil'),
      "Como a IA vai mudar tudo",
    );
  });

  it("aspas curvas (“ ”) também são reconhecidas", () => {
    assert.equal(
      stripYoutubeWatchWrapper("Watch “Demonstração ao vivo do Gemini” on YouTube"),
      "Demonstração ao vivo do Gemini",
    );
  });

  it("case-insensitive em 'Watch'/'on YouTube'", () => {
    assert.equal(
      stripYoutubeWatchWrapper('WATCH "Título do vídeo" ON YOUTUBE'),
      "Título do vídeo",
    );
  });

  it("título normal (sem wrapper) → intocado", () => {
    const input = "Google anuncia novidades no I/O 2026";
    assert.equal(stripYoutubeWatchWrapper(input), input);
  });

  it("anti-FP: título real que apenas COMEÇA com 'Watch \"X\"' mas continua com prosa própria → intocado", () => {
    // O texto após a aspa de fechamento não é boilerplate reconhecido
    // ('on YouTube' ou '| Canal') — não é seguro assumir que é wrapper.
    const input = 'Watch "The Office" cast reunites for anniversary special';
    assert.equal(stripYoutubeWatchWrapper(input), input);
  });

  it("integra com normalizeItemTitle: wrapper + sufixo de canal removidos numa única chamada (#4826)", () => {
    assert.equal(
      normalizeItemTitle(
        'Watch "AI just created a brand new virus. Should we be scared? | BBC News" on YouTube',
      ),
      "AI just created a brand new virus. Should we be scared?",
    );
  });

  it("normalizeItemTitle: título normal (sem wrapper) segue intocado (#4826, sem regressão)", () => {
    const input = "Especialistas debatem regulamentação da IA no Brasil";
    assert.equal(normalizeItemTitle(input), input);
  });
});

describe("sufixo de veículo reconhecido pelo domínio da URL (#10313)", () => {
  const TITLE =
    "Quase 70% dos médicos já usam Inteligência Artificial, aponta estudo da MV - Saúde Digital News";
  const CLEAN = "Quase 70% dos médicos já usam Inteligência Artificial, aponta estudo da MV";
  const URL = "https://saudedigitalnews.com.br/2026/10/15/quase-70-dos-medicos/";

  it("caso real 261016: sufixo removido quando o nome bate com o domínio do item", () => {
    assert.ok(!KNOWN_DASH_PUBLISHERS.has("saúde digital news"), "pré-condição: fora da allowlist");
    assert.equal(normalizeItemTitle(TITLE, URL), CLEAN);
    assert.equal(stripPublisherSuffix(TITLE, URL), CLEAN);
  });

  it("sem URL, comportamento antigo (allowlist) fica intacto", () => {
    assert.equal(normalizeItemTitle(TITLE), TITLE);
  });

  it("sufixo que NÃO bate com o domínio do item não é tocado", () => {
    assert.equal(normalizeItemTitle(TITLE, "https://www.exame.com/tecnologia/x"), TITLE);
    const legit = "OpenAI lança modelo novo de raciocínio - o maior até agora";
    assert.equal(normalizeItemTitle(legit, "https://openai.com/index/x"), legit);
  });

  it("www., subdomínio e travessão também casam", () => {
    assert.equal(
      normalizeItemTitle(
        "Startup brasileira capta rodada para IA — Mobile Next",
        "https://www.mobilenext.com.br/a",
      ),
      "Startup brasileira capta rodada para IA",
    );
    assert.ok(suffixMatchesUrlHost("Saúde Digital News", "https://news.saudedigitalnews.com.br/x"));
  });

  it("guarda: nome curto demais, URL inválida ou ausente → false", () => {
    assert.equal(suffixMatchesUrlHost("MV", "https://mv.com.br"), false);
    assert.equal(suffixMatchesUrlHost("Saúde Digital News", "not a url"), false);
    assert.equal(suffixMatchesUrlHost("Saúde Digital News", undefined), false);
  });
});

describe("sufixo com honorífico + domínio (#15626)", () => {
  const url = "https://diogopuiatti.com.br/como-criar-imagens-com-gemini/";
  it("corta '- Professor Diogo Puiatti' (caso real 261215)", () => {
    assert.equal(
      normalizeItemTitle("Como Criar Imagens com Gemini: Passo a Passo para Iniciantes - Professor Diogo Puiatti", url),
      "Como Criar Imagens com Gemini: Passo a Passo para Iniciantes",
    );
  });
  it("não corta sufixo comum que não é o veículo (falso positivo)", () => {
    const t = "Anthropic lança Claude novo - o maior modelo";
    assert.equal(normalizeItemTitle(t, url), t);
    const t2 = "Anthropic lança Claude novo - Professor Fulano Silva";
    assert.equal(normalizeItemTitle(t2, url), t2);
  });
  it("rótulo do host curto (<6) não casa por honorífico", () => {
    assert.equal(suffixMatchesUrlHost("Professor Abc", "https://abc.com.br/x"), false);
  });
});
