/**
 * #14943 — o card sob demanda do semanal (RADAR) recomposto em outro tamanho
 * de fonte subia na MESMA chave KV do anterior (`img-{AAMMDD}-{id}-4x5.jpg`),
 * e a URL já cacheada em `06-public-images.json` (e já agendada em post)
 * passava a servir o card novo. O nome do arquivo (que vira a chave KV) agora
 * leva o tamanho de fonte, como o sufixo `-swipe` já fazia para a seta.
 *
 * O gerador real (`defaultSectionCardGenerator`) chama API paga e nunca roda
 * em teste: a cobertura é a função pura do nome + a conferência de que o
 * gerador a usa.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sectionCardFileName, syntheticDestaqueIdFor } from "../scripts/lib/weekly-instagram-ondemand-card.ts";
import { cloudflareKvKey } from "../scripts/lib/cloudflare-kv-key.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const kvKeyOf = (file: string) => cloudflareKvKey("data/editions/261207", file.slice("04-".length));

describe("sectionCardFileName (#14943)", () => {
  const id = syntheticDestaqueIdFor("https://exemplo.com/radar-item");

  it("dois tamanhos de fonte geram arquivos e chaves KV diferentes", () => {
    assert.notEqual(sectionCardFileName(id, 64), sectionCardFileName(id, 72));
    assert.notEqual(kvKeyOf(sectionCardFileName(id, 64)), kvKeyOf(sectionCardFileName(id, 72)));
    assert.notEqual(kvKeyOf(sectionCardFileName(id, 64, true)), kvKeyOf(sectionCardFileName(id, 72, true)));
  });

  it("tamanho fixo não colide com o card sem tamanho, e a seta segue separada", () => {
    const names = new Set([
      sectionCardFileName(id),
      sectionCardFileName(id, undefined, true),
      sectionCardFileName(id, 72),
      sectionCardFileName(id, 72, true),
    ]);
    assert.equal(names.size, 4);
  });

  it("sem tamanho e sem seta, o nome de antes vale igual (card já no KV continua achável)", () => {
    assert.equal(sectionCardFileName(id), `04-${id}-4x5.jpg`);
    assert.equal(sectionCardFileName(id, undefined, true), `04-${id}-4x5-swipe.jpg`);
    assert.equal(sectionCardFileName(id, 72, true), `04-${id}-4x5-fs72-swipe.jpg`);
  });

  it("o gerador real monta o arquivo/chave KV por sectionCardFileName, com o tamanho de fonte", () => {
    const src = readFileSync(resolve(ROOT, "scripts/lib/weekly-instagram-ondemand-card.ts"), "utf8");
    const start = src.indexOf("export const defaultSectionCardGenerator");
    const end = src.indexOf("export interface SectionCardResolution");
    assert.ok(start > 0 && end > start, "corpo do defaultSectionCardGenerator não encontrado");
    const body = src.slice(start, end);
    assert.match(body, /sectionCardFileName\(destaqueId, fontSizeOverride,/);
    assert.doesNotMatch(body, /`04-\$\{destaqueId\}-4x5/);
  });
});
