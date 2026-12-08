/**
 * test/generate-hub-sources.test.ts (#4558 Parte A)
 *
 * Cobre a parte PURA de `scripts/generate-hub-sources.ts` (`collectHubSources`)
 * — sem tocar `data/beehiiv-cache/`. Cobre em particular o achado ao vivo da
 * sessão que implementou o hub Anthropic/Claude: o cache Beehiiv guarda
 * texto em NFD (acento como combining mark separado) — `stripAccents()` é
 * defensiva aqui (o `PATTERN` de teste abaixo tem um termo acentuado de
 * propósito, pra realmente exercitar o caminho que `HUB_KEYWORD_PATTERNS`
 * de produção hoje não exercita — ver nota do módulo sob teste). Também
 * cobre o achado do fleet review da PR: post confirmado e casado mas sem
 * `slug`/`publish_date` resolvível vira WARNING, nunca um drop mudo.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  collectHubSources,
  backfillEditionTitles,
  computeHubSourcesDiff,
  writeGeneratedHubSources,
  mergeManualHubSources,
  dedupeBySlug,
  type HubSourceEntry,
} from "../scripts/generate-hub-sources.ts";
import type { RawCachedPost } from "../scripts/generate-arquivo-titles.ts";
import { KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX } from "../scripts/lib/shared/kit-extra-send.ts";
import { buildClaudeSemanalDescription } from "../scripts/publish-claude-semanal-kit.ts";
import { buildStackEmailDescription } from "../scripts/publish-circle-stack-email-kit.ts";
import { buildApoiadoresKitDescription } from "../scripts/publish-monthly-apoiadores-kit.ts";
import { buildArtigoEspecialKitDescription } from "../scripts/publish-artigo-especial-kit.ts";
import { buildManualDeBolsoBroadcastInput } from "../scripts/lib/manual-de-bolso-channel.ts";
import { buildTagFilter } from "../scripts/lib/kit-broadcasts.ts";
import { buildVotoTemaKitDescription } from "../scripts/publish-voto-tema-kit.ts";
import { buildOnboardingBroadcastInput } from "../scripts/lib/onboarding-kit-transport.ts";

// Termo acentuado ("análise") de propósito — diferente de HUB_KEYWORD_PATTERNS
// de produção (sem acento), isso garante que o teste de NFD abaixo realmente
// dependeria de `stripAccents()` pra passar, não passaria de qualquer jeito.
const PATTERN = /anthropic|\bclaude\b|\bopus\b|análise/i;

describe("collectHubSources (#4558 Parte A)", () => {
  it("casa mesmo quando o texto vem em NFD (combining mark separado) — regression do achado ao vivo", () => {
    // "á" armazenado como "a" + U+0301 (combining acute), igual ao cache real.
    const nfdTitle = "Claude submetido a análise psicológica".normalize("NFD");
    const posts: RawCachedPost[] = [
      { slug: "edicao-nfd", title: nfdTitle, status: "confirmed", publish_date: Date.UTC(2026, 3, 9, 18) / 1000 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].matchedHeadlines.length, 1);
  });

  it("exclui envio de teste do Stage 5 (teste-*) e variante Patronos (*-patronos) da superfície pública", () => {
    // Os dois chegam como `status: "confirmed"` no cache unificado desde o
    // cutover pro Kit — indistinguíveis de edição real por status. Sem o
    // filtro, o regen de 17/09/2026 pôs 5 `teste-*` e 1 `-patronos` em
    // páginas públicas de hub.
    const posts: RawCachedPost[] = [
      { slug: "teste-claude-faz-algo", title: "Claude faz algo", status: "confirmed", publish_date: 1753000000 },
      {
        slug: "claude-faz-algo-patronos",
        title: "Claude faz algo - patronos",
        status: "confirmed",
        publish_date: 1753000100,
      },
      { slug: "claude-faz-algo", title: "Claude faz algo", status: "confirmed", publish_date: 1753000200 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(
      rows.map((r) => r.editionSlug),
      ["claude-faz-algo"],
      "envio de teste ou variante Patronos vazou pra superfície pública",
    );
    // O drop é agregado, mas NUNCA mudo: `isPublicEdition` decide por
    // prefixo de slug, e uma edição real chamada "Teste de resistência..."
    // slugifica pra `teste-*`. Sem esta linha, o falso positivo sumiria.
    assert.equal(warnings.length, 1, "exclusão de edição não-pública precisa aparecer na saída do regen");
    assert.match(warnings[0], /2 edição\(ões\) excluída\(s\) da superfície pública/);
    assert.match(warnings[0], /teste-claude-faz-algo/);
    assert.match(warnings[0], /claude-faz-algo-patronos/);
  });

  it("filtra broadcasts de teste com título prefixado por [teste] — regression #8699", () => {
    // Kit envia broadcasts de teste com título começando por "[teste]".
    // Estes chegam com status "confirmed" e podem casar keyword patterns,
    // poluindo o relatório "slugs resolvíveis". A função deve ignorá-los.
    const posts: RawCachedPost[] = [
      { slug: "teste-claude", title: "[teste] Claude faz algo — preview", status: "confirmed", publish_date: 1753000000 },
      { slug: "claude-real", title: "Claude faz algo real", status: "confirmed", publish_date: 1753000200 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1, "broadcast de teste [teste] não devia entrar no hub");
    assert.equal(rows[0].editionSlug, "claude-real", "só a edição real deve aparecer");
    // O drop do [teste] é silencioso — diferente do filtro de slug (teste-*),
    // que emite warning, o filtro por título [teste] apenas pula (não são
    // edições reais, só broadcasts de preview/envio do Kit).
  });

  it("uma edição publicada nos DOIS ESPs (canal Kit paralelo, #6114) entra uma vez só", () => {
    // Mesmo slug, mesmo dia, duas origens — a camada unificada devolve as
    // duas corretamente (são dois envios reais); a página de hub não pode
    // listar a mesma matéria duas vezes.
    const posts: RawCachedPost[] = [
      { slug: "claude-faz-algo", title: "Claude faz algo", status: "confirmed", publish_date: 1753000000 },
      { slug: "claude-faz-algo", title: "Claude faz algo", status: "confirmed", publish_date: 1753000030 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1, "edição duplicada entre Beehiiv e Kit virou duas entradas no hub");
  });

  it("dedupeBySlug une manchetes comparando em NFC — Kit manda NFC, Beehiiv manda NFD", () => {
    // Achado ao vivo 17/09/2026: o MESMO título vem em normalizações
    // diferentes das duas origens, então `new Set` cru guarda os dois e a
    // manchete sai repetida dentro da mesma entrada.
    const titulo = "Claude submetido a análise psicológica";
    const base: HubSourceEntry = {
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: [titulo.normalize("NFD")],
      editionTitle: titulo.normalize("NFD"),
    };
    const gemeo: HubSourceEntry = { ...base, matchedHeadlines: [titulo.normalize("NFC")] };

    const [row] = dedupeBySlug([base, gemeo]);
    assert.deepEqual(row.matchedHeadlines, [titulo.normalize("NFC")]);
    assert.equal(row.editionTitle, titulo.normalize("NFC"), "editionTitle precisa ser NFC determinístico");
  });

  it("dedupeBySlug mantém o pareamento por índice quando cada origem resolve uma manchete diferente", () => {
    // O caso que quebra uma união por Set independente dos dois arrays: as
    // manchetes são as MESMAS, mas cada ESP resolveu a âncora de uma delas.
    // `primarySourceUrls[i]` tem que continuar apontando pra
    // `matchedHeadlines[i]` depois da fusão.
    const base: HubSourceEntry = {
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: ["Manchete A sobre Claude", "Manchete B sobre Claude"],
      primarySourceUrls: ["https://exemplo.com/a", null],
    };
    const gemeo: HubSourceEntry = { ...base, primarySourceUrls: [null, "https://exemplo.com/b"] };

    const [row] = dedupeBySlug([base, gemeo]);
    assert.deepEqual(row.matchedHeadlines, ["Manchete A sobre Claude", "Manchete B sobre Claude"]);
    assert.deepEqual(
      row.primarySourceUrls,
      ["https://exemplo.com/a", "https://exemplo.com/b"],
      "fonte primária desalinhou da manchete na fusão",
    );
    assert.equal(row.primarySourceUrls?.length, row.matchedHeadlines.length);
  });

  it("dedupeBySlug OMITE primarySourceUrls quando nenhuma manchete resolveu âncora", () => {
    // Mesmo contrato de `computePrimarySourceUrls`: array de só `null` não
    // carrega informação nova, então o campo não entra no dataset.
    const base: HubSourceEntry = {
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: ["Manchete A sobre Claude"],
      primarySourceUrls: [null],
    };
    const [row] = dedupeBySlug([base, { ...base }]);
    assert.ok(!("primarySourceUrls" in row), "campo deveria sair omitido, não como [null]");
  });

  it("dedupeBySlug funde 3+ ocorrências do mesmo slug, não só um par", () => {
    const mk = (headline: string, source: string | null): HubSourceEntry => ({
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: [headline],
      ...(source === null ? {} : { primarySourceUrls: [source] }),
    });
    const [row] = dedupeBySlug([
      mk("Claude um", "https://exemplo.com/1"),
      mk("Claude dois", null),
      mk("Claude três", "https://exemplo.com/3"),
    ]);
    assert.deepEqual(row.matchedHeadlines, ["Claude um", "Claude dois", "Claude três"]);
    assert.deepEqual(row.primarySourceUrls, ["https://exemplo.com/1", null, "https://exemplo.com/3"]);
  });

  it("dedupeBySlug preserva a ordem de entrada (a ordenação por data de collectHubSources sobrevive à fusão)", () => {
    // `dedupeBySlug` é exportada e depende de `rows` já vir ordenado —
    // `Map.set` sobre chave existente preserva a posição de inserção. Sem
    // este teste, uma troca de estrutura interna reordenaria o dataset
    // commitado em silêncio.
    const mk = (slug: string, date: string): HubSourceEntry => ({
      date,
      editionSlug: slug,
      url: `https://diar.ia.br/p/${slug}`,
      matchedHeadlines: ["Claude " + slug],
    });
    const rows = dedupeBySlug([mk("a", "2026-01-01"), mk("b", "2026-02-01"), mk("a", "2026-01-01"), mk("c", "2026-03-01")]);
    assert.deepEqual(
      rows.map((r) => r.editionSlug),
      ["a", "b", "c"],
    );
  });

  it("dedupeBySlug sem duplicata nenhuma devolve a lista intacta; lista vazia devolve vazia", () => {
    const row: HubSourceEntry = {
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: ["Claude faz algo"],
    };
    assert.deepEqual(dedupeBySlug([row]), [row]);
    assert.deepEqual(dedupeBySlug([]), []);
  });

  it("dedupeBySlug preserva a fonte primária que só uma das duas origens resolveu", () => {
    const base: HubSourceEntry = {
      date: "2026-09-10",
      editionSlug: "claude-analise",
      url: "https://diar.ia.br/p/claude-analise",
      matchedHeadlines: ["Claude faz algo"],
    };
    const comFonte: HubSourceEntry = { ...base, primarySourceUrls: ["https://exemplo.com/fonte"] };

    const [row] = dedupeBySlug([base, comFonte]);
    assert.deepEqual(row.primarySourceUrls, ["https://exemplo.com/fonte"]);
  });

  it("ignora posts não confirmados (draft)", () => {
    const posts: RawCachedPost[] = [
      { slug: "rascunho", title: "Anthropic lança algo", status: "draft", publish_date: 1753000000 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.deepEqual(warnings, []);
  });

  it("post confirmado e casado sem slug vira warning, não drop mudo", () => {
    const posts: RawCachedPost[] = [
      { title: "Anthropic lança algo", status: "confirmed", publish_date: 1753000000 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /sem slug resolvível/);
  });

  it("broadcast Kit public:false sem slug é pulado sem warning; sem slug e public:true segue avisando — #15027", () => {
    const posts: RawCachedPost[] = [
      { title: "Claude na semana: Claude chega ao Apple Watch", status: "confirmed", publish_date: 1753000000, public: false },
      { title: "Anthropic lança algo real", status: "confirmed", publish_date: 1753000001, public: true },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /sem slug resolvível: "Anthropic lança algo real"/);
  });

  it("broadcast Kit public:false sem slug COM entrega real (recipients >= piso) segue avisando — #15071", () => {
    const posts: RawCachedPost[] = [
      // Edição real da rampa Kit (260831–260903 saíram public:false para 280 pessoas).
      { title: "Anthropic lança algo na rampa", status: "confirmed", publish_date: 1753000000, public: false, stats: { email: { recipients: 280 } } },
      // Abaixo do piso = test-send: segue pulado sem warning.
      { title: "Anthropic lança teste pequeno", status: "confirmed", publish_date: 1753000001, public: false, stats: { email: { recipients: 3 } } },
      // Exatamente no piso conta como entrega real.
      { title: "Anthropic lança no piso", status: "confirmed", publish_date: 1753000002, public: false, stats: { email: { recipients: 10 } } },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /sem slug resolvível: "Anthropic lança algo na rampa"/);
    assert.match(warnings[1], /sem slug resolvível: "Anthropic lança no piso"/);
  });

  it("envio extra conhecido public:false com entrega real fica silencioso; outro segue avisando — #15071", () => {
    // `subtitle` = `description` do broadcast no cache unificado.
    const extras = [
      buildClaudeSemanalDescription("26w49"),
      buildApoiadoresKitDescription("2611-12"),
      buildStackEmailDescription("26w49"),
      `${KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX} — edição 261207`,
    ];
    const post = (title: string, subtitle: string): RawCachedPost => ({
      title,
      subtitle,
      status: "confirmed",
      publish_date: 1753000000,
      public: false,
      stats: { email: { recipients: 400 } },
    });
    const { rows, warnings } = collectHubSources(
      [...extras.map((d) => post("Anthropic em envio extra", d)), post("Anthropic lança edição real", "diar.ia.br — edição 260901")],
      PATTERN,
    );
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /sem slug resolvível: "Anthropic lança edição real"/);
  });

  it("regressão #15079: Manual de Bolso e artigo especial acima do piso não acusam 'sem slug resolvível'", () => {
    // A `description` sai do PRÓPRIO publicador, não de uma string copiada:
    // se o prefixo mudar lá sem passar por kit-extra-send.ts, o teste quebra.
    const manual = (publico: "guia" | "hora-pratica") =>
      buildManualDeBolsoBroadcastInput({
        aamm: "2612",
        publico,
        subject: "Manual de Bolso: Claude no dia a dia",
        html: "<p>x</p>",
        filter: buildTagFilter(42),
      });
    const posts: RawCachedPost[] = [
      ...(["guia", "hora-pratica"] as const).map((p) => {
        const input = manual(p);
        return {
          title: input.subject,
          subtitle: input.description,
          status: "confirmed",
          publish_date: 1753000000,
          public: input.public,
          stats: { email: { recipients: 120 } },
        } satisfies RawCachedPost;
      }),
      {
        title: "Artigo especial: o que o Claude mudou",
        subtitle: buildArtigoEspecialKitDescription("2026", "claude-mudou"),
        status: "confirmed",
        publish_date: 1753000001,
        public: false,
        stats: { email: { recipients: 300 } },
      },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.deepEqual(warnings, []);
  });

  it("regressão #15087: votação de tema, lote de onboarding e rascunho manual acima do piso não acusam; edição sem description segue avisando", () => {
    // Descriptions saem dos próprios builders (votação, onboarding) e da
    // convenção dos rascunhos manuais vista no cache ("RASCUNHO Dia de Doar…").
    const onboarding = buildOnboardingBroadcastInput({ kind: "form_reminder_2", subject: "Anthropic: ainda queria te ouvir", content: "<p>x</p>", tagId: 7, sendAt: null });
    const post = (title: string, subtitle: string | undefined, recipients: number): RawCachedPost => ({
      title,
      ...(subtitle !== undefined ? { subtitle } : {}),
      status: "confirmed",
      publish_date: 1753000000,
      public: false,
      stats: { email: { recipients } },
    });
    const { rows, warnings } = collectHubSources(
      [
        post("Vote no tema: Anthropic ou OpenAI?", buildVotoTemaKitDescription("2611", "eleitorado"), 10),
        post(onboarding.subject, onboarding.description, 299),
        post("Só hoje: curso da Anthropic para quem apoiar", "RASCUNHO Dia de Doar 261201 — NÃO ENVIAR sem aprovação do editor", 772),
        // Edição diária real que perdeu o slug: sai sem description (publish-newsletter-kit.ts).
        post("Anthropic lança edição real sem slug", undefined, 280),
      ],
      PATTERN,
    );
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0], /sem slug resolvível: "Anthropic lança edição real sem slug"/);
  });

  it("post confirmado e casado sem publish_date vira warning, não drop mudo (e não entra com date vazio)", () => {
    const posts: RawCachedPost[] = [{ slug: "sem-data", title: "Claude faz algo", status: "confirmed" }];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /sem publish_date/);
  });

  it("só inclui os destaques (título/itens do subtítulo) que batem a palavra-chave, não a edição inteira", () => {
    const posts: RawCachedPost[] = [
      {
        slug: "edicao-mista",
        title: "Google lança Gemini 4",
        subtitle: "Anthropic lança Claude Opus 5 | Meta compra startup",
        status: "confirmed",
        publish_date: Date.UTC(2026, 6, 27, 18) / 1000,
      },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].matchedHeadlines, ["Anthropic lança Claude Opus 5"]);
  });

  it("url usa o domínio de marca diar.ia.br, não o slug bruto do Beehiiv", () => {
    const posts: RawCachedPost[] = [
      { slug: "meu-slug", title: "Claude faz algo", status: "confirmed", publish_date: 1753000000 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows[0].url, "https://diar.ia.br/p/meu-slug");
    assert.equal(rows[0].editionSlug, "meu-slug");
  });

  it("ordena por data crescente", () => {
    const posts: RawCachedPost[] = [
      { slug: "b", title: "Claude B", status: "confirmed", publish_date: Date.UTC(2026, 5, 1, 18) / 1000 },
      { slug: "a", title: "Claude A", status: "confirmed", publish_date: Date.UTC(2026, 0, 1, 18) / 1000 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.deepEqual(
      rows.map((r) => r.editionSlug),
      ["a", "b"],
    );
  });

  it("mistura de posts válidos e inválidos: só os válidos entram em rows, cada inválido gera 1 warning", () => {
    const posts: RawCachedPost[] = [
      { slug: "valido", title: "Claude válido", status: "confirmed", publish_date: Date.UTC(2026, 0, 1, 18) / 1000 },
      { title: "Claude sem slug", status: "confirmed", publish_date: 1753000000 },
      { slug: "sem-data", title: "Claude sem data", status: "confirmed" },
      { slug: "irrelevante", title: "Google lança algo", status: "confirmed", publish_date: 1753000000 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].editionSlug, "valido");
    assert.equal(warnings.length, 2);
  });
});

describe("collectHubSources — primarySourceUrls (#4919 Parte A)", () => {
  it("post sem content.free.web: linha sai sem o campo primarySourceUrls", () => {
    const posts: RawCachedPost[] = [
      { slug: "sem-content", title: "Claude faz algo", status: "confirmed", publish_date: 1753000000 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    assert.equal("primarySourceUrls" in rows[0], false);
  });

  it("âncora de texto idêntico casada: primarySourceUrls alinhado por índice com matchedHeadlines, UTM removido", () => {
    const posts: RawCachedPost[] = [
      {
        slug: "com-fonte",
        title: "Claude faz algo",
        status: "confirmed",
        publish_date: 1753000000,
        content: {
          free: {
            web: `<a class="headline" href="https://anthropic.com/index/x?utm_source=diaria.beehiiv.com">Claude faz algo</a>`,
          },
        },
      },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows[0].matchedHeadlines, ["Claude faz algo"]);
    assert.deepEqual(rows[0].primarySourceUrls, ["https://anthropic.com/index/x"]);
  });

  it("regressão do erro medido: manchete sem âncora + link de patrocinador logo depois — sai SEM o campo, nunca herda o link vizinho", () => {
    const posts: RawCachedPost[] = [
      {
        slug: "sem-fonte-com-patrocinador",
        title: "Claude faz algo",
        status: "confirmed",
        publish_date: 1753000000,
        content: {
          free: {
            web: `
              <h3>Claude faz algo</h3>
              <p>Texto sem CTA de aprofundamento.</p>
              <p><a href="https://deel.com/patrocinador?utm_source=diaria.beehiiv.com">Saiba mais sobre a Deel</a></p>
            `,
          },
        },
      },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    // Nenhuma posição achou fonte -> campo inteiro fica ausente (array de
    // só null não carregaria informação nova), nunca o href do patrocinador.
    assert.equal("primarySourceUrls" in rows[0], false);
  });

  it("2 manchetes casadas na mesma edição: 1 encontra âncora, a outra não — array preserva alinhamento com null", () => {
    const posts: RawCachedPost[] = [
      {
        slug: "duas-manchetes",
        title: "Anthropic lança Claude Opus 5",
        subtitle: "Anthropic triplica valuation",
        status: "confirmed",
        publish_date: 1753000000,
        content: {
          free: {
            web: `<a class="headline" href="https://anthropic.com/opus-5?utm_source=diar.ia.br">Anthropic lança Claude Opus 5</a>`,
          },
        },
      },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.deepEqual(rows[0].matchedHeadlines, ["Anthropic lança Claude Opus 5", "Anthropic triplica valuation"]);
    assert.deepEqual(rows[0].primarySourceUrls, ["https://anthropic.com/opus-5", null]);
  });
});

describe("collectHubSources — propagação do override de data (#4803)", () => {
  it("um override presente e válido vence o publish_date bruto na entrada final", () => {
    const posts: RawCachedPost[] = [
      {
        slug: "edicao-antiga",
        title: "Anthropic lança algo antigo",
        status: "confirmed",
        publish_date: Date.UTC(2025, 8, 3, 18, 0, 0) / 1000,
      },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN, {
      overrides: { "edicao-antiga": "2025-06-15" },
      discarded: [],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, "2025-06-15");
    assert.deepEqual(warnings, []);
  });

  it("overridesResult.error vira warning visível, sem bloquear o resto do processamento", () => {
    const posts: RawCachedPost[] = [
      { slug: "edicao-x", title: "Claude X", status: "confirmed", publish_date: Date.UTC(2026, 6, 1, 18) / 1000 },
    ];
    const { rows, warnings } = collectHubSources(posts, PATTERN, {
      overrides: {},
      error: "Unexpected end of JSON input",
      discarded: [],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, "2026-07-01");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /malformado/);
  });

  it("overridesResult.discarded (entrada de formato inválido) vira warning visível", () => {
    const posts: RawCachedPost[] = [
      { slug: "edicao-y", title: "Claude Y", status: "confirmed", publish_date: Date.UTC(2026, 6, 1, 18) / 1000 },
    ];
    const { warnings } = collectHubSources(posts, PATTERN, {
      overrides: {},
      discarded: [`slug "edicao-y": valor de override inválido (esperado "YYYY-MM-DD", recebido "")`],
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /edicao-y/);
  });
});

describe("collectHubSources — editionTitle, caminho ideal (#4918 Conserto 2)", () => {
  it("preenche editionTitle com post.title (já em escopo pra montar destaques)", () => {
    const posts: RawCachedPost[] = [
      { slug: "edicao-x", title: "Anthropic lança algo", status: "confirmed", publish_date: 1753000000 },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].editionTitle, "Anthropic lança algo");
  });
});

describe('backfillEditionTitles (#4918 Conserto 2, "caminho barato") — pure, sem junction data/', () => {
  it("preenche editionTitle a partir do titlesCache quando ausente na linha", () => {
    const rows: HubSourceEntry[] = [
      {
        date: "2025-09-03",
        editionSlug: "brasil-pretende-investir-r-23-bilh-es-em-ia",
        url: "https://diar.ia.br/p/brasil-pretende-investir-r-23-bilh-es-em-ia",
        matchedHeadlines: ["Anthropic triplica valuation"],
      },
    ];
    const titlesCache = {
      "brasil-pretende-investir-r-23-bilh-es-em-ia": {
        title: "Brasil pretende investir R$ 23 bi em IA",
        publishDate: "2025-09-03",
      },
    };
    const filled = backfillEditionTitles(rows, titlesCache);
    assert.equal(filled[0].editionTitle, "Brasil pretende investir R$ 23 bi em IA");
    // Pure: não muta o array/objetos originais.
    assert.equal(rows[0].editionTitle, undefined);
  });

  it("não sobrescreve editionTitle já presente na linha (caminho ideal já rodou)", () => {
    const rows: HubSourceEntry[] = [
      {
        date: "2026-01-01",
        editionSlug: "edicao-1",
        url: "https://diar.ia.br/p/edicao-1",
        matchedHeadlines: ["Manchete"],
        editionTitle: "Título já preenchido",
      },
    ];
    const filled = backfillEditionTitles(rows, { "edicao-1": { title: "Outro título", publishDate: "2026-01-01" } });
    assert.equal(filled[0].editionTitle, "Título já preenchido");
  });

  it("slug ausente do titlesCache: linha fica sem editionTitle (fallback ativo do lado do renderer, sem lançar)", () => {
    const rows: HubSourceEntry[] = [
      {
        date: "2026-01-01",
        editionSlug: "slug-nao-no-cache",
        url: "https://diar.ia.br/p/slug-nao-no-cache",
        matchedHeadlines: ["Manchete"],
      },
    ];
    const filled = backfillEditionTitles(rows, {});
    assert.equal(filled[0].editionTitle, undefined);
  });
});

describe("computeHubSourcesDiff (#5203)", () => {
  it("classifica added/changed/removed/unchanged por editionSlug", () => {
    const oldRows: HubSourceEntry[] = [
      { date: "2026-01-01", editionSlug: "a", url: "https://diar.ia.br/p/a", matchedHeadlines: ["A"] },
      { date: "2026-01-02", editionSlug: "b", url: "https://diar.ia.br/p/b", matchedHeadlines: ["B"] },
      { date: "2026-01-03", editionSlug: "c", url: "https://diar.ia.br/p/c", matchedHeadlines: ["C"] },
    ];
    const newRows: HubSourceEntry[] = [
      { date: "2026-01-01", editionSlug: "a", url: "https://diar.ia.br/p/a", matchedHeadlines: ["A"] }, // unchanged
      { date: "2026-01-02", editionSlug: "b", url: "https://diar.ia.br/p/b", matchedHeadlines: ["B", "B2"] }, // changed
      // "c" ausente -> removed
      { date: "2026-01-04", editionSlug: "d", url: "https://diar.ia.br/p/d", matchedHeadlines: ["D"] }, // added
    ];
    const diff = computeHubSourcesDiff(oldRows, newRows);
    assert.deepEqual(diff.added, ["d"]);
    assert.deepEqual(diff.changed, ["b"]);
    assert.deepEqual(diff.removed, ["c"]);
    assert.equal(diff.unchanged, 1);
  });
});

describe("writeGeneratedHubSources (#5203) — regressão: --dry-run não escreve", () => {
  let tmpDir: string;
  let outPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "generate-hub-sources-"));
    outPath = join(tmpDir, "brasil-regulacao-sources.generated.json");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const preservedRow: HubSourceEntry = {
    date: "2026-07-03",
    editionSlug: "governo-dos-eua-pode-virar-socio-da-openai",
    url: "https://diar.ia.br/p/governo-dos-eua-pode-virar-socio-da-openai",
    matchedHeadlines: ["Gestão lança Matriz de Competências em Inteligência Artificial"],
  };
  const freshRow: HubSourceEntry = {
    date: "2026-08-10",
    editionSlug: "edicao-nova",
    url: "https://diar.ia.br/p/edicao-nova",
    matchedHeadlines: ["Nova manchete"],
  };

  it("com --dry-run: arquivo em disco não muda (cenário exato da issue #5203 — 2 entradas a mão não somem)", () => {
    // Simula o estado commitado: entrada adicionada a mão (#5124), que uma
    // regeneração sem merge apagaria.
    writeGeneratedHubSources(outPath, [preservedRow], { dryRun: false });
    const before = readFileSync(outPath, "utf8");
    const mtimeBefore = statSync(outPath).mtimeMs;

    // Regeneração "fresca" (sem a entrada preservada) rodando em --dry-run
    // NUNCA deveria sobrescrever o arquivo.
    writeGeneratedHubSources(outPath, [freshRow], { dryRun: true });

    const after = readFileSync(outPath, "utf8");
    assert.equal(after, before, "conteúdo do arquivo mudou apesar de --dry-run");
    assert.equal(statSync(outPath).mtimeMs, mtimeBefore, "mtime mudou apesar de --dry-run");
    assert.match(after, /governo-dos-eua-pode-virar-socio-da-openai/);
  });

  it("sem --dry-run: arquivo é sobrescrito normalmente (comportamento pré-#5203 preservado)", () => {
    writeGeneratedHubSources(outPath, [preservedRow], { dryRun: false });
    writeGeneratedHubSources(outPath, [freshRow], { dryRun: false });

    const after = readFileSync(outPath, "utf8");
    assert.doesNotMatch(after, /governo-dos-eua-pode-virar-socio-da-openai/);
    assert.match(after, /edicao-nova/);
  });

  it("com --dry-run e arquivo ainda inexistente: não cria o arquivo", () => {
    writeGeneratedHubSources(outPath, [freshRow], { dryRun: true });
    assert.equal(existsSync(outPath), false);
  });
});

/**
 * #5125 (26/08/2026) — entrada curada à mão sobrevive ao regen.
 *
 * `collectHubSources` só casa `HUB_KEYWORD_PATTERNS` contra
 * `[title, ...subtitle]`; texto de RADAR nunca entra nesse scan, então
 * edição cujo lastro no tema está só no RADAR precisa ser adicionada à mão.
 * Antes destes testes, `runGenerate` sobrescrevia o JSON inteiro sem merge e
 * apagava essas entradas em silêncio — medido em 26/08 como 3 entradas de
 * `brasil-regulacao` (só 2 documentadas no comentário do pattern) — a 3ª
 * entrou pelo próprio commit de regen `03066efd`/#5632 e ninguém atualizou a
 * prosa, que é o modo de falha de um aviso escrito em comentário. Marcação
 * no DADO não depende de ninguém lembrar.
 */
describe("mergeManualHubSources (#5125)", () => {
  const manualRow: HubSourceEntry = {
    date: "2026-06-30",
    editionSlug: "como-ter-acesso-alexa",
    url: "https://diar.ia.br/p/como-ter-acesso-alexa",
    matchedHeadlines: ["Usar óculos com IA ao volante pode pesar no bolso"],
    manual: true,
  };
  const derivedRow: HubSourceEntry = {
    date: "2026-08-19",
    editionSlug: "tse-exige-aviso-em-propaganda-eleitoral-com-ia",
    url: "https://diar.ia.br/p/tse-exige-aviso-em-propaganda-eleitoral-com-ia",
    matchedHeadlines: ["TSE exige aviso em propaganda eleitoral com IA"],
  };

  it("reinjeta a entrada manual que a coleta fresca não redescobriu", () => {
    const merged = mergeManualHubSources([manualRow, derivedRow], [derivedRow]);
    const slugs = merged.map((r) => r.editionSlug);
    assert.ok(
      slugs.includes("como-ter-acesso-alexa"),
      "entrada manual foi apagada pelo regen — é exatamente o bug do #5125",
    );
    assert.equal(merged.length, 2);
  });

  it("mantém a ordem por data crescente de collectHubSources (sem diff espúrio)", () => {
    const merged = mergeManualHubSources([manualRow, derivedRow], [derivedRow]);
    assert.deepEqual(
      merged.map((r) => r.date),
      ["2026-06-30", "2026-08-19"],
    );
  });

  it("quando o pattern REDESCOBRE a entrada, usa a versão fresca mas preserva a marca manual", () => {
    // Cenário real: `collectHubSources` passa a casar uma manchete que antes
    // só existia curada — o dado fresco vence, mas perder `manual: true` faria
    // a entrada voltar a ser apagável se o pattern regredir depois.
    const fresh: HubSourceEntry = { ...manualRow, manual: undefined, matchedHeadlines: ["nova"] };
    delete (fresh as { manual?: true }).manual;
    const merged = mergeManualHubSources([manualRow], [fresh]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0].matchedHeadlines, ["nova"]);
    assert.equal(merged[0].manual, true, "marca manual foi perdida no round-trip");
  });

  it("sem nenhuma entrada manual, devolve a coleta intacta", () => {
    const merged = mergeManualHubSources([derivedRow], [derivedRow]);
    assert.deepEqual(merged, [derivedRow]);
  });

  it("entrada SEM manual:true não é preservada (só curadoria explícita sobrevive)", () => {
    const merged = mergeManualHubSources([derivedRow], []);
    assert.deepEqual(merged, [], "entrada derivada obsoleta deveria sair no regen");
  });
});
