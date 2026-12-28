/**
 * scripts/lib/diaria/apoio-nivel-box.ts (#16281)
 *
 * Um box de divulgação por nível de apoio (`data/snippets/apoio-nivel-*.md`).
 * O box declara `nivel_apoio:` (id interno) no header e lista só o que aquele
 * nível acrescenta, um item por benefício, começando pelo `titulo` da tabela
 * `APOIADOR_BENEFICIOS`. A comparação entre os dois avisa quando um benefício
 * muda de nível ou de nome e o box fica para trás.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APOIADOR_BENEFICIOS, APOIADOR_NIVEIS_ORDEM, beneficiosDoNivel, type Beneficio } from "../shared/apoiador-beneficios.ts";
import { parseBoxHeaderField, stripHeaderBlock } from "../shared/snippet-header.ts";

export const APOIO_NIVEL_HEADER_KEY = "nivel_apoio";

/** Só o que `nivel` acrescenta ao nível de baixo. */
function beneficiosAcrescentados(index: number): Beneficio[] {
  const anterior = new Set(index > 0 ? beneficiosDoNivel(APOIADOR_NIVEIS_ORDEM[index - 1]).map((b) => b.id) : []);
  return beneficiosDoNivel(APOIADOR_NIVEIS_ORDEM[index]).filter((b) => !anterior.has(b.id));
}

/** Pure: diferenças entre o box e a tabela (`[]` = em dia, ou não é box de nível). */
export function apoioNivelBoxProblems(content: string): string[] {
  const nivel = parseBoxHeaderField(content, APOIO_NIVEL_HEADER_KEY);
  if (nivel === null) return [];
  const index = APOIADOR_NIVEIS_ORDEM.findIndex((n) => n === nivel.toLowerCase());
  if (index < 0) return [`${APOIO_NIVEL_HEADER_KEY} "${nivel}" não existe (use ${APOIADOR_NIVEIS_ORDEM.join(", ")})`];

  const esperados = beneficiosAcrescentados(index);
  const achados = new Set<string>();
  const problems: string[] = [];
  for (const line of stripHeaderBlock(content).split(/\r?\n/)) {
    const item = /^\s*-\s+(.+?)\s*$/.exec(line)?.[1];
    if (!item) continue;
    const texto = item.replace(/\*/g, "").toLowerCase();
    const beneficio = APOIADOR_BENEFICIOS.find((b) => {
      const titulo = b.titulo.toLowerCase();
      return texto === titulo || texto.startsWith(`${titulo}:`);
    });
    if (!beneficio) problems.push(`item que não é benefício da tabela: "${item}"`);
    else {
      achados.add(beneficio.id);
      if (!esperados.includes(beneficio)) problems.push(`"${beneficio.titulo}" não é o que este nível acrescenta`);
    }
  }
  for (const b of esperados) if (!achados.has(b.id)) problems.push(`falta "${b.titulo}"`);
  return problems;
}

/** Boxes de nível defasados em `snippetsDir` (rascunhos incluídos). */
export function scanApoioNivelBoxes(snippetsDir: string): { file: string; problems: string[] }[] {
  if (!existsSync(snippetsDir)) return [];
  const out: { file: string; problems: string[] }[] = [];
  for (const file of readdirSync(snippetsDir).filter((f) => f.endsWith(".md")).sort()) {
    let problems: string[];
    try {
      problems = apoioNivelBoxProblems(readFileSync(join(snippetsDir, file), "utf8"));
    } catch (e) {
      problems = [`ilegível: ${(e as Error).message}`];
    }
    if (problems.length > 0) out.push({ file, problems });
  }
  return out;
}
