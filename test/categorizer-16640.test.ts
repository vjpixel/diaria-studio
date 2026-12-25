/**
 * #16640: três erros de categoria da 261224 — equipe de pesquisa em LANÇAMENTOS,
 * tutorial no RADAR e destaque de privacidade sem etiqueta própria. Títulos e
 * resumos são os gravados na edição (`_internal/01-approved-capped.json`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  categorizeWithRule,
  categoryToBucket,
  isNonProductOfficialPost,
  proposesReaderAction,
  type Article,
} from "../scripts/lib/launch-heuristics.ts";
import { extractPageSection } from "../scripts/lib/page-section.ts";
import { CATEGORY_EMOJI } from "../scripts/lib/newsletter-parse.ts";
import { applyLinkVerifyAnnotations } from "../scripts/stage-1-run.ts";

const bucket = (a: Article) => categoryToBucket(categorizeWithRule(a).category);

const MISTRAL: Article = {
  url: "https://mistral.ai/news/mistral-discovery/",
  title: "Mistral Discovery: Frontier AI in the hands of scientists",
  summary:
    "Mistral Discovery is our new research team for science. Open models, datasets and tools built with scientists in physics, chemistry and mathematics.",
};

const CANALTECH: Article = {
  url: "https://canaltech.com.br/inteligencia-artificial/como-clonar-a-voz-com-o-gemini/",
  title: "Como clonar a voz com o Gemini?",
  summary:
    "Como clonar a voz com o Gemini? Agora &eacute; poss&iacute;vel clonar vozes usando intelig&ecirc;ncia artificial do Google por meio do Google AI Studio .",
};

describe("#16640 anúncio de equipe/laboratório não é lançamento", () => {
  it("Mistral Discovery vai para RADAR por regra forte (o tie-breaker não reabre)", () => {
    const r = categorizeWithRule(MISTRAL);
    assert.equal(categoryToBucket(r.category), "radar");
    assert.equal(r.rule, "lancamento-non-product-official");
  });

  it("variações em inglês e português", () => {
    for (const summary of [
      "Today we are announcing our new institute for AI safety.",
      "We're launching our new lab in Paris.",
      "Announcing a new research partnership with CERN.",
      "A empresa anuncia sua nova equipe de pesquisa em ciência.",
      "Este é o nosso novo laboratório de IA.",
    ]) {
      assert.equal(isNonProductOfficialPost({ url: "https://mistral.ai/news/x", title: "Science at Mistral", summary }), true, summary);
    }
  });

  it("controle: produto disponibilizado no mesmo texto segue lançamento", () => {
    for (const summary of [
      "This is our new research team. Today we're releasing Voxtral 2.",
      "Meet our new lab. Its first model is available today in the API.",
      "The first model from our new research lab.",
      "Invite a new team member to your workspace.",
    ]) {
      assert.equal(isNonProductOfficialPost({ url: "https://mistral.ai/news/x", title: "Voxtral 2", summary }), false, summary);
    }
  });

  it("launching/introducing sem 'today' e as formas em português mantêm o lançamento", () => {
    for (const summary of [
      "Meet our new lab. We are launching the Science API.",
      "Meet our new lab. We're also introducing Voxtral 2.",
      "Meet our new lab. Introducing Voxtral 2 for developers.",
      "Este é o nosso novo laboratório de IA. Estamos lançando a Science API.",
      "Este é o nosso novo laboratório de IA. Lançamos hoje a Science API.",
      "Este é o nosso novo laboratório de IA. Hoje, lançamos a Science API.",
    ]) {
      assert.equal(isNonProductOfficialPost({ url: "https://mistral.ai/news/x", title: "Science at Mistral", summary }), false, summary);
    }
  });

  it("controle: launching/introducing/lançando a própria equipe segue RADAR", () => {
    for (const summary of [
      "We are introducing our new research team.",
      "We are launching a partnership. We are announcing our new partnership with CERN.",
      "Introducing Mistral Discovery, our new research team for science. It is our new research team.",
      "We're launching Mistral Discovery: a research lab. It is our new lab for science.",
      "Estamos lançando o nosso novo laboratório. Este é o nosso novo laboratório.",
      "Lançamos hoje o Mistral Discovery, nosso novo instituto. Este é o nosso novo instituto.",
    ]) {
      assert.equal(isNonProductOfficialPost({ url: "https://mistral.ai/news/x", title: "Science at Mistral", summary }), true, summary);
    }
  });

  it("controle: type_hint lancamento do agent vence o resumo", () => {
    assert.equal(isNonProductOfficialPost({ ...MISTRAL, type_hint: "lancamento" }), false);
  });

  it("controle: Introducing GPT-6.2 Cyber segue em LANÇAMENTOS", () => {
    const a: Article = {
      url: "https://openai.com/index/introducing-gpt-6-2-cyber/",
      title: "Introducing GPT-6.2 Cyber",
      summary: "Our new model for defenders, built with our new research team.",
    };
    assert.equal(bucket(a), "lancamento");
  });
});

describe("#16640 'Como <criar> ... com o <produto>?' é USE MELHOR", () => {
  it("Canaltech clonar a voz vai para USE MELHOR", () => {
    assert.equal(bucket(CANALTECH), "use_melhor");
  });

  it("outros verbos de criação", () => {
    for (const title of [
      "Como gerar imagens no Midjourney",
      "Veja como criar um mascote com o ChatGPT",
      "Como clonar vozes usando o Google AI Studio",
    ]) {
      assert.equal(proposesReaderAction({ url: "https://exemplo.com/a", title }), true, title);
    }
  });

  it("controles negativos", () => {
    for (const title of [
      "Como clonar a voz virou o novo golpe com o Gemini",
      "Golpistas mostram como clonar vozes com o Gemini",
      "Como a IA vai transformar o trabalho com o Gemini",
      "Como clonar a voz de um parente preocupa especialistas",
    ]) {
      assert.equal(proposesReaderAction({ url: "https://exemplo.com/a", title }), false, title);
    }
    const php: Article = {
      url: "https://canaltech.com.br/seguranca/ia-php/",
      title: "IA revela falhas no PHP",
      summary: "Pesquisadores descobriram como explorar falhas no PHP.",
    };
    assert.equal(bucket(php), "radar");
  });
});

describe("#16640 seção Tutoriais da página", () => {
  const breadcrumb = (section: string) =>
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "Home" },
            { "@type": "ListItem", position: 2, name: section },
            { "@type": "ListItem", position: 3, name: "Tutoriais" },
          ],
        },
      ],
    })}</script>`;

  it("lê a trilha (sem o título do artigo) e article:section", () => {
    assert.equal(extractPageSection(breadcrumb("Tutoriais")), "tutorial");
    assert.equal(extractPageSection(breadcrumb("Segurança")), undefined);
    assert.equal(extractPageSection('<meta property="article:section" content="Tutoriais"/>'), "tutorial");
    assert.equal(extractPageSection('<script type="application/ld+json">{quebrado</script>'), undefined);
  });

  it("ignora articleSection de relacionados (ItemList e relatedLink)", () => {
    const related = { "@type": "Article", articleSection: "Tutoriais" };
    for (const extra of [
      { mentions: { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", item: related }] } },
      { relatedLink: [related] },
    ]) {
      const ld = JSON.stringify({ "@type": "NewsArticle", articleSection: "Segurança", ...extra });
      assert.equal(extractPageSection(`<script type="application/ld+json">${ld}</script>`), undefined, ld);
    }
  });

  it("page_section manda o item para USE MELHOR; sem ela, RADAR", () => {
    const a: Article = { url: "https://canaltech.com.br/inteligencia-artificial/voz-no-gemini/", title: "A voz no Gemini" };
    assert.equal(bucket(a), "radar");
    assert.equal(categorizeWithRule({ ...a, page_section: "tutorial" }).rule, "page-section-tutorial");
  });

  it("controle: domínio oficial não muda de seção por causa da trilha", () => {
    assert.equal(
      bucket({ url: "https://openai.com/index/introducing-x/", title: "Introducing X", page_section: "tutorial" }),
      "lancamento",
    );
  });

  it("a anotação do link-verify leva page_section ao artigo", () => {
    const [out] = applyLinkVerifyAnnotations(
      [{ url: "https://canaltech.com.br/a" }],
      [{ url: "https://canaltech.com.br/a", verdict: "accessible", page_section: "tutorial" }],
    );
    assert.equal(out.page_section, "tutorial");
  });
});

describe("#16706 observações P3 do review da #16681", () => {
  const post = (summary: string) => ({ url: "https://mistral.ai/news/x", title: "Science at Mistral", summary });

  it("produto chegando ao leitor com parceria/laboratório de fundo segue lançamento", () => {
    for (const summary of [
      "O recurso chega hoje aos usuários. O Google anuncia nova parceria com universidades.",
      "O modo começa a chegar nesta semana. A empresa anuncia sua nova equipe de pesquisa.",
      "Voxtral 2 is rolling out to all users. Mistral is announcing a new partnership with CERN.",
      "Voxtral 2 was built by Mistral Science, our new research lab.",
    ]) {
      assert.equal(isNonProductOfficialPost(post(summary)), false, summary);
    }
  });

  it("aposto e \"We've created\" são anúncio de equipe", () => {
    for (const summary of [
      "Mistral Discovery, our new research team for science.",
      "Meet Mistral Discovery — our new research lab.",
      "We've created a new research team.",
      "We have formed a new lab for robotics.",
    ]) {
      assert.equal(isNonProductOfficialPost(post(summary)), true, summary);
    }
  });

  it("reportagem começada por 'Como gerar ... com' não é USE MELHOR", () => {
    for (const title of [
      "Como gerar receita com o ChatGPT virou prioridade da OpenAI",
      "Como criar anúncios no Gemini pode mudar o marketing",
    ]) {
      assert.equal(proposesReaderAction({ url: "https://exemplo.com/a", title }), false, title);
    }
  });

  it("controle: tutorial com versão ou complemento de modo segue USE MELHOR", () => {
    for (const title of [
      "Como criar vídeos com o Sora em 5 passos",
      "Como gerar imagens com o Gemini 3.8 Flash de graça",
      "Como montar um site com o Claude: guia rápido",
    ]) {
      assert.equal(proposesReaderAction({ url: "https://exemplo.com/a", title }), true, title);
    }
  });
});

describe("#16640 etiqueta PRIVACIDADE", () => {
  it("tem emoji próprio", () => {
    assert.equal(CATEGORY_EMOJI["PRIVACIDADE"], "🔒");
  });
});
