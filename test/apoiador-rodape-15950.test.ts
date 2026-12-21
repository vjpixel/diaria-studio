import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APOIO_PREF_FOOTER_MARKER,
  appendApoioPrefFooter,
  buildApoioPrefFooterHtml,
  resolveApoioPreferenciasConfig,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import { withApoioPrefFooter } from "../scripts/lib/apoio-preferencias-store.ts";

describe("#15950: rodapé unificado com rollout explícito", () => {
  it("preserva o destino antigo até a ativação e rejeita flags inválidas", () => {
    assert.doesNotMatch(buildApoioPrefFooterHtml(), /apoiador\.diar/);
    for (const value of ["true", 1, null, {}]) {
      assert.equal(resolveApoioPreferenciasConfig({ pagina_apoiador: value }).ok, false);
    }
    const parsed = resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"], pagina_apoiador: true });
    assert.ok(parsed.ok);
    assert.equal(parsed.config.paginaApoiador, true);
  });

  it("prioriza o token único e conserva o rodapé antigo no ramo de compatibilidade", () => {
    const block = buildApoioPrefFooterHtml(true);
    assert.ok(block.startsWith("{% if subscriber.apoiador_token != blank %}"));
    const [primary, fallback] = block.split("{% else %}");
    assert.match(primary, /href="https:\/\/apoiador\.diar\.ia\.br\/\?t={{ subscriber\.apoiador_token }}"/);
    assert.match(primary, /Seus benefícios e preferências de e-mail/);
    assert.equal(fallback, `${buildApoioPrefFooterHtml()}{% endif %}`);
    assert.doesNotMatch(block, /subscriber\.(?:email_address|voto_token)|→|←/);
  });

  it("o publicador lê a ativação da config e insere o bloco uma única vez", () => {
    const root = mkdtempSync(join(tmpdir(), "apoiador-rodape-"));
    try {
      writeFileSync(join(root, "platform.config.json"), JSON.stringify({
        apoio_preferencias: { enabled: true, piloto_niveis: ["patrono"], pagina_apoiador: true },
      }));
      const original = "<html><body><p>Conteúdo</p></body></html>";
      const html = withApoioPrefFooter(root, original, () => {});
      assert.match(html, /subscriber\.apoiador_token/);
      assert.ok(html.indexOf("{% if") < html.indexOf("</body>"));
      assert.equal(withApoioPrefFooter(root, html, () => {}), html);
      assert.equal(appendApoioPrefFooter(original, { enabled: false, paginaApoiador: true }).html, original);
      const preexisting = `<p>oi</p>${APOIO_PREF_FOOTER_MARKER}`;
      assert.equal(appendApoioPrefFooter(preexisting, { enabled: true, paginaApoiador: true }).html, preexisting);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#16045: o rodapé é detectado pelo bloco, não por merge tag", () => {
  const cfg = { enabled: true, paginaApoiador: true } as const;

  it("corpo com link do gate (merge tag do token) ainda recebe o rodapé", () => {
    const body = `<p><a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?t={{ subscriber.apoiador_token }}">Abrir</a></p>`;
    const out = appendApoioPrefFooter(body, cfg);
    assert.notEqual(out.placement, "skipped");
    assert.ok(out.html.includes(APOIO_PREF_FOOTER_MARKER));
    assert.ok(out.html.includes("Seus benefícios e preferências de e-mail"));
  });

  it("corpo com o link do token de conteúdo e do token de preferências também recebe", () => {
    const body = `<a href="x?t={{ subscriber.apoiador_conteudo_token }}">a</a><a href="y?t={{ subscriber.pref_token }}">b</a>`;
    assert.notEqual(appendApoioPrefFooter(body, cfg).placement, "skipped");
    assert.notEqual(appendApoioPrefFooter(body, { enabled: true }).placement, "skipped");
  });

  it("corpo que já tem o rodapé não o duplica, com a página ligada ou não", () => {
    for (const c of [cfg, { enabled: true }] as const) {
      const once = appendApoioPrefFooter("<html><body><p>oi</p></body></html>", c);
      const twice = appendApoioPrefFooter(once.html, c);
      assert.equal(twice.placement, "skipped");
      assert.equal(twice.html, once.html);
    }
  });
});
