/**
 * #16101 — quarta passada na limpeza do texto do post de feed do LinkedIn semanal (#16094, #16099).
 * Um teste por item da issue, todos falham sem o fix:
 *   1. rótulo de expandir colado na última hashtag não vira `text-differs`;
 *   2. hashtag trocada/ausente e link a mais/a menos viram `text-differs` (hashtag normalizada nos dois lados);
 *   3. "#" solto no fim de linha não engole a primeira palavra do parágrafo seguinte.
 *
 * FIXTURE: o texto revisado é o REAL do ciclo 26w51 (`data/weekly/26w51/_internal/ln-feed-post.txt`). Não existe
 * captura real do `innerText` de um post publicado em `data/` (só os JSON de veredito da conferência), então as
 * RENDERIZAÇÕES do LinkedIn abaixo (`hashtag#X`, "…ver mais" colado, "#\nX") são SINTÉTICAS, montadas a partir da
 * lista da issue. Marcadas como sintéticas de propósito: não são DOM capturado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  auditFeedPostMention,
  cleanFeedDiffText,
  type FeedMentionDom,
  type FeedMentionOrigin,
  type FeedMentionTarget,
} from "../scripts/lib/linkedin-feed-mention-audit.ts";

const TARGET: FeedMentionTarget = { name: "diar.ia.br", urn: "urn:li:organization:110742958" };
const COMPANY = [{ text: "diar.ia.br", base: "https://www.linkedin.com/company/diar.ia.br/" }];

// REAL (26w51): texto revisado, terminado em hashtags.
const REVISADO_26W51 = [
  "Toda semana, eu trago aqui as três notícias de IA em que os leitores da minha newsletter mais clicaram na semana anterior:",
  "Dos 21 grupos hackers que o The New York Times entrevistou, 14 admitem usar ChatGPT, Claude e outras IAs para achar falhas, escrever código malicioso e vasculhar arquivos roubados. Um deles invadiu um hospital rural nos Estados Unidos e usou IA para localizar fotos íntimas de pacientes e cobrar resgate.",
  "A Câmara aprovou, por 298 votos a 154, a urgência do Marco Legal da IA, sem que exista relatório. O projeto pode ir direto ao plenário, sem passar pelas comissões.",
  "Das 18.095 atividades de trabalho que a consultoria Mondoré analisou, 56% têm potencial para IA, mas só 26% já aparecem em conversas reais com o Claude. O estudo cobre 894 cargos, e em nenhum deles a IA faz tudo sozinha.",
  "No artigo, tem o resumo de cada uma e um guia prático para usar IA no dia a dia sem expor seus dados.",
  'As três saíram na @diar.ia.br, a newsletter de IA que escrevo e mando por e-mail todo dia útil. São 5 minutos por dia, e é grátis. Para assinar, clique em "Veja minha newsletter", logo abaixo do meu nome.',
  "#InteligenciaArtificial #SegurancaDigital #Trabalho #Regulacao",
].join("\n\n");

const CORPO = REVISADO_26W51.split("\n\n#InteligenciaArtificial")[0].replace("@diar.ia.br", "diar.ia.br");
const TAGS = ["InteligenciaArtificial", "SegurancaDigital", "Trabalho", "Regulacao"];

const audit = (text: string, source = REVISADO_26W51, origin: FeedMentionOrigin = "published") =>
  auditFeedPostMention({ sourceText: source, dom: { text, anchors: COMPANY, origin } as FeedMentionDom, target: TARGET });

describe("item 1: rótulo de expandir colado na última hashtag (#16101)", () => {
  const labels = ["…ver mais", "...ver mais", "…see more", "...see more", "…ver menos", "…see less", "…mais", "...more"];
  for (const label of labels) {
    it(`#Regulacao${label} (SINTÉTICO) não gera text-differs`, () => {
      const tags = TAGS.map((t) => `#${t}`).join(" ") + label;
      const r = audit(`${CORPO}\n\n${tags}`);
      assert.equal(r.status, "mention", r.message);
      assert.equal(r.ok, true);
    });
  }
  it("rótulo separado por espaço e por 'hashtag#' (SINTÉTICO) também passa", () => {
    const tags = TAGS.map((t) => `hashtag#${t}`).join(" ");
    for (const tail of [`${tags} ...ver mais`, `${tags}…see more`, `${tags}\n…ver mais`, `${tags} ver menos`, `${tags} see less`]) {
      const r = audit(`${CORPO}\n\n${tail}`);
      assert.equal(r.status, "mention", `${JSON.stringify(tail)}: ${r.message}`);
    }
  });
  it("URL colada no rótulo também não sobra com 'mais'", () => {
    const src = `${REVISADO_26W51}\n\nhttps://diar.ia.br/semanal`;
    const r = audit(`${CORPO}\n\n${TAGS.map((t) => `#${t}`).join(" ")}\n\nhttps://diar.ia.br/semanal…ver mais`, src);
    assert.equal(r.status, "mention", r.message);
  });
  it("a palavra 'mais' no fim de uma frase do editor continua valendo (hashtag depois)", () => {
    assert.equal(cleanFeedDiffText("Quem quer saber mais #IA").includes("mais"), true);
    assert.equal(cleanFeedDiffText("#IA…ver mais").includes("mais"), false);
  });
});

describe("item 2: hashtag e URL divergentes (#16101)", () => {
  it("hashtag, 'hashtag#X' e '#\\nX' viram o mesmo token", () => {
    const a = cleanFeedDiffText("texto #IA").split(/\s+/);
    for (const v of ["texto hashtag#IA", "texto\n#\nIA", "texto hashtag\n#\nIA", "texto hashtag#\nIA"]) {
      assert.deepEqual(cleanFeedDiffText(v).split(/\s+/).filter(Boolean), a.filter(Boolean), JSON.stringify(v));
    }
  });
  it("as quatro formas de renderizar a mesma hashtag (SINTÉTICO) passam", () => {
    const forms = [TAGS.map((t) => `#${t}`), TAGS.map((t) => `hashtag#${t}`), TAGS.map((t) => `#\n${t}`), TAGS.map((t) => `hashtag#\n${t}`)];
    for (const f of forms) {
      const r = audit(`${CORPO}\n\n${f.join(" ")}`);
      assert.equal(r.status, "mention", `${JSON.stringify(f)}: ${r.message}`);
    }
  });
  it("post sem as hashtags sai text-differs", () => {
    const r = audit(CORPO);
    assert.equal(r.status, "text-differs", r.message);
    assert.equal(r.ok, false);
    assert.match((r.textDiff ?? []).join(" "), /#InteligenciaArtificial/);
  });
  it("hashtag trocada sai text-differs", () => {
    const r = audit(`${CORPO}\n\n#InteligenciaArtificial #SegurancaDigital #Trabalho #Politica`);
    assert.equal(r.status, "text-differs", r.message);
    assert.match((r.textDiff ?? []).join(" "), /#Regulacao/);
  });
  it("hashtag a mais sai text-differs", () => {
    const r = audit(`${CORPO}\n\n${TAGS.map((t) => `#${t}`).join(" ")} #Extra`);
    assert.equal(r.status, "text-differs", r.message);
  });
  it("link a mais sai text-differs; link a menos também", () => {
    const tags = TAGS.map((t) => `#${t}`).join(" ");
    const a = audit(`${CORPO}\n\nhttps://exemplo.com/novo\n\n${tags}`);
    assert.equal(a.status, "text-differs", a.message);
    const src = `${REVISADO_26W51}\n\nhttps://diar.ia.br/semanal`;
    const b = audit(`${CORPO}\n\n${TAGS.map((t) => `#${t}`).join(" ")}`, src);
    assert.equal(b.status, "text-differs", b.message);
  });
  it("LIMITAÇÃO declarada: link encurtado (lnkd.in) no lugar do revisado não é acusado", () => {
    const src = `${REVISADO_26W51}\n\nhttps://diar.ia.br/semanal`;
    const r = audit(`${CORPO}\n\n${TAGS.map((t) => `#${t}`).join(" ")}\n\nhttps://lnkd.in/abc123`, src);
    assert.equal(r.status, "mention", r.message);
  });
  it("diálogo: o mesmo veredito, e texto completo", () => {
    const r = audit(CORPO, REVISADO_26W51, "dialog");
    assert.equal(r.ok, false);
    assert.notEqual(r.status, "mention");
  });
});

describe("item 3: '#' solto no fim de linha (#16101)", () => {
  it("não engole a primeira palavra do parágrafo seguinte", () => {
    const t = cleanFeedDiffText("Fim do texto #\nPróximo parágrafo aqui");
    assert.match(t, /Próximo parágrafo aqui/);
  });
  it("divergência nessa palavra é acusada", () => {
    const src = "Veja @diar.ia.br e fim do texto #\nPróximo parágrafo aqui para todos nós";
    const ok = auditFeedPostMention({ sourceText: src, dom: { text: "Veja diar.ia.br e fim do texto #\nPróximo parágrafo aqui para todos nós", anchors: COMPANY, origin: "published" }, target: TARGET });
    assert.equal(ok.status, "mention", ok.message);
    const bad = auditFeedPostMention({ sourceText: src, dom: { text: "Veja diar.ia.br e fim do texto #\nOutro parágrafo aqui para todos nós", anchors: COMPANY, origin: "published" }, target: TARGET });
    assert.equal(bad.status, "text-differs", bad.message);
  });
  it("'#\\nIA' depois de outra hashtag ou abrindo a linha continua sendo hashtag", () => {
    assert.deepEqual(cleanFeedDiffText("#IA #\nNotícias").split(/\s+/).filter(Boolean), ["#IA", "#Notícias"]);
    assert.deepEqual(cleanFeedDiffText("texto\n#\nIA").split(/\s+/).filter(Boolean), ["texto", "#IA"]);
  });
});
