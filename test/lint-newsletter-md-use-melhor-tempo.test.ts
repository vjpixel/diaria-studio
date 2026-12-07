/**
 * lint-newsletter-md-use-melhor-tempo.test.ts (#2372, invertido no #14718)
 *
 * Desde o #14718 (pedido do editor, edição 261204) o USE MELHOR não mostra
 * mais o tempo estimado: o check `--check use-melhor-tempo` acusa o item que
 * AINDA traz "(N min)", e `stripUseMelhorTempo` é o que a pipeline usa pra
 * tirá-lo. Testa o regex, o strip, o helper puro e o CLI.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  checkUseMelhorSemTempo,
  stripUseMelhorTempo,
  USE_MELHOR_TEMPO_RE,
} from "../scripts/lint-newsletter-md.ts";
import { hasUseMelhorTempoEstimate } from "../scripts/lib/lint-checks/use-melhor-tempo.ts"; // #14822

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SECTION_HEADER = "**🛠️ USE MELHOR**";

function makeUseMelhorItem(title: string, url: string, desc: string): string {
  return `**[${title}](${url})**\n${desc}\n`;
}

/**
 * Formato CANÔNICO de produção (#2396): link + descrição na MESMA linha.
 * Ex: `**[Título](URL)** Descrição... (5 min)`
 * Validado em 260615–260619 como o formato real de produção.
 */
function makeUseMelhorItemInline(title: string, url: string, desc: string): string {
  return `**[${title}](${url})** ${desc}\n`;
}

function wrapInUseMelhor(items: string): string {
  return `${SECTION_HEADER}\n\n${items}\n---\n`;
}

// ---------------------------------------------------------------------------
// USE_MELHOR_TEMPO_RE
// ---------------------------------------------------------------------------

describe("USE_MELHOR_TEMPO_RE (#2372)", () => {
  // Formato canônico do writer.md:106 — parênteses (default flow / stitch)
  it("casa '(15 min)' (parênteses — formato canônico writer.md)", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Guia prático de ChatGPT (15 min)"));
  });
  it("casa '(30 min)'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Tutorial de RAG do zero (30 min)"));
  });
  it("casa '(2 min de leitura)'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Resumo rápido (2 min de leitura)"));
  });
  // Atalho aprovado 260612 — em/en dash
  it("casa '— 5 min'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Guia prático de ChatGPT — 5 min"));
  });
  it("casa '— 8 min de leitura'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Tutorial passo a passo — 8 min de leitura"));
  });
  it("casa '— 15 min' (em dash)", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Como criar currículo com IA — 15 min"));
  });
  it("casa '—5min' (sem espaços)", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Tutorial rápido —5min"));
  });
  it("casa en-dash '– 10 min'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Curso rápido – 10 min"));
  });
  it("NÃO casa '- 5 min' (hyphen sem parênteses)", () => {
    assert.ok(!USE_MELHOR_TEMPO_RE.test("Tutorial - 5 min"));
  });
  it("NÃO casa descrição sem qualquer estimativa", () => {
    assert.ok(!USE_MELHOR_TEMPO_RE.test("Guia completo de ChatGPT para iniciantes"));
  });
  it("NÃO casa '— minutos' sem número", () => {
    assert.ok(!USE_MELHOR_TEMPO_RE.test("Leva alguns — minutos para completar"));
  });
  it("NÃO casa '(min)' sem número", () => {
    assert.ok(!USE_MELHOR_TEMPO_RE.test("Tempo variável (min) por capítulo"));
  });
  // Formatos com tilde — validados em 260616 e 260617/260618 como produção real (#2396)
  it("casa '(~15 min)' (parênteses com tilde — 260616)", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Prompts prontos para e-mail (~15 min)"));
  });
  it("casa '(~20 min)'", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Tutorial completo (~20 min)"));
  });
  it("casa '~10 min' inline (sem parênteses — 260617/260618)", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Casual, ~10 min. Do acesso básico a truques de prompt."));
  });
  it("casa '~40 min' inline", () => {
    assert.ok(USE_MELHOR_TEMPO_RE.test("Tutorial passo a passo para montar um classificador, ~40 min."));
  });
  it("NÃO casa 'Módulos curtos, no seu ritmo.' (sem qualquer estimativa — 260617 item 2)", () => {
    assert.ok(!USE_MELHOR_TEMPO_RE.test("Formação online gratuita de Google, Sebrae, Itaú e Tera. Módulos curtos, no seu ritmo."));
  });
});

// ---------------------------------------------------------------------------
// checkUseMelhorSemTempo — helper puro
// ---------------------------------------------------------------------------

describe("stripUseMelhorTempo (#14718)", () => {
  it("tira '(30 min)' do fim — caso real da 261204", () => {
    assert.equal(
      stripUseMelhorTempo("Guia de configuração do dot, da conta às aprovações. (30 min)"),
      "Guia de configuração do dot, da conta às aprovações.",
    );
  });
  it("tira '(N min)' antes do ponto final sem deixar espaço", () => {
    assert.equal(stripUseMelhorTempo("Como usar o Claude no Excel (15 min)."), "Como usar o Claude no Excel.");
  });
  it("tira '— 5 min de leitura', '– 8 min' e '~10 min'", () => {
    assert.equal(stripUseMelhorTempo("Tutorial rápido — 5 min de leitura"), "Tutorial rápido");
    assert.equal(stripUseMelhorTempo("Curso rápido – 8 min"), "Curso rápido");
    assert.equal(stripUseMelhorTempo("Guia ~10 min para começar"), "Guia para começar");
  });
  it("tira '(2 min de leitura)' e '(~30 min)'", () => {
    assert.equal(stripUseMelhorTempo("Resumo (2 min de leitura)"), "Resumo");
    assert.equal(stripUseMelhorTempo("Guia (~30 min)"), "Guia");
  });
  it("tira o tilde que fecha oração no meio do texto (formatos reais de 260617/260618)", () => {
    assert.equal(
      stripUseMelhorTempo("Casual, ~10 min. Do acesso básico a truques de prompt."),
      "Casual. Do acesso básico a truques de prompt.",
    );
    assert.equal(
      stripUseMelhorTempo("Tutorial passo a passo para montar um classificador, ~40 min."),
      "Tutorial passo a passo para montar um classificador.",
    );
  });
});

describe("stripUseMelhorTempo (#14822) — duração que é conteúdo fica intacta", () => {
  const CONTEUDO = [
    "Curso com aulas de ~10 min sobre prompts.",
    "Série de vídeos — 5 min cada, sobre agentes.",
    "Monte um agente em 4 etapas (15 min cada) no Claude.",
    "Monte um agente em 4 etapas (15 min cada).",
    "Em ~5 min você configura o agente.",
    "A latência caiu para ~2 min",
    "A latência caiu para ~2 min, segundo a empresa.",
  ];
  for (const t of CONTEUDO) {
    it(`não mexe em: ${t}`, () => {
      assert.equal(stripUseMelhorTempo(t), t);
      assert.equal(hasUseMelhorTempoEstimate(t), false);
    });
  }
  it("tira a estimativa do fim e preserva a duração do meio no mesmo texto", () => {
    assert.equal(
      stripUseMelhorTempo("Curso com aulas de ~10 min sobre prompts (30 min)."),
      "Curso com aulas de ~10 min sobre prompts.",
    );
  });
  it("checkUseMelhorSemTempo não acusa item cuja duração é conteúdo", () => {
    const md = wrapInUseMelhor(
      makeUseMelhorItemInline("Curso", "https://example.com/c", "Curso com aulas de ~10 min sobre prompts."),
    );
    assert.equal(checkUseMelhorSemTempo(md).ok, true);
  });
  it("texto sem tempo volta intacto (inclusive 'minutos' por extenso)", () => {
    const t = "Em 10 minutos você configura o agente.  ";
    assert.equal(stripUseMelhorTempo(t), t);
  });
});

describe("checkUseMelhorSemTempo (#14718) — acusa item que AINDA mostra tempo", () => {
  it("item sem tempo passa (formato 2 linhas)", () => {
    const md = wrapInUseMelhor(makeUseMelhorItem("Guia", "https://example.com/g", "Como usar ChatGPT no trabalho"));
    const r = checkUseMelhorSemTempo(md);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.checked, 1);
  });
  it("item sem tempo passa (formato inline canônico)", () => {
    const md = wrapInUseMelhor(makeUseMelhorItemInline("Guia", "https://example.com/g", "Como usar ChatGPT no trabalho"));
    assert.equal(checkUseMelhorSemTempo(md).ok, true);
  });
  it("item com '(30 min)' falha — formato 2 linhas", () => {
    const md = wrapInUseMelhor(
      makeUseMelhorItem("Getting started with your dot", "https://example.com/dot", "Guia de configuração do dot. (30 min)") +
        "\n" +
        makeUseMelhorItem("Outro", "https://example.com/o", "Descrição sem tempo."),
    );
    const r = checkUseMelhorSemTempo(md);
    assert.equal(r.ok, false);
    assert.equal(r.checked, 2);
    assert.deepEqual(r.errors.map((e) => e.item), [1]);
    assert.match(r.errors[0].excerpt, /30 min/);
  });
  it("item com '— 5 min' falha — formato inline", () => {
    const md = wrapInUseMelhor(makeUseMelhorItemInline("Guia", "https://example.com/g", "Tutorial rápido — 5 min"));
    const r = checkUseMelhorSemTempo(md);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].titleLine, r.errors[0].descLine);
  });
  it("tempo em item de OUTRA seção não conta (escopo é só o USE MELHOR)", () => {
    const md = `${wrapInUseMelhor(makeUseMelhorItem("Guia", "https://example.com/g", "Sem tempo."))}\n**🚀 LANÇAMENTOS**\n\n**[Lançamento](https://example.com/l)** Vídeo de demonstração (5 min)\n`;
    const r = checkUseMelhorSemTempo(md);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.checked, 1);
  });
  it("seção termina no próximo header mesmo sem '---' (#2396 section-bleed)", () => {
    const md = `**🛠️ USE MELHOR**\n\n**[Guia](https://example.com/g)**\nSem tempo.\n\n**📡 RADAR**\n\n**[Radar](https://example.com/r)**\nNotícia (5 min)\n`;
    assert.equal(checkUseMelhorSemTempo(md).ok, true);
  });
  it("item sem descrição não é problema deste check", () => {
    const md = `**🛠️ USE MELHOR**\n\n**[Tutorial GPT-4](https://en.wikipedia.org/wiki/GPT-4_(model))**\n\n---\n`;
    const r = checkUseMelhorSemTempo(md);
    assert.equal(r.ok, true);
    assert.equal(r.checked, 1);
  });
  it("md sem seção USE MELHOR → ok, 0 itens", () => {
    const r = checkUseMelhorSemTempo("**📡 RADAR**\n\n**[X](https://example.com/x)** Algo (5 min)\n");
    assert.deepEqual(r, { ok: true, errors: [], checked: 0 });
  });
});

// ---------------------------------------------------------------------------
// CLI --check use-melhor-tempo
// ---------------------------------------------------------------------------

describe("--check use-melhor-tempo CLI (#14718)", () => {
  function runCli(args: string[]) {
    const projectRoot = join(import.meta.dirname, "..");
    const scriptPath = join(projectRoot, "scripts", "lint-newsletter-md.ts");
    return spawnSync(
      process.execPath,
      ["--import", "tsx", scriptPath, ...args],
      { cwd: projectRoot, encoding: "utf8" },
    );
  }

  it("exit 0 quando nenhum item mostra tempo", () => {
    const dir = mkdtempSync(join(tmpdir(), "lint-tempo-ok-"));
    try {
      const mdPath = join(dir, "02-reviewed.md");
      writeFileSync(mdPath, wrapInUseMelhor(makeUseMelhorItem("ChatGPT", "https://example.com/cg", "Como usar ChatGPT no trabalho")), "utf8");
      const r = runCli(["--check", "use-melhor-tempo", "--md", mdPath]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exit 1 quando item ainda mostra '(N min)'", () => {
    const dir = mkdtempSync(join(tmpdir(), "lint-tempo-fail-"));
    try {
      const mdPath = join(dir, "02-reviewed.md");
      writeFileSync(mdPath, wrapInUseMelhor(makeUseMelhorItem("ChatGPT", "https://example.com/cg", "Como usar ChatGPT (5 min)")), "utf8");
      const r = runCli(["--check", "use-melhor-tempo", "--md", mdPath]);
      assert.equal(r.status, 1, "deve falhar com exit 1");
      assert.match(r.stderr, /ainda mostram o tempo estimado/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exit 2 sem --md", () => {
    const r = runCli(["--check", "use-melhor-tempo"]);
    assert.equal(r.status, 2);
  });

  it("#14777: o nome novo `use-melhor-sem-tempo` faz o mesmo check que o alias antigo", () => {
    const dir = mkdtempSync(join(tmpdir(), "lint-sem-tempo-14777-"));
    try {
      const mdPath = join(dir, "02-reviewed.md");
      writeFileSync(mdPath, wrapInUseMelhor(makeUseMelhorItem("ChatGPT", "https://example.com/cg", "Como usar ChatGPT (5 min)")), "utf8");
      const r = runCli(["--check", "use-melhor-sem-tempo", "--md", mdPath]);
      assert.equal(r.status, 1, "deve falhar com exit 1");
      assert.match(r.stderr, /use-melhor-sem-tempo: 1 item\(ns\) USE MELHOR ainda mostram o tempo estimado/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
