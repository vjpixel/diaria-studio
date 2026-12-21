/**
 * test/stage-playbook-byte-budget-14033.test.ts (#14033)
 *
 * Teto de BYTES por playbook de stage. O teto de linhas de
 * `test/orchestrator-prompt.test.ts` (#3445) não pegava o crescimento real:
 * o `orchestrator-stage-4.md` foi de 75 KB (#4816) a 218 KB com o mesmo
 * número de linhas subindo pouco, porque as linhas ficaram longas. Cada
 * releitura do playbook no gate custa o arquivo inteiro de contexto, então o
 * que pesa é o tamanho em bytes.
 *
 * Cada teto é o tamanho medido em 26/11/2026 (depois da divisão do Stage 4)
 * com ~5% de folga. Estourar exige decisão consciente: mover narrativa para
 * `docs/orchestrator-stage-narrative-history.md`, separar uma seção em
 * arquivo de referência citado explicitamente, ou subir o teto aqui com o
 * motivo no comentário.
 *
 * O cartão de receitas do gate (`context/stage-4-gate-receitas.md`) tem teto
 * fixo de 20 KB: ele é relido a cada pedido do editor no loop, e só compensa
 * enquanto for muito menor que o playbook que substitui.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATOR_FILES, orchestratorFileRepoPath } from "../scripts/lib/orchestrator-files.ts";
import { STAGE4_FALLBACK_FILE, STAGE4_GATE_RECIPES_FILE, STAGE4_PLAYBOOK_FILES } from "../scripts/lib/stage4-playbook.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PER_FILE_BYTE_BUDGET: Record<string, number> = {
  "orchestrator.md": 18_500,
  // #14030: principal 20,1 KB / 41,7 KB; fallback e §0-replies em arquivos
  // próprios (tetos finos em test/stage01-playbook-split-14030.test.ts).
  "orchestrator-stage-0-preflight.md": 21_500,
  "orchestrator-stage-0-fallback.md": 39_500,
  // #15130: +~650 B (checagem de rascunho pendente via list_drafts); 17,66 KB
  // em master já não tinha folga.
  "orchestrator-stage-0-replies.md": 18_500,
  "orchestrator-stage-1-research.md": 44_000,
  "orchestrator-stage-1-fallback.md": 46_500,
  // #14113: principal ~30,6 KB; prosa do runner em orchestrator-stage-2-fallback.md
  // (~74,7 KB). Clarice só REST, sem o caminho MCP pelo LLM.
  "orchestrator-stage-2.md": 32_500,
  "orchestrator-stage-2-fallback.md": 78_500,
  "orchestrator-stage-3.md": 23_000,
  // #14929: casos raros, histórico e fallback comando a comando foram para
  // context/orchestrator-stage-4-fallback.md (lido só por ponteiro). Medido
  // 46.533 + 59.391 bytes; os dois juntos são o custo fixo por turno do gate.
  // #16062: 48.460 / 60.461 B em 21/12/2026; reservar >=2 KiB em cada
  // arquivo para manutenção incremental, sem alterar o conteúdo editorial.
  "orchestrator-stage-4.md": 51_000,
  "orchestrator-stage-4-gate.md": 63_500,
  // #14929: o fallback não é lido por turno; o teto só segura crescimento sem
  // revisão (163,8 KB em 06/12/2026). Estourou: mover histórico para
  // docs/orchestrator-stage-narrative-history.md antes de subir o teto.
  "orchestrator-stage-4-fallback.md": 175_000,
  "orchestrator-stage-5.md": 92_000, // #14037 (PR #14082): wrapper concorrente + Brevo em background, ~87,5 KB
  "orchestrator-stage-6.md": 66_500,
};

const RECIPES_BYTE_BUDGET = 20 * 1024;

/**
 * #14929: pré-gate + gate são relidos a cada turno do gate; a soma dos dois
 * fica em até 115 KB (#16062: +5 KB de margem declarada de manutenção).
 * Estourou: mover prosa (histórico, justificativa, ramo de
 * exit raro) para `context/orchestrator-stage-4-fallback.md`, deixando no
 * arquivo de turno a regra curta e um ponteiro `→ fallback §...`.
 */
const STAGE4_TURN_BYTE_BUDGET = 115_000;
const MOVE_HINT = "mover prosa (histórico, justificativa, caso raro) para context/orchestrator-stage-4-fallback.md e deixar um ponteiro → fallback §... (#14929)";

function assertByteBudget(file: string, bytes: number, budget: number, hint = ""): void {
  assert.ok(bytes <= budget, `${file} tem ${bytes} bytes (teto ${budget}); excede em ${bytes - budget} bytes${hint}`);
}

/**
 * Ponteiros para o fallback da Etapa 4 num arquivo de turno (#14929/#14944):
 * `fallback §X` (com ou sem `→`) e `orchestrator-stage-4-fallback.md` §X. O
 * ponteiro vai até o 1º separador (`,` `;` `:` `(` `)` `*`, ponto seguido de
 * espaço ou fim de linha, ` — `); `§a/§b` vira `a/b`.
 */
function extractFallbackPointers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:fallback|orchestrator-stage-4-fallback\.md`?) §/g)) {
    const start = m.index + m[0].length;
    const eol = text.indexOf("\n", start);
    const raw = text.slice(start, eol === -1 ? undefined : eol);
    if (raw.startsWith("...")) continue; // nota do topo: explica o formato do ponteiro
    const cut = raw.search(/[,;:()*]|\.(?:\s|$)|\s—\s/);
    out.push((cut === -1 ? raw : raw.slice(0, cut)).replace(/\/§/g, "/").trim());
  }
  return out;
}

/** Palavras normalizadas (minúsculas, sem crase/aspas/chaves) de um ponteiro ou título. */
function words(s: string): string[] {
  return (s.toLowerCase().replace(/[`"{}§]/g, " ").match(/[\p{L}\p{N}_.\-]+/gu) ?? [])
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ""))
    .filter(Boolean);
}

/**
 * O ponteiro inteiro casa com o título de uma seção `## ...` do fallback: a 1ª
 * palavra é o id da seção (o que vem antes de ` — `, ou qualquer `§id` dele) e
 * TODAS as demais palavras estão no título. `§4d.1 passo 6` não casa com uma
 * seção `§4d.1 — ...` que não fale de "passo 6".
 */
function pointerMatchesSection(ptr: string, title: string): boolean {
  const p = words(ptr);
  if (p.length === 0) return false;
  const idPart = title.split(" — ")[0];
  const ids = new Set([words(idPart)[0], ...[...idPart.matchAll(/§(\S+)/g)].map((m) => words(m[1])[0])]);
  if (!ids.has(p[0])) return false;
  const titleWords = new Set(words(title));
  return p.slice(1).every((w) => titleWords.has(w));
}

describe("#14033: teto de bytes dos playbooks de stage", () => {
  for (const file of ORCHESTRATOR_FILES) {
    it(`${file} cabe no teto de bytes`, () => {
      const budget = PER_FILE_BYTE_BUDGET[file];
      assert.ok(budget !== undefined, `${file} sem teto em PER_FILE_BYTE_BUDGET (#14033)`);
      const bytes = statSync(resolve(ROOT, orchestratorFileRepoPath(file))).size;
      const hint = file.startsWith("orchestrator-stage-4") ? `; ${MOVE_HINT}` : "";
      assertByteBudget(file, bytes, budget, hint);
    });
  }

  it("#15733/#16062: cartão reserva 1 KiB e playbooks de turno reservam 2 KiB", () => {
    for (const [path, budget, minimum] of [
      [STAGE4_GATE_RECIPES_FILE, RECIPES_BYTE_BUDGET, 1024],
      [".claude/agents/orchestrator-stage-4.md", PER_FILE_BYTE_BUDGET["orchestrator-stage-4.md"], 2048],
      [".claude/agents/orchestrator-stage-4-gate.md", PER_FILE_BYTE_BUDGET["orchestrator-stage-4-gate.md"], 2048],
    ] as const) {
      const headroom = budget - statSync(resolve(ROOT, path)).size;
      assert.ok(headroom >= minimum, `${path}: folga ${headroom} bytes (mínimo ${minimum}); faltam ${minimum - headroom} bytes; ${MOVE_HINT}`);
    }
  });

  it("todo arquivo com teto ainda existe na lista de playbooks", () => {
    for (const file of Object.keys(PER_FILE_BYTE_BUDGET)) {
      assert.ok((ORCHESTRATOR_FILES as readonly string[]).includes(file), `${file} tem teto mas saiu de ORCHESTRATOR_FILES`);
    }
  });

  it(`#14929: pré-gate + gate somam até ${STAGE4_TURN_BYTE_BUDGET} bytes (custo fixo por turno do gate)`, () => {
    // Exclusão explícita: se o fallback voltar à lista, a soma continua só do turno.
    const turnFiles = (STAGE4_PLAYBOOK_FILES as readonly string[]).filter((p) => p !== STAGE4_FALLBACK_FILE);
    assert.equal(turnFiles.length, 2, "esperados os 2 arquivos de turno (pré-gate + gate)");
    const total = turnFiles.reduce((acc, p) => acc + statSync(resolve(ROOT, p)).size, 0);
    assertByteBudget(turnFiles.join(" + "), total, STAGE4_TURN_BYTE_BUDGET, `; ${MOVE_HINT}`);
  });

  it(`cartão de receitas do gate fica em até ${RECIPES_BYTE_BUDGET} bytes`, () => {
    const bytes = statSync(resolve(ROOT, STAGE4_GATE_RECIPES_FILE)).size;
    assertByteBudget(STAGE4_GATE_RECIPES_FILE, bytes, RECIPES_BYTE_BUDGET);
  });

  it("#16062: estouro informa arquivo e quantidade exata de bytes excedidos", () => {
    assertByteBudget("fixture.md", 100, 100);
    assert.throws(() => assertByteBudget("fixture.md", 141, 100), {
      message: "fixture.md tem 141 bytes (teto 100); excede em 41 bytes",
    });
  });
});

describe("#14033: divisão do playbook da Etapa 4", () => {
  const pre = readFileSync(resolve(ROOT, STAGE4_PLAYBOOK_FILES[0]), "utf8");
  const gate = readFileSync(resolve(ROOT, STAGE4_PLAYBOOK_FILES[1]), "utf8");
  const recipes = readFileSync(resolve(ROOT, STAGE4_GATE_RECIPES_FILE), "utf8");
  const fallback = readFileSync(resolve(ROOT, STAGE4_FALLBACK_FILE), "utf8");

  it("pré-gate termina no §4c e manda ler o arquivo do gate, inclusive em auto_approve", () => {
    assert.ok(pre.includes("### 4c."), "pré-gate precisa ter o §4c");
    assert.ok(!pre.includes("### 4d. Gate humano"), "§4d saiu do pré-gate");
    assert.ok(!pre.includes("### 4e."), "§4e saiu do pré-gate");
    assert.match(pre, /orchestrator-stage-4-gate\.md/);
    assert.match(pre, /auto_approve = true[^\n]*§4e/);
    assert.match(pre, /stage-4-gate-receitas\.md/);
  });

  it("#14929/#14944: todo ponteiro → fallback § dos arquivos de turno nomeia uma seção que existe no fallback", () => {
    const sections = [...fallback.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    assert.ok(sections.length >= 20, `fallback com só ${sections.length} seções`);
    let checked = 0;
    for (const [name, text] of [["pré-gate", pre], ["gate", gate], ["receitas", recipes]] as const) {
      const pointers = extractFallbackPointers(text);
      assert.ok(pointers.length > 0, `${name} sem ponteiro para o fallback`);
      for (const ptr of pointers) {
        for (const part of ptr.split("/")) {
          checked++;
          assert.ok(
            sections.some((s) => pointerMatchesSection(part, s)),
            `${name}: ponteiro "fallback §${ptr}" sem seção correspondente no fallback (id + todas as palavras no título)`,
          );
        }
      }
    }
    assert.ok(checked >= 40, `só ${checked} ponteiros conferidos`);
  });

  it("#14944: menção ao fallback nos arquivos de turno sempre nomeia a seção (§)", () => {
    for (const [name, text] of [["pré-gate", pre], ["gate", gate]] as const) {
      const bare = [...text.matchAll(/→ fallback(?! §)|orchestrator-stage-4-fallback\.md`?(?! §)(?!`)/g)]
        .map((m) => text.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\n/g, " "));
      // A nota do topo de cada arquivo apresenta o fallback (sem seção) e explica o formato do ponteiro.
      const allowed = bare.filter((ctx) => !/vivem em `context\/orchestrator-stage-4-fallback\.md`/.test(ctx));
      assert.deepEqual(allowed, [], `${name}: menção ao fallback sem § (nomear a seção)`);
    }
  });

  it("arquivo do gate tem §4d, §4d.1, §4d.1a, §4d.1b, §4e e a fronteira pós-gate, nessa ordem", () => {
    const markers = [
      "### 4d. Gate humano (#1694)",
      "### 4d.1 — Edição inline",
      "### 4d.1a — Cascata",
      "### 4d.1b — Promover item do pool",
      "### 4e. Escrever sentinel",
      "## Fluxo pós-gate — fronteira de contexto (#6171)",
    ];
    let last = -1;
    for (const m of markers) {
      const idx = gate.indexOf(m);
      assert.ok(idx > last, `${m} ausente ou fora de ordem no arquivo do gate`);
      last = idx;
    }
    assert.match(gate, /^---\nname: orchestrator-stage-4-gate\n/);
    assert.match(gate, /stage-4-gate-receitas\.md/);
  });

  it("narrativa movida para docs/ continua lá, citada pela âncora", () => {
    const history = readFileSync(resolve(ROOT, "docs/orchestrator-stage-narrative-history.md"), "utf8");
    for (const anchor of ["stage-4-pesquisa-nova-sincrona", "stage-4-fronteira-pos-gate-6171"]) {
      assert.ok(history.includes(`### ${anchor}`), `docs/ sem a seção ${anchor}`);
      assert.ok(gate.includes(`#${anchor}`), `o gate não cita ${anchor}`);
    }
  });

  it("toda âncora #stage-4-* citada pelo pré-gate (ou pelo fallback dele, #14929) existe em docs/ (#14195)", () => {
    // #14195 moveu narrativa do pré-gate para o doc de histórico, deixando no
    // playbook só a referência pela âncora: âncora sem seção é link morto.
    const history = readFileSync(resolve(ROOT, "docs/orchestrator-stage-narrative-history.md"), "utf8");
    const anchors = [...new Set((pre + "\n" + fallback).match(/#stage-4-[a-z0-9-]+/g) ?? [])];
    assert.ok(anchors.length >= 20, `pré-gate + fallback citam só ${anchors.length} âncoras #stage-4-*`);
    for (const a of anchors) {
      assert.ok(history.includes(`\n### ${a.slice(1)}\n`), `docs/ sem a seção ${a.slice(1)} citada pelo pré-gate`);
    }
  });

  it("cartão cobre os tipos de pedido da issue com os scripts do playbook", () => {
    const required = [
      "swap-destaque-link.ts",       // trocar link
      "remove-pool-item.ts",         // cortar item
      "move-pool-item.ts",           // mover item
      "reorder-destaques.ts",        // reordenar
      "swap-destaque.ts",            // trocar destaque (pool)
      "swap-destaques.ts",           // trocar destaque (URL nova)
      "promote-to-destaque.ts",      // promover (2 destaques)
      "splice-social-sections.ts",   // reescrever social
      "run-fact-checker.ts",         // refazer fact-check
      "stage4-factcheck-post.ts",    // refazer fact-check: composto pós-agente (#14116)
      "stage4-cascade-status.ts",    // cascata
      "stage4-social-reseal.ts",     // re-humanização: composto (#14116)
    ];
    for (const s of required) {
      assert.ok(recipes.includes(s), `cartão sem ${s}`);
      assert.ok(pre.includes(s) || gate.includes(s) || fallback.includes(s), `${s} citado no cartão mas ausente dos playbooks`);
    }
    assert.match(recipes, /vale o playbook|o playbook vence o cartão/);
  });
});
