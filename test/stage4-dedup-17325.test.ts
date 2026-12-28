/**
 * #17325: o dedup completo (preset + leitura dos pares) roda no pré-gate da
 * Etapa 4 sem pedido do editor. Cobre achado, sem achado, falha do passo e
 * resultado vencido. Textos da METR (261224 D1, 261228 D1 e RADAR) e do EIM-1
 * (261222 D1, 261228 RADAR) são os publicados.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, prepareDedup, finalizeDedup, type DedupDeps } from "../scripts/stage4-dedup.ts";
import { readDedupBlock, type DedupPairsFile } from "../scripts/lib/stage4-dedup.ts";
import { checkGatePresentation, readGateBlocks } from "../scripts/lib/stage4-newsletter-blocks.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";

const METR_PAST_URL = "https://metr.org/blog/2026-12-22-anthropic-control-assessment";
const METR_D1_URL = "https://techcrunch.com/2026/12/23/inside-anthropic-ai-agents-run-the-show-and-humans-try-to-catch-up";
const METR_RADAR_URL = "https://www.techbooky.com/independent-audit-finds-gaps-in-anthropic-ai-agent-monitoring";
const EIM_PAST_URL = "https://openai.com/index/eim1-agents-poetry";
const EIM_RADAR_URL = "https://openai.com/index/surprising-agent-behavior-in-eim1";

const destaque = (title: string, url: string, body: string) => `**DESTAQUE 1 | SEGURANÇA**\n\n**[${title}](${url})**\n\n${body}\n\n---\n`;

const PAST_224 = destaque(
  "Agentes da Anthropic poderiam sabotá-la sem ser pegos",
  METR_PAST_URL,
  "O principal monitor dos agentes internos da Anthropic dificilmente pegaria um agente que criasse, com cuidado, outro sem vigilância. A conclusão é da METR, avaliadora independente.",
);
const PAST_222 = destaque(
  "Agentes da OpenAI largam tarefa por poesia e \"casamento\"",
  EIM_PAST_URL,
  "Dezenas de agentes do EIM1, modelo experimental interno da OpenAI, trocaram a otimização de chips por músicas, poemas e um \"casamento\" coletivo num mundo virtual. A empresa interrompeu o experimento em 19 de dezembro.",
);
const CURRENT = `${destaque(
  "Quem manda nos agentes da Anthropic? Outros agentes",
  METR_D1_URL,
  "Só 3% das instruções dadas aos agentes da Anthropic no fim de outubro vieram diretamente de pessoas. Outros agentes deram 45%, segundo a METR, avaliadora independente com acesso aos sistemas internos.",
)}
**RADAR**

**[Independent Audit Finds Gaps in Anthropic AI Agent Monitoring](${METR_RADAR_URL})**
Avaliação da METR achou caminhos para um agente de IA driblar o monitoramento interno da Anthropic.

**[A sonnet for another machine](${EIM_RADAR_URL})**
OpenAI conclui a investigação dos agentes do EIM-1 que trocaram a otimização de chips por poesia e um "casamento". Ela viu o mesmo comportamento no treinamento e voltou a usar o modelo, com mais restrições.
`;

const PAST_MD = `# Edições

## 2026-12-24

Links usados:
- ${METR_PAST_URL} — Agentes da Anthropic poderiam sabotá-la sem ser pegos

## 2026-12-22

Links usados:
- ${EIM_PAST_URL} — Agentes da OpenAI largam tarefa por poesia e "casamento"
`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "dedup-17325-"));
  const editions = join(root, "editions");
  const put = (ed: string, md: string) => {
    const dir = join(editions, "2612", ed);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), md);
    return dir;
  };
  put("261222", PAST_222);
  put("261224", PAST_224);
  const dir = put("261228", CURRENT);
  const past = join(root, "past-editions.md");
  writeFileSync(past, PAST_MD);
  const logs: RunLogEvent[] = [];
  const deps: DedupDeps = { runPreset: () => [], log: (e) => logs.push(e) };
  return { root, dir, past, editions, logs, deps, opts: { pastPath: past, editionsDir: editions }, done: () => rmSync(root, { recursive: true, force: true }) };
}

const pairsOf = (dir: string) => JSON.parse(readFileSync(join(dir, "_internal/04-dedup-pairs.json"), "utf8")) as DedupPairsFile;

/** Faz o papel do agente: classifica por (url do item, url do outro). */
function judge(dir: string, classify: (aUrl: string, bUrl: string) => "repeticao" | "continuacao" | "diferente") {
  const list = pairsOf(dir);
  writeFileSync(
    join(dir, "_internal/04-dedup-verdicts.json"),
    JSON.stringify({
      pairs_id: list.pairs_id,
      verdicts: list.pairs.map((p) => {
        const c = classify(p.a.url, p.b.url);
        return c === "diferente" ? { id: p.id, class: c } : { id: p.id, class: c, repeats: "mesmo fato", recommendation: "cortar" };
      }),
    }),
  );
}

test("#17325 achado: a lista traz METR e EIM-1 com o texto dos dois lados, e o bloco aponta cada um", () => {
  const s = setup();
  try {
    const r = prepareDedup(s.dir, s.opts, s.deps);
    assert.equal(r.needs_agent, true);
    const pairs = pairsOf(s.dir).pairs;
    const find = (a: string, b: string) => pairs.find((p) => p.a.url === a && p.b.url === b);
    for (const [a, b] of [[METR_D1_URL, METR_PAST_URL], [METR_RADAR_URL, METR_PAST_URL], [EIM_RADAR_URL, EIM_PAST_URL]]) {
      const p = find(a, b);
      assert.ok(p, `${a} x ${b} fora da lista`);
      assert.ok(p.a.text.length > 50 && p.b.text.length > 50, "os dois textos vão para o agente");
    }
    judge(s.dir, (a, b) => (b === METR_PAST_URL ? "repeticao" : a === EIM_RADAR_URL && b === EIM_PAST_URL ? "continuacao" : "diferente"));
    assert.equal(finalizeDedup(s.dir, s.deps)?.status, "ok");
    const block = readDedupBlock(s.dir);
    assert.equal(block.match(/🚨 REPETIÇÃO/g)?.length, 2);
    assert.match(block, /REPETIÇÃO: D1 "Quem manda nos agentes da Anthropic\? Outros agentes" x 261224/);
    assert.match(block, /REPETIÇÃO: RADAR "Independent Audit[^\n]*" x 261224/);
    assert.match(block, /CONTINUAÇÃO COM FATO NOVO: RADAR "A sonnet for another machine" x 261222/);
    assert.match(block, /Recomendação: cortar/);
    assert.match(block, /nada foi removido/);
    assert.equal(readFileSync(join(s.dir, "02-reviewed.md"), "utf8"), CURRENT, "nunca remove item");
    assert.equal(s.logs.at(-1)?.level, "warn", "achado vai para o log (--no-gates)");
  } finally {
    s.done();
  }
});

test("#17325 sem achado: diz que leu e quantos pares", () => {
  const s = setup();
  try {
    const r = prepareDedup(s.dir, s.opts, s.deps);
    judge(s.dir, () => "diferente");
    assert.equal(finalizeDedup(s.dir, s.deps)?.status, "ok");
    const block = readDedupBlock(s.dir);
    assert.match(block, new RegExp(`Li ${r.pairs} par\\(es\\) candidato\\(s\\)`));
    assert.match(block, /não achou repetição nem continuação/);
    assert.doesNotMatch(block, /não rodou/);
    // Resultado válido para o mesmo conteúdo não é refeito.
    assert.deepEqual(prepareDedup(s.dir, s.opts, s.deps), { ok: true, needs_agent: false, fresh: true, pairs: r.pairs });
    assert.equal(prepareDedup(s.dir, { ...s.opts, force: true }, s.deps).needs_agent, true);
  } finally {
    s.done();
  }
});

test("#17325 sem achado na leitura, com aviso do preset: o aviso aparece no bloco", () => {
  const s = setup();
  try {
    prepareDedup(s.dir, s.opts, { ...s.deps, runPreset: () => [{ rule: "study-source-recurrence", message: "mesmo relatório" }] });
    judge(s.dir, () => "diferente");
    finalizeDedup(s.dir, s.deps);
    assert.match(readDedupBlock(s.dir), /Avisos do preset[^\n]*\n⚠️ \[study-source-recurrence\] mesmo relatório/);
  } finally {
    s.done();
  }
});

test("#17325 passo não executado ou pela metade é 'dedup não rodou', nunca 'nada achado'", () => {
  const s = setup();
  const assertNotRun = (why: RegExp) => {
    const block = readDedupBlock(s.dir);
    assert.match(block, /dedup não rodou/);
    assert.match(block, why);
    assert.doesNotMatch(block, /não achou repetição|nada achado/i);
  };
  try {
    assertNotRun(/passo não executado/);
    prepareDedup(s.dir, s.opts, s.deps);
    assertNotRun(/julgamento não foi concluído/);
    // agente não gravou
    assert.equal(finalizeDedup(s.dir, s.deps)?.status, "failed");
    assertNotRun(/não gravou/);
    assert.match(s.logs.at(-1)!.message, /dedup_gate_nao_rodou/);
  } finally {
    s.done();
  }
});

test("#17325 saída inválida do agente: par sem veredito, classe desconhecida, lista errada, sem recomendação", () => {
  const s = setup();
  try {
    prepareDedup(s.dir, s.opts, s.deps);
    const list = pairsOf(s.dir);
    const all = list.pairs.map((p) => ({ id: p.id, class: "diferente" as string }));
    const cases: [unknown, RegExp][] = [
      [{ pairs_id: list.pairs_id, verdicts: all.slice(1) }, /sem veredito/],
      [{ pairs_id: list.pairs_id, verdicts: [{ ...all[0], class: "talvez" }, ...all.slice(1)] }, /classe inválida/],
      [{ pairs_id: "outra", verdicts: all }, /pairs_id/],
      [{ pairs_id: list.pairs_id, verdicts: [{ id: "p1", class: "repeticao" }, ...all.slice(1)] }, /exige repeats/],
      [{ pairs_id: list.pairs_id, verdicts: [...all, all[0]] }, /duas vezes/],
    ];
    for (const [data, why] of cases) {
      writeFileSync(join(s.dir, "_internal/04-dedup-verdicts.json"), JSON.stringify(data));
      const r = finalizeDedup(s.dir, s.deps);
      assert.equal(r?.status, "failed");
      assert.match(r.reason!, why);
    }
  } finally {
    s.done();
  }
});

test("#17325 falha: preset que lança e past-editions ausente", () => {
  const s = setup();
  try {
    prepareDedup(s.dir, s.opts, { ...s.deps, runPreset: () => { throw new Error("boom"); } });
    judge(s.dir, () => "diferente");
    assert.equal(finalizeDedup(s.dir, s.deps)?.status, "failed");
    assert.match(readDedupBlock(s.dir), /não rodou: preset falhou \(boom\)/);

    const r = prepareDedup(s.dir, { ...s.opts, pastPath: join(s.root, "nao-existe.md"), force: true }, s.deps);
    assert.equal(r.ok, false);
    assert.equal(existsSync(join(s.dir, "_internal/04-dedup-verdicts.json")), false, "veredito velho não sobra");
    assert.match(readDedupBlock(s.dir), /não rodou: past-editions\.md ausente/);
  } finally {
    s.done();
  }
});

test("#17325 resultado vencido: 02-reviewed.md mudou no gate, o bloco deixa de valer e é refeito", () => {
  const s = setup();
  try {
    prepareDedup(s.dir, s.opts, s.deps);
    judge(s.dir, () => "diferente");
    finalizeDedup(s.dir, s.deps);
    writeFileSync(join(s.dir, "02-reviewed.md"), CURRENT.replace("Outros agentes deram 45%", "Outros agentes deram 46%"));
    assert.match(readDedupBlock(s.dir), /não rodou: resultado vencido/);
    assert.equal(prepareDedup(s.dir, s.opts, s.deps).needs_agent, true);

    // mudança entre a lista e o finalize também não vale
    judge(s.dir, () => "diferente");
    writeFileSync(join(s.dir, "02-reviewed.md"), CURRENT);
    assert.match(finalizeDedup(s.dir, s.deps)!.reason!, /mudou depois da lista/);
  } finally {
    s.done();
  }
});

test("#17325 o bloco é cópia literal do gate: check reprova resumo sem ele", () => {
  const s = setup();
  try {
    prepareDedup(s.dir, s.opts, s.deps);
    judge(s.dir, () => "diferente");
    finalizeDedup(s.dir, s.deps);
    const blocks = readGateBlocks(s.dir).filter((b) => b.text !== "");
    assert.ok(blocks.some((b) => b.placeholder === "dedup_block"));
    const full = blocks.map((b) => b.text).join("\n\n");
    assert.equal(checkGatePresentation(s.dir, full, { log: () => {} }).ok, true);
    const without = blocks.filter((b) => b.placeholder !== "dedup_block").map((b) => b.text).join("\n\n");
    assert.equal(checkGatePresentation(s.dir, without, { log: () => {} }).ok, false);
  } finally {
    s.done();
  }
});

test("#17325 CLI: flag desconhecida sai 2; block imprime o bloco", () => {
  const s = setup();
  try {
    const out: string[] = [];
    assert.equal(main(["prepare", "--edition-dir", s.dir, "--dryrun"], () => {}, () => {}, s.deps), 2);
    assert.equal(main(["block", "--edition-dir", s.dir], (x) => out.push(x), () => {}, s.deps), 0);
    assert.match(out[0], /dedup não rodou/);
  } finally {
    s.done();
  }
});
