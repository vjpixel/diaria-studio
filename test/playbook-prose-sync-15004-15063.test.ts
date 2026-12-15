/**
 * #15004 / #15063 — prosa de skill/playbook que ficou atrás do código.
 *
 * #15004: desde a PR #15034 o `cleanup-merged-worktrees.ts` imprime a triagem
 * somente leitura dos preservados ao final. As SKILL.md do overnight e do
 * develop ainda mandavam rodar `triage-preserved-worktrees.ts` como 2º comando,
 * o passo que ficou sem rodar na rodada 261206d.
 * #15063: os playbooks da Etapa 2 não citavam o kill switch da sonda da
 * Clarice (`CLARICE_PROBE=off` / `clarice_probe.enabled`, #15050).
 */
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// #15651: o caminho do `--report` precisa apontar para o relatório DESTA
// sessão; com sufixo de colisão, o slot sem sufixo é o de outra sessão.
const REPORT_PATH = {
  overnight: {
    flag: 'data/overnight/\\{AAMMDD\\}/report\\.md',
    suffix: /com o sufixo de colisão se houver/,
  },
  develop: {
    flag: 'data/develop/\\{AAMMDD\\}\\{suffix\\}/report\\.md',
    suffix: /resolve-develop-plan-path\.ts` resolveu[^.]*derived-after-collision`, com o sufixo/,
  },
} as const;

for (const [skill, kind] of [['diaria-overnight', 'overnight'], ['diaria-develop', 'develop']] as const) {
  test(`${skill}: o cleanup grava no report.md a triagem que já imprime (#15004, #15651)`, () => {
    const text = read(`.claude/skills/${skill}/SKILL.md`);
    const line = text.split('\n').find((l) => l.includes('Worktrees preservados')) ?? '';
    assert.ok(line, 'linha da seção "## Worktrees preservados" não encontrada');
    assert.match(line, /cleanup-merged-worktrees\.ts` imprime ao final/);
    assert.doesNotMatch(line, /rodar `npx tsx scripts\/triage-preserved-worktrees\.ts`/);
    // #15651: a tabela entra no relatório pela flag `--report`, não anexada à mão.
    const reportFlag = new RegExp(
      `npx tsx scripts/cleanup-merged-worktrees\\.ts --report ${REPORT_PATH[kind].flag}`,
    );
    assert.match(line, reportFlag);
    assert.match(line, REPORT_PATH[kind].suffix, 'o caminho do --report não menciona o sufixo de colisão');
    assert.doesNotMatch(line, /anexar ao fim do `report\.md`/);
  });
}

test('o --report que a prosa do #15651 descreve continua no cleanup', () => {
  const cleanup = read('scripts/cleanup-merged-worktrees.ts');
  assert.match(cleanup, /resolveReportArg\(args\.report\)/);
});

test('o código que a prosa do #15004 descreve continua lá', () => {
  const cleanup = read('scripts/cleanup-merged-worktrees.ts');
  assert.match(cleanup, /import\("\.\/triage-preserved-worktrees\.ts"\)/);
});

for (const playbook of ['orchestrator-stage-2.md', 'orchestrator-stage-2-fallback.md']) {
  test(`${playbook} cita o kill switch da sonda da Clarice (#15063)`, () => {
    const text = read(`.claude/agents/${playbook}`);
    assert.match(text, /probe_empty/);
    assert.match(text, /`CLARICE_PROBE=off`/);
    assert.match(text, /`clarice_probe\.enabled: false`/);
  });
}
