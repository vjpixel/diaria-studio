/**
 * Restos do /evento/delegueclaude achados pelo review diário:
 * - #15211: o abandono do formulário disparava em `visibilitychange → hidden`,
 *   então trocar de app para copiar o WhatsApp contava como abandono.
 * - #15212: `/confirmado` seguia dizendo "Passo 3 de 3" e "E-mail confirmado"
 *   depois que o fluxo virou 2 passos sem confirmação de e-mail (#15193).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = resolve(ROOT, "workers/site/public/evento/delegueclaude");
const read = (p: string) => readFileSync(resolve(DIR, p), "utf8");

describe("#15211 — abandono do formulário só em pagehide", () => {
  const html = read("index.html");

  it("FormAbandono continua ligado ao pagehide", () => {
    assert.match(html, /addEventListener\('pagehide',\s*sair\)/);
  });

  it("nenhum visibilitychange chama sair (troca de aba não é abandono)", () => {
    assert.ok(!/visibilitychange/.test(html), "visibilitychange voltou a disparar o abandono");
  });
});

describe("#15212 — /confirmado sem passo nem confirmação de e-mail", () => {
  const html = read("confirmado/index.html");

  it("não cita passo nem e-mail confirmado", () => {
    assert.ok(!/Passo \d de \d/.test(html), "rótulo de passo no /confirmado");
    assert.ok(!/E-mail confirmado/i.test(html), "texto de e-mail confirmado no /confirmado");
  });

  it("segue levando ao grupo de avisos", () => {
    assert.match(html, /chat\.whatsapp\.com\//);
  });

  it("o comentário do medicao.js não descreve mais Confirmado como clique no link do e-mail", () => {
    assert.ok(!/Confirmado \(a pessoa clicou no link do e-mail\)/.test(read("assets/medicao.js")));
  });
});
