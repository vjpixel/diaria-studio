import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
      const preexisting = "{{ subscriber.apoiador_token }}";
      assert.equal(appendApoioPrefFooter(preexisting, { enabled: true, paginaApoiador: true }).html, preexisting);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
