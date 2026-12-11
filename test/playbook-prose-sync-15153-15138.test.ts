/**
 * test/playbook-prose-sync-15153-15138.test.ts (#15153, #15138)
 *
 * #15138 (regressão): o aviso NÃO bloqueante `clarice-pending-at-publish` do
 * Stage 5 §5a mandava rodar `render-halt-banner.ts` sem `--warning`, e o banner
 * dizia "PIPELINE PAROU" com a ação "seguindo o dispatch". O script ganhou a
 * flag no PR #15155; aqui trava o playbook: toda chamada do banner cuja ação
 * diz que a pipeline segue leva `--warning`.
 *
 * #15153: a prosa de fallback/referência cita os passos novos da rodada 261209
 * — `replace-unreadable-highlights.ts` no fallback da Etapa 2 (o runner já o
 * executa, #15131) e `redate-edition.ts` no gate da Etapa 4 (#15129).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENTS = resolve(ROOT, ".claude/agents");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

/** Spans de código inline que chamam o banner de halt. */
function bannerCalls(text: string): string[] {
  return text.match(/`npx tsx scripts\/render-halt-banner\.ts[^`]*`/g) ?? [];
}

/** Ação de um banner que diz que a pipeline continua (não é halt). */
const NON_BLOCKING_ACTION = /--action\s+"[^"]*\bseguindo\b/i;

describe("#15138 — banner do aviso não bloqueante usa --warning", () => {
  it("Stage 5 §5a clarice-pending-at-publish chama render-halt-banner com --warning", () => {
    const stage5 = read(".claude/agents/orchestrator-stage-5.md");
    const para = stage5.split("\n").find((l) => l.includes("**`clarice-pending-at-publish`"));
    assert.ok(para, "parágrafo clarice-pending-at-publish ausente do Stage 5");
    const calls = bannerCalls(para);
    assert.equal(calls.length, 1, `esperava 1 chamada do banner, achei ${calls.length}`);
    assert.match(calls[0], /\s--warning\b/, `sem --warning: ${calls[0]}`);
  });

  it("nenhum playbook de agent chama o banner de HALT com ação 'seguindo ...'", () => {
    const offenders: string[] = [];
    for (const f of readdirSync(AGENTS).filter((x) => x.endsWith(".md"))) {
      for (const call of bannerCalls(readFileSync(resolve(AGENTS, f), "utf8"))) {
        if (NON_BLOCKING_ACTION.test(call) && !/\s--warning\b/.test(call)) offenders.push(`${f}: ${call}`);
      }
    }
    assert.deepEqual(offenders, []);
  });
});

describe("#15153 — prosa cita os passos novos", () => {
  it("fallback da Etapa 2 descreve replace-unreadable-highlights.ts", () => {
    assert.ok(existsSync(resolve(ROOT, "scripts/replace-unreadable-highlights.ts")));
    const fb = read(".claude/agents/orchestrator-stage-2-fallback.md");
    assert.match(fb, /npx tsx scripts\/replace-unreadable-highlights\.ts --edition-dir \{EDITION_DIR\}\//);
    assert.match(fb, /source_text_overrides/);
    // Ordem do runner (scripts/stage-2-run.ts): depois do download do passo 0.
    const idxRefresh = fb.indexOf("refresh-destaque-sources.ts --edition-dir {EDITION_DIR}/ --approved");
    const idxUnread = fb.indexOf("replace-unreadable-highlights.ts");
    assert.ok(idxRefresh >= 0 && idxUnread > idxRefresh, "passo 0a precisa vir depois do passo 0");
  });

  it("gate da Etapa 4 cita redate-edition.ts para troca de data", () => {
    assert.ok(existsSync(resolve(ROOT, "scripts/redate-edition.ts")));
    const gate = read(".claude/agents/orchestrator-stage-4-gate.md");
    assert.match(gate, /npx tsx scripts\/redate-edition\.ts --from \{antiga\} --to \{nova\}/);
  });
});
