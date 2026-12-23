/**
 * test/box-cliques-16309.test.ts
 *
 * #16309: o ranking das caixas saía zerado (envio errado do dia, snippet que
 * não é caixa, rodapé somado).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildBoxClickReport,
  findPostForEdition,
  formatAllZeroClicksWarning,
  loadUnifiedPostsCache,
  parseSnippetContent,
  readEditionBroadcastRef,
  sumClicksForUrl,
  type PostCacheLike,
} from "../scripts/box-click-report.ts";

const APOIO = "https://apoia.se/diaria?utm_source=newsletter&utm_medium=email&utm_campaign=apoio-divulgacao";
const RODAPE = "https://apoia.se/diaria?utm_source=newsletter&utm_medium=email&utm_campaign=apoio-rodape";
const click = (url: string, n: number) => ({
  url,
  unique_clicks: n,
  click_to_delivery_rate: 0,
  click_to_open_rate: 0,
});

/** Grava um broadcast no cache Kit, no shape do `kit-sync.ts`. */
function broadcast(dir: string, id: number, subject: string, at: string, isPublic: boolean, recipients: number, clicks: unknown[]) {
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      subject,
      status: "completed",
      public: isPublic,
      published_at: at,
      send_at: at,
      clicks,
      stats: { recipients, emails_opened: recipients, click_rate: 0, unsubscribes: 0 },
    }),
  );
}

/** Dia 22/12: a edição, o teste da seguinte e um automático (o mais recente). */
function dayCache() {
  const root = mkdtempSync(join(tmpdir(), "box-16309-"));
  const kit = join(root, "kit");
  mkdirSync(kit, { recursive: true });
  broadcast(kit, 1, "Edição do dia", "2026-12-22T09:00:00Z", true, 825, [click(APOIO, 9), click(RODAPE, 4)]);
  broadcast(kit, 2, "[teste] Edição de amanhã", "2026-12-22T23:00:00Z", false, 1, []);
  broadcast(kit, 3, "Ainda queria te ouvir", "2026-12-22T12:32:00Z", false, 2, []);
  const posts = loadUnifiedPostsCache(join(root, "sem-beehiiv"), kit);
  return { root, posts };
}

describe("#16309 associação edição -> envio", () => {
  const { root, posts } = dayCache();
  const subjectOf = (p: PostCacheLike | null) => p?.subject;

  it("dia com edição, teste e e-mail automático usa a edição", () => {
    assert.equal(subjectOf(findPostForEdition("261222", posts)), "Edição do dia");
  });

  it("o id gravado pelo Stage 5 vence, mesmo com a data diferente", () => {
    assert.equal(subjectOf(findPostForEdition("261223", posts, { broadcastId: 1 })), "Edição do dia");
  });

  it("id fora do cache: cai no assunto/destinatários do dia; sem envio público, null", () => {
    assert.equal(subjectOf(findPostForEdition("261222", posts, { broadcastId: 999 })), "Edição do dia");
    assert.equal(findPostForEdition("261222", posts.filter((p) => p.broadcast_id !== 1)), null);
  });

  it("dois envios públicos no dia: assunto, depois destinatários", () => {
    const aula: PostCacheLike = { publish_date: posts[0].publish_date, subject: "Aula", public: true, stats: { email: { recipients: 1190 } } };
    assert.equal(subjectOf(findPostForEdition("261222", [...posts, aula], { subject: "Edição do dia" })), "Edição do dia");
    assert.equal(subjectOf(findPostForEdition("261222", [...posts, aula])), "Aula");
  });

  it("lê o broadcast_id de _internal/; sem o arquivo, {}", () => {
    const dir = join(root, "261222");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    assert.deepEqual(readEditionBroadcastRef(dir), {});
    writeFileSync(join(dir, "_internal", "newsletter-kit-published.json"), '{"broadcast_id":1,"subject":"x"}');
    assert.deepEqual(readEditionBroadcastRef(dir), { broadcastId: 1, subject: "x" });
  });
});

describe("#16309 caixa certa e sem o rodapé", () => {
  const snippet = (file: string, body: string) => parseSnippetContent(file, `<!--\nnome: ${file}\n-->\n${body}\n`);

  it("link do apoio vai para apoio-divulgacao.md, e o clique do rodapé não conta", () => {
    const { posts } = dayCache();
    const snippets = [
      // mesma base, fora da seleção: e-mail de onboarding e o "Para encerrar"
      snippet("encerramento-social-apoio.md", `[apoia.se](${RODAPE})`),
      snippet("onboarding-3.md", "[apoie](https://apoia.se/diaria)"),
      snippet("apoio-divulgacao.md", `[Apoiar](${APOIO})`),
    ];
    const md = `**DESTAQUE 1 | A**\n\n[T](https://d1.com)\n\n---\n\n**📣 Apoie**\n\n[Apoiar](${APOIO})\n\n---\n\n**DESTAQUE 2 | B**\n\n[U](https://d2.com)\n`;
    const report = buildBoxClickReport({
      aammddList: ["261222"],
      readReviewedMd: () => md,
      snippets,
      findPost: (a) => findPostForEdition(a, posts),
    });
    assert.deepEqual(
      report.rows.map((r) => [r.snippet, r.total_unique_verified_clicks]),
      [["apoio-divulgacao.md", 9]],
    );
  });

  it("mesma URL completa em duas caixas: decide o texto do box", () => {
    const url = "https://clarice.ai/precos-planos?via=diaria";
    const snippets = [
      snippet("clarice-black-friday-news65.md", `Black Friday: cupom NEWS65 com desconto histórico\n\n[Quero](${url})`),
      snippet("clarice-divulgacao.md", `Revise seus textos em português com a Clarice\n\n[Quero](${url})`),
    ];
    const md = `**DESTAQUE 1 | A**\n\n[T](https://d1.com)\n\n---\n\n**📣 Clarice**\n\nRevise seus textos em português com a Clarice\n\n[Quero](${url})\n\n---\n\n**DESTAQUE 2 | B**\n\n[U](https://d2.com)\n`;
    const report = buildBoxClickReport({ aammddList: ["261222"], readReviewedMd: () => md, snippets, findPost: () => null });
    assert.deepEqual(report.rows.map((r) => r.snippet), ["clarice-divulgacao.md"]);
  });

  it("wa.me: o botão de compartilhar a edição não conta para o box de convite", () => {
    const convite = "https://wa.me/?text=Eu+leio+a+diar.ia.br";
    const clicks = [
      { url: "https://wa.me/?text=Eu%20leio%20a%20diar.ia.br", email: { unique_verified_clicks: 3 } },
      { url: "https://wa.me/?text=Titulo%20da%20edicao", email: { unique_verified_clicks: 16 } },
    ];
    assert.equal(sumClicksForUrl(convite, clicks).unique_verified_clicks, 3);
  });

  it("avisa quando o ranking inteiro está zerado", () => {
    assert.match(formatAllZeroClicksWarning([0, 0]), /TODAS as 2 caixas/);
    assert.equal(formatAllZeroClicksWarning([0, 1]), "");
    assert.equal(formatAllZeroClicksWarning([]), "");
  });
});
