/**
 * #17603: o mesmo estudo de um DESTAQUE publicado há mais de 5 edições tem de
 * entrar na lista de pares do `dedup-judge`. Caso real: RADAR da 261229 (Exame,
 * sem citar "Future of Jobs") contra o D3 da 261207 (CNN Brasil). Títulos, URLs
 * e textos são os publicados, encurtados.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeDedup, prepareDedup } from "../scripts/stage4-dedup.ts";
import { readDedupBlock, type DedupPairsFile } from "../scripts/lib/stage4-dedup.ts";

const CNN_URL =
  "https://www.cnnbrasil.com.br/economia/money/inteligencia-artificial/forum-economico-mundial-ia-deve-criar-mais-empregos-do-que-substituir/";
const EXAME_URL =
  "https://exame.com/inteligencia-artificial/profissoes-em-alta-e-em-queda-o-que-a-ia-reserva-para-o-mercado-de-trabalho-a-partir-de-2027/";

const destaque = (title: string, url: string, body: string) =>
  `**DESTAQUE 3 | TRABALHO**\n\n**[${title}](${url})**\n\n${body}\n\n---\n`;
const radar = (title: string, url: string, description: string) => `**RADAR**\n\n**[${title}](${url})**\n${description}\n`;

const D3_207 = destaque(
  "Future of Jobs: IA deve cortar 18 mi e criar 19 mi funções",
  CNN_URL,
  "A conta do Fórum Econômico Mundial fecha no azul por pouco: a IA, sozinha, deve eliminar 18 milhões de funções e criar outras 19 milhões, segundo o relatório Future of Jobs 2027, que ouviu 1.500 empregadores.",
);
const RADAR_229 = radar(
  "Profissões em alta e em queda: o que a IA reserva para o mercado de trabalho a partir de 2027",
  EXAME_URL,
  "Relatório do Fórum Econômico Mundial projeta, de 2027 a 2032, retração de 30% para carteiros e de 26% para auxiliares de entrada de dados.",
);

/** 5 edições sem relação, depois da 261207: empurram o D3 para fora da janela. */
const FILLERS = ["261222", "261223", "261224", "261227", "261228"];

function setup(current: string, past: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "dedup-17603-"));
  const editions = join(root, "editions");
  const put = (ed: string, md: string) => {
    const dir = join(editions, ed.slice(0, 4), ed);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), md);
    return dir;
  };
  for (const [ed, md] of Object.entries(past)) put(ed, md);
  const dir = put("261229", current);
  const pastPath = join(root, "past-editions.md");
  writeFileSync(
    pastPath,
    [...FILLERS]
      .reverse()
      .map((ed) => `## 20${ed.slice(0, 2)}-${ed.slice(2, 4)}-${ed.slice(4)}\n\nLinks usados:\n- https://exemplo.com/nota-${ed} — Nota ${ed}\n`)
      .join("\n"),
  );
  const deps = { runPreset: () => [], log: () => {} };
  const run = () => {
    const out = prepareDedup(dir, { pastPath, editionsDir: editions }, deps);
    assert.ok(out.ok, out.reason);
    return out.needs_agent ? (JSON.parse(readFileSync(out.pairs_path!, "utf8")) as DedupPairsFile) : null;
  };
  return { dir, run, deps, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("#17603: RADAR da 261229 contra o D3 da 261207 entra na lista de pares", () => {
  const s = setup(RADAR_229, { "261207": D3_207 });
  try {
    const list = s.run();
    assert.ok(list, "sem par para o agente julgar");
    assert.equal(list.window, 5);
    assert.equal(list.study_pairs, 1);
    const [pair] = list.pairs;
    assert.equal(pair.scope, "past");
    assert.equal(pair.a.url, EXAME_URL);
    assert.equal(pair.b.edition, "261207");
    assert.equal(pair.b.url, CNN_URL);
    assert.match(pair.b.text, /Future of Jobs 2027/);
    assert.deepEqual(pair.shared, ["estudo: wef"]);

    writeFileSync(
      join(s.dir, "_internal", "04-dedup-verdicts.json"),
      JSON.stringify({ pairs_id: list.pairs_id, verdicts: [{ id: pair.id, class: "diferente" }] }),
    );
    finalizeDedup(s.dir, s.deps);
    assert.match(readDedupBlock(s.dir), /1 par\(es\) de mesmo estudo\/instituição/);
  } finally {
    s.done();
  }
});

test("#17603: fora dos 30 dias, ou item passado que não é destaque, não vira par", () => {
  const old = setup(RADAR_229, { "261127": D3_207 });
  const pool = setup(RADAR_229, {
    "261207": radar("Fórum Econômico Mundial publica relatório sobre empregos", CNN_URL, "Relatório do Fórum Econômico Mundial."),
  });
  try {
    assert.equal(old.run(), null);
    assert.equal(pool.run(), null);
  } finally {
    old.done();
    pool.done();
  }
});

test("#17603: o bloco diz quantos destaques comparou, quantas edições pulou e quando leu zero", () => {
  const some = setup(radar("Nota sem relação", "https://exemplo.com/x", "Texto."), { "261207": D3_207, "261208": "sem destaque" });
  const none = setup(radar("Nota sem relação", "https://exemplo.com/x", "Texto."), {});
  try {
    some.run();
    assert.match(readDedupBlock(some.dir), /comparei 1 destaque\(s\).*0 par\(es\).*1 edição\(ões\) sem destaque legível/);
    none.run();
    assert.match(readDedupBlock(none.dir), /leu zero destaques/);
  } finally {
    some.done();
    none.done();
  }
});

test("#17603: empresa que é assunto de notícia não conta como mesmo estudo", () => {
  const s = setup(
    radar("Estudo da Anthropic mede uso no varejo", "https://exemplo.com/varejo", "Relatório sobre lojas."),
    { "261207": destaque("Pesquisa da Anthropic sobre escolas", "https://exemplo.org/escolas", "Estudo com professores.") },
  );
  try {
    assert.equal(s.run(), null);
  } finally {
    s.done();
  }
});
