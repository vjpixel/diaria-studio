/**
 * #16411 / #16429: o texto das páginas do site não pode prometer menos do que
 * o código envia. Varredura em `workers/site/public`: página com formulário
 * que passa `em`/`ph`/`fn` ao `fbq`, e página que envia `vid`, precisam do
 * link da política de privacidade.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { renderPrivacyPage } from "../workers/arquivo/src/render-privacy.ts";

const PUBLIC = fileURLToPath(new URL("../workers/site/public", import.meta.url));
const LINK = 'href="https://arquivo.diar.ia.br/privacidade"';

/** HTML da página e o mesmo HTML somado aos scripts locais que ela carrega. */
function paginas(): { rota: string; html: string; codigo: string }[] {
  return readdirSync(PUBLIC, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".html"))
    .map((f) => {
      const arquivo = join(PUBLIC, f);
      const html = readFileSync(arquivo, "utf8");
      const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"?#]+\.js)[^"]*"/g)]
        .map((m) => m[1])
        .filter((src) => !/^(https?:)?\/\//.test(src))
        .map((src) => (src.startsWith("/") ? join(PUBLIC, src) : join(arquivo, "..", src)))
        .filter((p) => existsSync(p))
        .map((p) => readFileSync(p, "utf8"));
      return { rota: relative(PUBLIC, arquivo).split(sep).join("/"), html, codigo: [html, ...scripts].join("\n") };
    });
}

const PASSA_DADO_AO_PIXEL = /[{,]\s*(em|ph|fn)\s*[:,}]|\.(em|ph|fn)\s*=[^=]/; // inclui a forma curta `{ em, ph }`
const ENVIA_VID = /[{,]\s*vid\s*[:,}]|[?&]vid=/;

describe("#16411/#16429: texto de privacidade das páginas do site", () => {
  const todas = paginas();

  it("formulário que passa em/ph/fn ao fbq tem o link da política", () => {
    const alvo = todas.filter((p) => /<form\b/.test(p.html) && /\bfbq\b/.test(p.codigo) && PASSA_DADO_AO_PIXEL.test(p.codigo));
    assert.ok(alvo.some((p) => p.rota === "evento/delegueclaude/index.html"), "varredura não achou a página da aula");
    for (const p of alvo) {
      assert.ok(p.html.includes(LINK), `${p.rota}: falta o link da política de privacidade`);
      assert.doesNotMatch(p.html, /ficam só com a diar\.ia\.br|só para os avisos/i, p.rota);
      assert.match(p.html, /medir e direcionar nossos anúncios na Meta/, `${p.rota}: não avisa medição e direcionamento na Meta`);
      assert.doesNotMatch(p.html, /medir (os |nossos )?anúncios/i, `${p.rota}: fala só em medir`);
    }
  });

  it("página que envia vid não diz 'nenhum dado seu' e tem o link da política", () => {
    const alvo = todas.filter((p) => ENVIA_VID.test(p.codigo));
    assert.ok(alvo.some((p) => p.rota === "quiz/nivel-ia/index.html"), "varredura não achou o quiz");
    for (const p of alvo) {
      assert.doesNotMatch(p.codigo, /nenhum dado seu/i, p.rota);
      assert.ok(p.html.includes(LINK), `${p.rota}: falta o link da política de privacidade`);
    }
  });

  it("a política descreve os dois usos", () => {
    const politica = renderPrivacyPage();
    assert.match(politica, /o telefone e o primeiro nome também são enviados à Meta/);
    assert.match(politica, /Direcionar nossos anúncios na Meta: usamos dados de visitas e cadastros e listas de assinantes/);
    assert.match(politica, /A Meta também recebe dados para direcionar esses anúncios/);
    assert.match(politica, /medir se os anúncios geram cadastros e direcionar nossos anúncios/);
    assert.match(politica, /em forma de hash, para medir e direcionar nossos anúncios/);
    assert.match(politica, /no caso da Meta, para direcionar nossos anúncios/);
    // A tag do Google só mede (#16888); a proibição vale para o que vai à Meta.
    const semFraseDoGoogle = politica.replace(/a tag do Google pode enviá-lo ao Google em forma de hash, para medir os anúncios\./, "");
    assert.doesNotMatch(semFraseDoGoogle, /só para medir|para medir os anúncios|nem cedemos/);
    assert.match(politica, /código da visita\) e pode ser ligado à sua inscrição/);
  });

  it("#16534: identificador próprio, visita por navegador, prazo da aula, cursos e Drive", () => {
    const politica = renderPrivacyPage();
    assert.match(politica, /esse identificador próprio também é enviado a ela/);
    assert.match(politica, /a visita também é registrada por navegador/);
    assert.doesNotMatch(politica, /páginas vistas, em forma agregada/);
    assert.match(politica, /só em uma aula, guardamos nome, e-mail, WhatsApp e tipo de aparelho até você pedir a exclusão/);
    assert.match(politica, /da newsletter, das nossas aulas e dos nossos cursos/);
    assert.match(politica, /<strong>Google Drive<\/strong> — guarda cópias de trabalho dos dados de assinantes/);
  });

  it("#16810/#16888: identificador no cadastro, inscritos no Drive, backups na exclusão e hash do Google", () => {
    const politica = renderPrivacyPage();
    assert.match(politica, /quando existe, também é guardado junto do seu cadastro e enviado à Meta com esses dados/);
    assert.match(politica, /href="#cookies"/);
    assert.match(politica, /<h2 id="cookies">/);
    assert.match(politica, /dados de assinantes e de inscritos nas nossas aulas/);
    assert.match(politica, /com algumas exceções: o endereço na lista de supressão, que impede novos envios; registros de apoio e de compra; mensagens trocadas com você; e registros técnicos e de controle/);
    assert.match(politica, /Cópias de segurança e versões antigas de arquivos podem continuar guardadas por mais tempo/);
    assert.match(politica, /a tag do Google pode enviá-lo ao Google em forma de hash/);
  });
});
