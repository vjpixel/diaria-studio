/**
 * #16394: o repositório é público, então conteúdo NOVO atrás de gate não é
 * versionado (decisão do editor, 24/12/2026). Texto novo vai para o KV, como a
 * Retrospectiva (`ARTICLES`) e o Manual de Bolso.
 *
 * O conteúdo de antes da decisão fica onde está (o histórico do git já o
 * expõe) e está nas listas abaixo. Elas são congeladas: não acrescentar nada.
 * Editar um arquivo já listado continua permitido.
 *
 * Limite: a trava reconhece as formas que o repo usa (nome de arquivo,
 * marcador de corte, seed de cursos, pasta do Worker `retrospectiva`). Um gate
 * novo com outra forma de fonte precisa entrar aqui junto.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { loadCourses, selectOpenCourses, type Course } from "../scripts/build-cursos-page.ts";
import { GATED_ARTICLES } from "../workers/artigos/src/gated-articles.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MARKER = "<!-- ESPECIAL:GATE_CUT -->";

const ARTIGOS_ANTIGOS = ["engenharia-de-ilusao", "o-agente", "o-jev"];

const FONTES_ANTIGAS = new Set([
  ...ARTIGOS_ANTIGOS.flatMap((s) => [
    `workers/artigos/articles-src/${s}.html`,
    `workers/artigos/src/${s}-full.generated.ts`,
  ]),
  "workers/cursos/src/courses-full.generated.ts",
]);

/** Cursos já versionados em 24/12/2026. Curso fora daqui só entra aberto. */
const CURSOS_ANTIGOS = new Set(
  `diaria-conteudo-autentico ibm-introducao-ia ibm-introducao-ia-generativa ibm-etica-em-ia
ibm-ml-e-deep-learning ibm-nlp-e-visao-computacional bradesco-ia-direito bradesco-ia-ongs
usp-pnl-portugues-i deeplearning-introducao-genai-ptbr microsoft-azure-ai-900 fgv-ia-futuro-negocios
deeplearning-ml-c1-supervised deeplearning-ml-c2-advanced deeplearning-ml-c3-unsupervised
deeplearning-ai-for-everyone deeplearning-deep-learning-specialization google-ai-essentials
mit-ocw-machine-learning anthropic-ai-fluency-framework-foundations openai-academy-ai-foundations
openai-academy-applied-ai-foundations openai-academy-agents-and-workflows anthropic-claude-101
anthropic-claude-code-101 anthropic-claude-platform-101 anthropic-ai-capabilities-limitations
anthropic-building-claude-api anthropic-intro-mcp anthropic-intro-agent-skills
anthropic-intro-subagents anthropic-intro-claude-cowork`.split(/\s+/),
);

/** Caminhos versionados que têm forma de fonte com gate e não são antigos. */
export function fontesNovasComGate(tracked: string[]): string[] {
  return tracked.filter(
    (p) =>
      !FONTES_ANTIGAS.has(p) &&
      (/(^|\/)articles-src\//.test(p) ||
        /-full\.generated\.[a-z]+$/.test(p) ||
        // Tudo que a Retrospectiva e o Manual de Bolso servem vem do KV.
        (p.startsWith("workers/retrospectiva/") && /\.(html|pdf|md|txt|generated\.ts)$/.test(p) && !p.endsWith("/README.md")) ||
        /(^|\/)manual-de-bolso\/.*\.(html|pdf|md)$/.test(p)),
  );
}

export function cursosNovosComGate(courses: Course[]): string[] {
  const abertos = new Set(selectOpenCourses(courses).map((c) => c.id));
  return courses.filter((c) => !CURSOS_ANTIGOS.has(c.id) && !abertos.has(c.id)).map((c) => c.id);
}

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);

const COMO_RESOLVER = "o repo é público: texto novo com gate vai para o KV, não para o git (#16394)";

describe("conteúdo novo com gate não é versionado (#16394)", () => {
  it("nenhum arquivo versionado é fonte nova de conteúdo com gate", () => {
    const tracked = git("ls-files", "-z");
    assert.ok(tracked.includes("workers/cursos/src/courses-full.generated.ts"), "git ls-files não listou o repo");
    assert.deepEqual(fontesNovasComGate(tracked), [], COMO_RESOLVER);
  });

  it("o marcador de corte só aparece nos artigos antigos", () => {
    const comMarcador = git("grep", "-l", "-z", "-F", MARKER, "--", ".", ":!test", ":!*README.md");
    assert.deepEqual(
      comMarcador.sort(),
      ARTIGOS_ANTIGOS.map((s) => `workers/artigos/articles-src/${s}.html`),
      COMO_RESOLVER,
    );
  });

  it("o registro do gate de artigos não ganha artigo embutido no bundle", () => {
    const novos = GATED_ARTICLES.map((a) => a.slug).filter((s) => !ARTIGOS_ANTIGOS.includes(s));
    assert.deepEqual(novos, [], COMO_RESOLVER);
  });

  it("curso novo no seed só entra aberto (featured, ou teaser dentro da cota)", () => {
    assert.deepEqual(cursosNovosComGate(loadCourses()), [], COMO_RESOLVER);
  });

  it("a trava reprova fonte nova e curso novo fechado", () => {
    const novas = [
      "workers/artigos/articles-src/novo.html",
      "workers/artigos/src/novo-full.generated.ts",
      "workers/retrospectiva/src/2701.html",
      "seed/manual-de-bolso/2701.pdf",
    ];
    assert.deepEqual(fontesNovasComGate([...novas, ...FONTES_ANTIGAS, "workers/retrospectiva/README.md"]), novas);
    const base = loadCourses();
    const novo = { ...base[base.length - 1], id: "curso-novo", teaser: false, featured: false };
    assert.deepEqual(cursosNovosComGate([...base, novo]), ["curso-novo"]);
    assert.deepEqual(cursosNovosComGate([...base, { ...novo, featured: true }]), []);
  });
});
