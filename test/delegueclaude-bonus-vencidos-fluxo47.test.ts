/**
 * test/delegueclaude-bonus-vencidos-fluxo47.test.ts (vjpixel/fluxo-criativo#47)
 *
 * Os bônus da 2ª onda da turma "Delegue ao Claude sem programar" (fluxo-criativo#87) valem
 * até 16/01/2027, às 23h59 de Brasília. Depois disso a turma continua à venda
 * pelo mesmo preço, e a página `/produto/delegueclaude` não pode seguir
 * oferecendo bônus vencidos. O HTML marca com `data-bonus` tudo o que fala
 * deles, e o `script.js` remove esses trechos depois do prazo.
 *
 *  1. Fora dos trechos `data-bonus`, a página não cita "16/01" nem as
 *     "10 primeiras compras" (nada sobre os bônus escapa da marcação).
 *  2. Os bônus sem prazo (o guia "As 6 partes de um bom prompt") continuam na página.
 *  3. O script, rodado com o relógio antes do prazo, não remove nada; depois
 *     do prazo, remove todos os trechos marcados; `?fim_bonus=1` simula o depois.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { FIM_BONUS_2A_ONDA_MS, SESSAO_1H_DISPONIVEL } from "../scripts/lib/shared/hotmart-boas-vindas.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = resolve(ROOT, "workers/site/public/produto/delegueclaude");
const html = readFileSync(resolve(DIR, "index.html"), "utf8");
const script = readFileSync(resolve(DIR, "script.js"), "utf8");

/** Tira do HTML os elementos marcados com data-bonus (span e li, sem aninhamento). */
function semBonus(source: string): string {
  return source
    .replace(/<span data-bonus(?: data-sessao)?>[\s\S]*?<\/span>/g, "")
    .replace(/<li class="bonus" data-bonus(?: data-sessao)?>[\s\S]*?<\/li>/g, "");
}

/** Roda o script.js com o relógio e a URL dados; devolve quantos elementos foram removidos. */
function rodar(agora: string, search = "", alvo = "[data-bonus]"): number {
  let removidos = 0;
  const marcados = Array.from({ length: 8 }, () => ({ remove: () => { removidos++; } }));
  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() { return RealDate.parse(agora); }
  }
  const context = {
    URL,
    URLSearchParams,
    Date: FakeDate,
    window: { location: { search }, __DIA_INTERNO__: true, addEventListener() {} },
    document: {
      documentElement: { scrollHeight: 1 },
      querySelectorAll: (sel: string) => (sel === alvo ? marcados : []),
    },
  };
  vm.runInNewContext(script, context);
  return removidos;
}

describe("delegueclaude: bônus vencidos depois de 16/01 (fluxo-criativo#47, #87)", () => {
  it("todo trecho com o prazo dos bônus está marcado com data-bonus", () => {
    assert.ok(html.includes("data-bonus"), "a página deveria marcar os trechos dos bônus");
    const resto = semBonus(html);
    assert.ok(!/21\/12|16\/01/.test(resto), "sobrou prazo de bônus fora de data-bonus");
    assert.ok(!/20 primeiras|10 primeiras/.test(resto), "sobrou a sessão das primeiras compras fora de data-bonus");
  });

  it("os bônus sem prazo continuam na página", () => {
    assert.match(semBonus(html), /guia "As 6 partes de um bom prompt", em PDF/);
    assert.match(semBonus(html), /A turma não tem limite de vagas\./);
  });

  it("antes do prazo, nada é removido", () => {
    assert.equal(rodar("2027-01-16T23:59:00-03:00"), 0);
  });

  it("depois do prazo, todos os trechos marcados saem", () => {
    assert.equal(rodar("2027-01-17T00:00:01-03:00"), 8);
  });

  it("a sessão de 1 hora sai sozinha quando as 10 compras acabam, e a ficha fica (fluxo-criativo#87)", () => {
    assert.equal(rodar("2027-01-10T12:00:00-03:00", "", "[data-sessao]"), SESSAO_1H_DISPONIVEL ? 0 : 8);
    assert.equal(rodar("2027-01-10T12:00:00-03:00", "?fim_sessao=1", "[data-sessao]"), 8);
    const semSessao = html.replace(/<(span|li)[^>]* data-sessao>[\s\S]*?<\/\1>/g, "");
    assert.ok(!/sessão individual|10 primeiras/i.test(semSessao) && semSessao.includes("ficha de planejamento"));
  });

  it("página e e-mail desligam a sessão juntos, e o prazo é o mesmo", () => {
    assert.ok(script.includes(`const SESSAO_1H_DISPONIVEL = ${SESSAO_1H_DISPONIVEL};`));
    const prazo = script.match(/BONUS_ATE = Date\.parse\("([^"]+)"\)/)![1]!;
    assert.equal(Date.parse(prazo) + 999, FIM_BONUS_2A_ONDA_MS);
  });

  it("?fim_bonus=1 simula o depois, para conferir a página antes do prazo", () => {
    assert.equal(rodar("2026-12-16T12:00:00-03:00", "?fim_bonus=1"), 8);
  });
});
