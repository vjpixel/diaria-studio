import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir, hostname } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  resolveEffort,
  buildReviewInstruction,
  isOvernightRoundActive,
  logEffortDecision,
  REVIEW_AGENT,
  REVIEW_FLEET_MAX,
  REVIEW_AGENT_MODEL,
  SELF_REVIEW_MARKER,
  DEFAULT_EFFORT,
  EFFORT_DIFF_LINE_THRESHOLD,
  MAX_EFFORT_DIFF_LINE_THRESHOLD,
  OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD,
  REVIEW_FLEET_HIGH,
  extractCreatedPrUrl,
  isGhPrCreateCommand,
  shouldEmitReviewInstruction,
  resolveEmitDecision,
  logSuppressedReviewInstruction,
  shouldLogSuppressedReviewInstruction,
  extractPtCloseIssueNumbers,
  extractEnCloseIssueNumbers,
  computeCloseKeywordAddendum,
  extractPrNumberFromUrl,
  ensureCloseKeywords,
} from "../.claude/hooks/pr-create-review.mjs";

// #2754/#3322/#3326: overnight (token-sensitive) sempre resolveu /code-review
// low via branch-prefix (#2754) ou guard de sessão ativa (#3322). #3326
// (260711) estendeu esse `low` pra default GERAL; #4234 (260728) devolveu o
// default pra `max` a pedido do editor ("por enquanto"), preservando intacto o
// desconto de overnight. O que NUNCA mudou nesse vai-e-vem: overnight resolve
// `low`, e estado indeterminado (gh indisponível, PR sem número reconhecível na
// URL, checkRoundActive lançando erro) resolve `max` como fail-safe — os testes
// abaixo travam essas duas pontas via DEFAULT_EFFORT, então uma troca futura da
// constante mexe num teste só.
// Regressão do PR que introduziu a branch-detection original — sem isso, todo
// PR (inclusive overnight/*) voltaria a pagar o custo do review multi-agente
// max por cima do self-review interno da skill.
//
// Todos os testes de resolveEffort injetam `checkRoundActive: () => false`
// explicitamente — sem isso, o default real (isOvernightRoundActive) leria
// `data/overnight/` do disco desta máquina, tornando o teste dependente de
// estado externo (uma rodada overnight genuinamente em progresso na máquina
// que roda a suíte mudaria o resultado).
const noActiveRound = () => false;
const activeRound = () => true;

describe("resolveEffort (#2754)", () => {
  it("branch overnight/* → low, sem warning", () => {
    const execFn = () => "overnight/fix-1234\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.warning, null);
  });

  it("branch overnight/batch-social-1234 → low (prefixo, não match exato)", () => {
    const execFn = () => "overnight/batch-social-1234\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
  });

  // #3326 tinha fixado `low` aqui; #4234 devolveu o default pra `max` a pedido
  // do editor ("por enquanto"). Desde #4813, o caminho "sem sinal de overnight"
  // não vai mais direto pro DEFAULT_EFFORT — resolve por tamanho de diff. Estes
  // dois fixtures usam um `execFn` de UM só argumento (ignora `args`), então a
  // MESMA string de branch também é devolvida pra chamada de
  // `additions,deletions,files` — não é JSON válido, `getDiffLineCount` cai no catch
  // e retorna `null`, e É ISSO que faz o teste cair no ramo "tamanho
  // desconhecido" (reason "default"), não um diff grande implícito. Deixado
  // explícito via a asserção de `reason` abaixo — sem ela, um bug que fizesse
  // `getDiffLineCount` interpretar a string do branch como diff "grande" por
  // acidente passaria batido aqui.
  it("branch develop/fix-1234, sem rodada ativa, tamanho de diff desconhecido → DEFAULT_EFFORT", () => {
    const execFn = () => "develop/fix-1234\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.warning, null);
    assert.equal(result.reason, "default");
  });

  it("branch sem prefixo especial (manual), sem rodada ativa, tamanho de diff desconhecido → DEFAULT_EFFORT", () => {
    const execFn = () => "fix-something\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.warning, null);
    assert.equal(result.reason, "default");
  });

  // #4234: trava o VALOR da constante. É o único teste que precisa mudar quando
  // o editor reverter a decisão provisória — o resto da suíte se ajusta sozinho.
  it("DEFAULT_EFFORT é `max` (decisão provisória do editor, #4234)", () => {
    assert.equal(DEFAULT_EFFORT, "max");
  });

  // #4234: o risco concreto de mexer no default é levar junto o desconto de
  // overnight (#2754/#3322) — que é o caminho token-sensível e NÃO deve seguir
  // DEFAULT_EFFORT. Com o default em `max` os dois valores diferem, então este
  // teste passa a distinguir de verdade (entre #3326 e #4234 era tautológico).
  it("desconto de overnight sobrevive ao default: branch overnight/* → low ≠ DEFAULT_EFFORT", () => {
    const execFn = () => "overnight/fix-1234\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.notEqual(result.effort, DEFAULT_EFFORT);
  });

  it("gh indisponível/erro → fail-safe max", () => {
    const execFn = () => {
      throw new Error("gh: command not found");
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.warning, null);
  });

  it("URL sem número de PR reconhecível → fail-safe max (nem chama execFn)", () => {
    let called = false;
    const execFn = () => {
      called = true;
      return "overnight/fix-1\n";
    };
    const result = resolveEffort("https://github.com/o/r/not-a-pr-url", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(called, false, "não deveria invocar gh sem número de PR");
  });

  // O discriminador aqui é o `warning`, não o effort: um false-positive no
  // `startsWith` faria o early-return `{effort:"low", warning:null}` disparar
  // ANTES do checkRoundActive, engolindo o warning. Checar o warning pega essa
  // regressão em qualquer DEFAULT_EFFORT — inclusive no período #3326→#4234, em
  // que ambos os caminhos resolviam "low" e o effort sozinho nada distinguia.
  it("branch com substring 'overnight' mas não como prefixo, com rodada ativa → low COM warning (evita false-positive no startsWith)", () => {
    const execFn = () => "feature/overnight-related-refactor\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
    assert.equal(result.effort, "low");
    assert.match(result.warning, /não usa o prefixo overnight\//);
  });

  // #3322: guard determinístico independente de naming — regressão direta do
  // incidente #3321 (rodada 260710: ~50 PRs, zero com prefixo overnight/,
  // gating nunca disparou low a noite inteira).
  describe("guard de sessão ativa (#3322)", () => {
    it("branch sem prefixo overnight/ + rodada ativa → low, COM warning", () => {
      const execFn = () => "fix-3321-branch-naming\n";
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "low");
      assert.match(result.warning, /não usa o prefixo overnight\//);
      assert.match(result.warning, /#3321/);
    });

    it("branch overnight/* + rodada ativa → low, SEM warning (naming já correto, nada a avisar)", () => {
      const execFn = () => "overnight/fix-1234\n";
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "low");
      assert.equal(result.warning, null);
    });

    // Sem prefixo overnight/ e sem rodada ativa, não é o guard quem resolve:
    // cai no DEFAULT_EFFORT de resolveEffort, sem passar pelo branch de warning.
    it("branch sem prefixo + SEM rodada ativa → DEFAULT_EFFORT (não é o guard quem resolve)", () => {
      const execFn = () => "fix-something\n";
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
      assert.equal(result.effort, DEFAULT_EFFORT);
      assert.equal(result.warning, null);
    });

    // #3326: max sobrevive só como fail-safe de estado indeterminado — não mais
    // "a mesma direção do default geral" (que agora é low). checkRoundActive
    // lançando erro é capturado pelo catch-all de resolveEffort, que mantém max
    // deliberadamente mesmo com low sendo o default em todo o resto.
    it("checkRoundActive lançando erro → fail-safe max (única sobra do max fora do estado normal)", () => {
      const execFn = () => "fix-something\n";
      const throwingCheck = () => {
        throw new Error("disco indisponível");
      };
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, throwingCheck);
      assert.equal(result.effort, "max");
    });
  });
});

// #4813 (generaliza #4243): effort por tamanho de diff virou o critério
// PRIMÁRIO pra toda PR sem sinal de overnight, não mais um piso barato só pra
// diffs triviais. Limiar original 300 (EFFORT_DIFF_LINE_THRESHOLD), decisão do
// editor registrada em
// https://github.com/vjpixel/diaria-studio/issues/4813#issuecomment-5235991770
// — mediana de 497 linhas / p90 1.375 medidos na própria issue, 34% dos PRs
// recentes abaixo de 300 linhas.
//
// #5420 (260816): limiar subiu de 300 para 500 — a mediana de agosto (497
// linhas) já caía no fleet caro de 5 agentes com o limiar em 300; o editor
// revisitou a decisão com esse dado novo e escolheu a outra opção que o #4813
// já tinha discutido (500). Ver `EFFORT_DIFF_LINE_THRESHOLD` no hook pra
// justificativa completa. Este bloco trava: diff pequeno (< limiar) → low;
// diff grande CONHECIDO (≥ limiar) → max explícito com reason "diff_grande"
// (distinto de "default"); e qualquer falha ao obter o tamanho do diff cai no
// DEFAULT_EFFORT normal (reason "default") — nunca em "pular o review".
//
// `execFn` aqui precisa discriminar por chamada (branch vs. diff stats),
// diferente dos mocks acima (que ignoram os args): resolveEffort agora faz
// duas chamadas de `gh` quando não há sinal de overnight.
describe("resolveEffort — effort por tamanho de diff (#4813, generaliza #4243; limiar 500 desde #5420)", () => {
  function makeExecFn({ branch = "develop/fix-4813\n", diff }: { branch?: string; diff?: string } = {}) {
    return (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) {
        if (diff === undefined) throw new Error("gh pr view --json additions,deletions,files failed");
        return diff;
      }
      return branch;
    };
  }

  it("pondera apenas test/ pela metade nos dois limiares (#14112)", () => {
    // #14931/#14984: acima do piso de cada caminho (500 geral, 1000
    // overnight) a faixa é `high` até 1500 nos dois.
    for (const [branch, threshold, above] of [
      ["develop/fix-14112", EFFORT_DIFF_LINE_THRESHOLD, "high"],
      ["overnight/fix-14112", OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD, "high"],
    ] as const) {
      for (const [codeLines, testLines, expected] of [
        [200, (threshold - 200) * 2 - 1, "low"], // meia linha abaixo
        [200, (threshold - 200) * 2, above],
        [0, threshold * 2 - 1, "low"],
        [0, threshold * 2, above], // teste grande ainda recebe review multi-agente
      ] as const) {
        const diff = JSON.stringify({
          additions: codeLines + testLines - 1, deletions: 1,
          files: [
            { path: "scripts/example.ts", additions: codeLines, deletions: 0 },
            { path: "test/nested/example.test.ts", additions: testLines - 1, deletions: 1 },
          ],
        });
        const result = resolveEffort("https://github.com/o/r/pull/1", makeExecFn({ branch, diff }), noActiveRound);
        assert.equal(result.effort, expected, `${branch}: ${codeLines} + ${testLines}/2`);
      }
    }
  });

  it("não desconta outros diretórios ou arquivos omitidos da lista (#14112)", () => {
    for (const files of [
      [{ path: "scripts/test/example.ts", additions: 700, deletions: 0 }],
      [{ path: "tests/example.ts", additions: 700, deletions: 0 }],
      [{ path: "test/example.ts", additions: 100, deletions: 0 }], // 600 omitidas
    ]) {
      const diff = JSON.stringify({ additions: 700, deletions: 0, files });
      // 700 linhas sem desconto → faixa `high` (#14931); com desconto seriam 350 → `low`.
      assert.equal(resolveEffort("https://github.com/o/r/pull/1", makeExecFn({ diff }), noActiveRound).effort, "high");
    }
  });

  it("dados de arquivos inválidos preservam fallback de tamanho desconhecido (#14112)", () => {
    for (const files of [null, {}, [{ path: "test/a.ts", additions: -1, deletions: 0 }],
      [{ path: "test/a.ts", additions: 900, deletions: 0 }]]) {
      const diff = JSON.stringify({ additions: 700, deletions: 0, files });
      const result = resolveEffort("https://github.com/o/r/pull/1", makeExecFn({ diff }), noActiveRound);
      assert.equal(result.effort, "max");
      assert.equal(result.reason, "default");
    }
  });

  it("diff pequeno (< limiar) → low, mesmo com DEFAULT_EFFORT configurado como max", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: 1, deletions: 0 }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.notEqual(result.effort, DEFAULT_EFFORT);
    assert.equal(result.warning, null);
    assert.equal(result.reason, "diff_pequeno");
  });

  // Regressão de comportamento mais importante do #4813 (e ainda válida pós
  // #5420, com o limiar em 500): uma faixa média de linhas, que ANTES do
  // #4813 caía direto no DEFAULT_EFFORT/fleet de 5 agentes (só o piso <50 do
  // #4243 rebaixava pra low), resolve `low` — prova que o alargamento do
  // limiar de fato mudou o comportamento da faixa média, não só preservou o
  // antigo piso.
  it("diff de 190 linhas (faixa média, bem acima do antigo piso de 50 e abaixo do limiar atual) → low", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: 150, deletions: 40 }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "diff_pequeno");
  });

  it("diff de exatamente 1 linha abaixo do limiar → low, reason diff_pequeno", () => {
    const execFn = makeExecFn({
      diff: JSON.stringify({ additions: EFFORT_DIFF_LINE_THRESHOLD - 1, deletions: 0 }),
    });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "diff_pequeno");
  });

  it("diff exatamente no limiar (500 linhas, #5420) → NÃO é pequeno (limiar é exclusivo), resolve high por tamanho (#14931)", () => {
    const execFn = makeExecFn({
      diff: JSON.stringify({ additions: EFFORT_DIFF_LINE_THRESHOLD, deletions: 0 }),
    });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "high");
    assert.equal(result.reason, "diff_medio");
  });

  // #5420: os dois lados concretos do limiar de 500 pedidos na decisão do
  // editor — 400 linhas (abaixo) e 600 linhas (acima) — travados com números
  // literais (não relativos à constante), pra uma futura troca da constante
  // não conseguir mascarar uma regressão na REGRA (o teste acima, relativo a
  // `EFFORT_DIFF_LINE_THRESHOLD`, já cobre "no limiar" e "1 abaixo do limiar"
  // pra qualquer valor da constante; estes dois cobrem os valores que a
  // própria issue usou como exemplo).
  it("diff de 400 linhas (#5420, abaixo do limiar de 500) → low", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: 250, deletions: 150 }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "diff_pequeno");
  });

  it("diff de 600 linhas (#5420, acima do limiar de 500) → high (#14931)", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: 400, deletions: 200 }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "high");
    assert.equal(result.reason, "diff_medio");
  });

  it("diff grande com tamanho conhecido (2000 linhas) → max, reason diff_grande (distinto de default)", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: 1400, deletions: 600 }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.warning, null);
    assert.equal(result.reason, "diff_grande");
    assert.notEqual(result.reason, "default");
  });

  it("falha ao obter o tamanho do diff (gh lança erro) → resolve o DEFAULT_EFFORT, reason default, nunca 'skip'", () => {
    const execFn = makeExecFn({}); // diff undefined → a chamada de stats lança
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.reason, "default");
  });

  it("falha ao obter o tamanho do diff (JSON malformado) → resolve o DEFAULT_EFFORT, reason default, nunca 'skip'", () => {
    const execFn = (_cmd: string, args: string[]) => (args.includes("additions,deletions,files") ? "not valid json" : "develop/fix-4813\n");
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.reason, "default");
  });

  it("campos additions/deletions não-numéricos → tratado como falha, resolve o DEFAULT_EFFORT, reason default", () => {
    const execFn = makeExecFn({ diff: JSON.stringify({ additions: "n/a", deletions: null }) });
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.reason, "default");
  });

  // #6393 (260827): substitui o antigo "branch overnight/* já resolve low sem
  // sequer checar o tamanho do diff" — a issue removeu exatamente esse
  // curto-circuito incondicional. Overnight agora TAMBÉM checa o diff, só que
  // contra um limiar PRÓPRIO e maior (`OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD`,
  // 1000) — overnight segue mais barato que develop no mesmo tamanho, mas
  // deixa de ser barato incondicional. Estes 4 casos travam a matriz completa
  // pedida pelo aceite da issue.
  it("#6393: branch overnight/* com diff PEQUENO (< limiar overnight) → low, reason branch_overnight (checando o diff)", () => {
    let diffChecked = false;
    const execFn = (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) {
        diffChecked = true;
        return JSON.stringify({ additions: 500, deletions: 400 }); // 900 < 1000
      }
      return "overnight/fix-1234\n";
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "branch_overnight");
    assert.equal(diffChecked, true, "#6393: overnight passou a checar o diff, diferente do comportamento pré-#6393");
  });

  it("#14984: branch overnight/* com diff MÉDIO (1100, entre 1000 e 1500) → high, reason branch_overnight_diff_medio", () => {
    const execFn = (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) return JSON.stringify({ additions: 700, deletions: 400 }); // 1100
      return "overnight/fix-1234\n";
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "high");
    assert.equal(result.reason, "branch_overnight_diff_medio");
  });

  it("#6393/#14984: branch overnight/* com diff exatamente no limiar overnight (1000) → high (piso exclusivo do low, mesma semântica do geral)", () => {
    const execFn = (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) {
        return JSON.stringify({ additions: OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD, deletions: 0 });
      }
      return "overnight/fix-1234\n";
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "high");
    assert.equal(result.reason, "branch_overnight_diff_medio");
  });

  it("#6393/#14984: branch overnight/* com diff GRANDE (> 1500) → max, reason branch_overnight_diff_grande", () => {
    const execFn = (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) return JSON.stringify({ additions: 1200, deletions: 400 }); // 1600 > 1500
      return "overnight/fix-1234\n";
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.reason, "branch_overnight_diff_grande");
  });

  it("#6393: branch overnight/* com diff DESCONHECIDO (gh falha) → low, reason branch_overnight (fail-direction barata preservada, nunca DEFAULT_EFFORT)", () => {
    const execFn = (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) throw new Error("gh pr view --json additions,deletions,files failed");
      return "overnight/fix-1234\n";
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "branch_overnight");
    assert.notEqual(result.reason, "default"); // nunca cai no fallback do caminho geral
  });

  // #6393: mesma matriz para o guard de sessão ativa (#3322) — o warning de
  // naming é ortogonal ao tamanho do diff, então sai igual nos dois lados.
  describe("sessao_overnight_ativa com limiar próprio (#6393)", () => {
    it("diff pequeno (< limiar overnight) → low, reason sessao_overnight_ativa, COM warning", () => {
      const execFn = (_cmd: string, args: string[]) => {
        if (args.includes("additions,deletions,files")) return JSON.stringify({ additions: 100, deletions: 50 });
        return "fix-3321-branch-naming\n";
      };
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "low");
      assert.equal(result.reason, "sessao_overnight_ativa");
      assert.match(result.warning, /não usa o prefixo overnight\//);
    });

    it("diff médio (1100) → high, reason sessao_overnight_ativa_diff_medio, COM warning (#14984)", () => {
      const execFn = (_cmd: string, args: string[]) => {
        if (args.includes("additions,deletions,files")) return JSON.stringify({ additions: 700, deletions: 400 });
        return "fix-3321-branch-naming\n";
      };
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "high");
      assert.equal(result.reason, "sessao_overnight_ativa_diff_medio");
      assert.match(result.warning, /não usa o prefixo overnight\//);
    });

    it("diff grande (> 1500) → max, reason sessao_overnight_ativa_diff_grande, COM warning", () => {
      const execFn = (_cmd: string, args: string[]) => {
        if (args.includes("additions,deletions,files")) return JSON.stringify({ additions: 1200, deletions: 400 });
        return "fix-3321-branch-naming\n";
      };
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "max");
      assert.equal(result.reason, "sessao_overnight_ativa_diff_grande");
      assert.match(result.warning, /não usa o prefixo overnight\//);
    });

    it("diff desconhecido (gh falha) → low, reason sessao_overnight_ativa (fail-direction barata preservada)", () => {
      const execFn = (_cmd: string, args: string[]) => {
        if (args.includes("additions,deletions,files")) throw new Error("gh pr view --json additions,deletions,files failed");
        return "fix-3321-branch-naming\n";
      };
      const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
      assert.equal(result.effort, "low");
      assert.equal(result.reason, "sessao_overnight_ativa");
    });
  });

  // #6393 aceite: as 4 combinações — overnight pequeno → low, overnight
  // grande → max, geral pequeno → low, geral grande → max — travadas juntas
  // num único bloco, pros dois limiares distintos (500 geral / 1000 overnight)
  // nunca serem confundidos um pelo outro numa futura mudança.
  describe("#6393 — matriz dos dois limiares (overnight 1000 vs. geral 500)", () => {
    function execFnFor(branch: string, diff: Record<string, unknown>) {
      return (_cmd: string, args: string[]) => (args.includes("additions,deletions,files") ? JSON.stringify(diff) : branch);
    }

    it("overnight pequeno (900 < 1000) → low", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("overnight/fix-1\n", { additions: 900, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "low");
    });

    it("overnight médio (1100 >= 1000) → high (#14984)", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("overnight/fix-1\n", { additions: 1100, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "high");
    });

    it("overnight grande (1700 > 1500) → max (#14984)", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("overnight/fix-1\n", { additions: 1700, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "max");
    });

    it("geral pequeno (400 < 500) → low", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("develop/fix-1\n", { additions: 400, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "low");
    });

    it("geral médio (700 >= 500) → high (#14931)", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("develop/fix-1\n", { additions: 700, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "high");
    });

    it("geral grande (1700 > 1500) → max (#14931)", () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("develop/fix-1\n", { additions: 1700, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, "max");
    });

    // O ponto do #6393: um diff de 900 linhas passava batido como `low` no
    // caminho overnight ANTES desta issue (curto-circuito incondicional) e
    // CONTINUA `low` agora — só porque 900 < 1000 (limiar overnight), não
    // porque overnight ainda ignora o tamanho. Um diff nessa mesma faixa no
    // caminho geral já seria `max` (900 >= 500).
    it("900 linhas: overnight → low, geral → high (a mesma assimetria de limiar, não mais uma isenção total)", () => {
      const diff = { additions: 900, deletions: 0 };
      const overnight = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("overnight/fix-1\n", diff),
        noActiveRound,
      );
      const geral = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", diff), noActiveRound);
      assert.equal(overnight.effort, "low");
      assert.equal(geral.effort, "high");
    });
  });
});

// #14931 (261206): decisão do editor — o caminho GERAL tem três faixas:
// < 500 → low (1 agente); 500 a 1500 inclusive → high (2 agentes); > 1500 ou
// tamanho desconhecido → max (frota de 5). Bordas travadas com números
// LITERAIS (não relativos às constantes), pra uma troca de constante não
// mascarar regressão na regra. O overnight ganhou a mesma faixa `high` a
// partir do próprio piso de 1000 no #14984 (bloco final deste describe).
describe("resolveEffort — três faixas do caminho geral (#14931)", () => {
  function execFnFor(branch: string, diff: Record<string, unknown> | null) {
    return (_cmd: string, args: string[]) => {
      if (args.includes("additions,deletions,files")) {
        if (diff === null) throw new Error("gh pr view --json additions,deletions,files failed");
        return JSON.stringify(diff);
      }
      return branch;
    };
  }
  const geral = (lines: number) =>
    resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-14931\n", { additions: lines, deletions: 0 }), noActiveRound);

  it("constantes: 500 e 1500", () => {
    assert.equal(EFFORT_DIFF_LINE_THRESHOLD, 500);
    assert.equal(MAX_EFFORT_DIFF_LINE_THRESHOLD, 1500);
    assert.equal(OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD, 1000);
  });

  for (const [lines, effort, reason] of [
    [499, "low", "diff_pequeno"],
    [500, "high", "diff_medio"],
    [1000, "high", "diff_medio"],
    [1500, "high", "diff_medio"],
    [1501, "max", "diff_grande"],
  ] as const) {
    it(`${lines} linhas → ${effort} (${reason})`, () => {
      const result = geral(lines);
      assert.equal(result.effort, effort);
      assert.equal(result.reason, reason);
      assert.equal(result.warning, null);
    });
  }

  it("deletions contam na soma: 1000 + 500 → high; 1000 + 501 → max", () => {
    const at = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", { additions: 1000, deletions: 500 }), noActiveRound);
    const over = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", { additions: 1000, deletions: 501 }), noActiveRound);
    assert.equal(at.effort, "high");
    assert.equal(over.effort, "max");
  });

  it("peso 0,5 de test/ (#14112) vale igual: 1500 ponderadas → high; 1500,5 → max", () => {
    const mk = (testLines: number) => ({
      additions: 1000 + testLines, deletions: 0,
      files: [
        { path: "scripts/a.ts", additions: 1000, deletions: 0 },
        { path: "test/a.test.ts", additions: testLines, deletions: 0 },
      ],
    });
    const at = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", mk(1000)), noActiveRound);
    const over = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", mk(1001)), noActiveRound);
    assert.equal(at.effort, "high");
    assert.equal(over.effort, "max");
  });

  it("tamanho desconhecido no caminho geral → max (fail-safe), reason default", () => {
    const result = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", null), noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.reason, "default");
  });

  // #14984 (decisão do editor, 07/12/2026): o overnight ganha a faixa `high`
  // de 1000 a 1500, restaurando a premissa do #6393 (overnight nunca mais
  // caro que develop no mesmo tamanho de diff). Bordas com números literais.
  for (const [lines, effort, reason] of [
    [999, "low", "branch_overnight"],
    [1000, "high", "branch_overnight_diff_medio"],
    [1200, "high", "branch_overnight_diff_medio"],
    [1500, "high", "branch_overnight_diff_medio"],
    [1501, "max", "branch_overnight_diff_grande"],
  ] as const) {
    it(`#14984: overnight ${lines} linhas → ${effort} (${reason})`, () => {
      const result = resolveEffort(
        "https://github.com/o/r/pull/1",
        execFnFor("overnight/fix-1\n", { additions: lines, deletions: 0 }),
        noActiveRound,
      );
      assert.equal(result.effort, effort);
      assert.equal(result.reason, reason);
    });
  }

  it("#14984: sessão overnight ativa (sem prefixo) segue as mesmas bordas", () => {
    const ativa = (lines: number) =>
      resolveEffort("https://github.com/o/r/pull/1", execFnFor("fix-x\n", { additions: lines, deletions: 0 }), activeRound);
    assert.equal(ativa(1200).effort, "high");
    assert.equal(ativa(1200).reason, "sessao_overnight_ativa_diff_medio");
    assert.equal(ativa(1501).effort, "max");
    assert.equal(ativa(1501).reason, "sessao_overnight_ativa_diff_grande");
  });

  // O invariante do #6393 que o #14984 restaura: para todo tamanho conhecido,
  // o overnight nunca recebe mais agentes que o caminho geral.
  it("#14984: overnight nunca mais caro que o geral no mesmo diff (varredura 0..2000)", () => {
    const rank: Record<string, number> = { low: 1, high: 2, max: 5 };
    for (let lines = 0; lines <= 2000; lines += 50) {
      const diff = { additions: lines, deletions: 0 };
      const on = resolveEffort("https://github.com/o/r/pull/1", execFnFor("overnight/fix-1\n", diff), noActiveRound).effort;
      const ge = resolveEffort("https://github.com/o/r/pull/1", execFnFor("develop/fix-1\n", diff), noActiveRound).effort;
      assert.ok(rank[on] <= rank[ge], `${lines} linhas: overnight ${on} > geral ${ge}`);
    }
  });
});

// #5156: resolveEffort repassa `sessionId` pro `checkRoundActive` injetado —
// garante que o dado chega até o guard de sessão ativa, mesmo com o wrapper
// default reordenando os parâmetros pra não corromper repoRoot/machineTag/now
// de isOvernightRoundActive (ver comentário no próprio resolveEffort).
describe("resolveEffort — repassa sessionId pro checkRoundActive (#5156)", () => {
  it("checkRoundActive injetado recebe o sessionId passado a resolveEffort", () => {
    const execFn = () => "fix-something\n";
    let receivedSessionId;
    const checkRoundActive = (sid: string | undefined) => {
      receivedSessionId = sid;
      return true;
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, checkRoundActive, "sessao-xyz");
    assert.equal(receivedSessionId, "sessao-xyz");
    assert.equal(result.effort, "low");
  });

  it("sessionId omitido → checkRoundActive recebe undefined (não quebra mocks que ignoram o argumento)", () => {
    const execFn = () => "fix-something\n";
    let receivedSessionId: string | undefined = "not-called";
    const checkRoundActive = (sid: string | undefined) => {
      receivedSessionId = sid;
      return false;
    };
    resolveEffort("https://github.com/o/r/pull/1", execFn, checkRoundActive);
    assert.equal(receivedSessionId, undefined);
  });
});

describe("buildReviewInstruction (#2754)", () => {
  // O texto de `low` já alegou coisas que o default vigente desmentia, nas duas
  // direções. Sob #3326 (low = default geral) ele não podia falar em overnight,
  // porque low valia pra PR manual também. Sob #4234 (max = default) é o
  // inverso: `low` só é alcançável pelo desconto de overnight (#2754/#3322), e
  // chamá-lo de "#3326 default" mentia pro próprio agente que recebe a string —
  // além de mandar "peça max explicitamente" quando max JÁ é o default.
  // Achado do comment-analyzer na PR #4242.
  it("effort=low atribui o low ao desconto de overnight, sem alegar ser o default", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.match(msg, /LOW effort/);
    assert.match(msg, /overnight token-discount/);
    assert.doesNotMatch(msg, /#3326 default/);
  });

  // #4034: `/code-review` deixou de ser invocável via Skill tool (gate de
  // plataforma) — a instrução passou a pedir dispatch via Agent tool, nunca
  // mais `/code-review {effort} --comment` (que o Skill tool rejeitaria).
  it("instrui dispatch via Agent tool, não mais via Skill /code-review (#4034)", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.doesNotMatch(msg, /\/code-review low --comment/);
    assert.match(msg, /dispatch an Agent/i);
    assert.match(msg, /general-purpose/);
    // #9043 item 4: o Agent tool só aceita sonnet/opus/haiku/fable e não tem
    // effort — a instrução antiga ("model:claude-opus-5-5 effort:low") não era executável.
    assert.match(msg, /model: "opus"/);
    assert.doesNotMatch(msg, /claude-opus-5-5/);
    assert.doesNotMatch(msg, /effort:low explicit/);
    // fallback general-purpose também nomeia o modelo (#2019)
    assert.match(msg, /general-purpose` with `model: "opus"`/);
  });

  it("effort=max: code-reviewer/silent-failure-hunter em opus, demais analisadores em sonnet (#9003 item 3, #9043 item 4)", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "max");
    assert.match(msg, /pr-review-toolkit:code-reviewer → "opus"/);
    assert.match(msg, /pr-review-toolkit:silent-failure-hunter → "opus"/);
    assert.match(msg, /pr-review-toolkit:pr-test-analyzer → "sonnet"/);
    assert.match(msg, /pr-review-toolkit:comment-analyzer → "sonnet"/);
    assert.match(msg, /pr-review-toolkit:type-design-analyzer → "sonnet"/);
    assert.doesNotMatch(msg, /claude-opus-5-5/);
    for (const m of Object.values(REVIEW_AGENT_MODEL) as string[]) {
      assert.ok(["sonnet", "opus", "haiku", "fable"].includes(m), `modelo ${m} fora do vocabulário do Agent tool`);
    }
  });

  it("effort=max menciona ULTRACODE / maximum effort", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "max");
    assert.doesNotMatch(msg, /\/code-review max --comment/);
    assert.match(msg, /ULTRACODE/);
    assert.match(msg, /MAXIMUM effort/);
  });

  it("nunca sugere cloud ultra, em nenhum effort", () => {
    for (const effort of ["low", "max"]) {
      const msg = buildReviewInstruction("https://github.com/o/r/pull/1", effort);
      assert.match(msg, /Do NOT use cloud `ultra`/);
    }
  });

  // #5304: o desconto do `low` é UM agente em vez do fleet, nunca um relatório
  // mais raso. A frase antiga ("report only a few high-confidence findings",
  // herdada do #3326) é um filtro de severidade que Sonnet 5 / Opus 5 obedecem
  // LITERALMENTE — o agente acha os mesmos bugs e deixa de reportar os que
  // julga abaixo da barra, derrubando o recall MEDIDO. Virou risco real quando
  // o #5251 fez "sem findings de alta confiança" ser a condição de auto-merge
  // e o #4813 (limiar 300 originalmente, 500 desde #5420) fez o `low` pegar
  // todo diff abaixo do limiar. Este teste existe pra frase não voltar por
  // descuido.
  it("effort=low NÃO filtra por severidade nem confiança (#5304)", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.doesNotMatch(msg, /only a few high-confidence findings/);
    assert.doesNotMatch(msg, /report only/i);
    assert.match(msg, /report every finding/i);
    assert.match(msg, /do not filter for importance or confidence/i);
    // o desconto continua existindo — só mudou de eixo
    assert.match(msg, /ONE agent instead of the fleet/i);
  });

  it("todo effort exige tag de confiança e severidade por finding (#5304)", () => {
    for (const effort of ["low", "max"]) {
      const msg = buildReviewInstruction("https://github.com/o/r/pull/1", effort);
      assert.match(msg, /confidence \(alta\/média\/baixa\)/);
      assert.match(msg, /severity \(P0\.\.P3\)/);
      // o ranqueamento é do consumidor (gate do #5251), não do agente
      assert.match(msg, /SEPARATE downstream step/);
    }
  });

  // #3322
  it("warning ausente (default) → nenhuma nota extra no texto", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.doesNotMatch(msg, /\[aviso:/);
  });

  it("warning presente → aparece anexado ao final da instrução", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low", "branch divergente do padrão");
    assert.match(msg, /\[aviso: branch divergente do padrão\]$/);
  });
});

// #6732: a delegação do contínuo roda sem ferramenta Agent (--tools omite
// Agent/Task, #6712) — sem esta cláusula, a sessão tentava cumprir a
// instrução de dispatch mesmo assim, lendo o diff ela própria e postando um
// comentário indistinguível de um review real ("Review automatizado (1
// agente, effort low...", medido nos PRs #6713/#6715). O gate de auto-merge
// do #5251 lia essa string fabricada como se fosse independente.
describe("buildReviewInstruction — instrução de self-review honesto quando Agent tool está ausente (#6732)", () => {
  it("todo effort instrui postar o marcador literal quando o Agent tool não está disponível", () => {
    for (const effort of ["low", "max"]) {
      const msg = buildReviewInstruction("https://github.com/o/r/pull/1", effort);
      assert.match(msg, /Agent tool is NOT available/i);
      assert.ok(
        msg.includes(SELF_REVIEW_MARKER),
        `instrução (effort=${effort}) deveria citar o marcador literal ${SELF_REVIEW_MARKER}`,
      );
    }
  });

  it("proíbe explicitamente rotular self-review como 'Review automatizado'", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.match(msg, /do NOT label your own reading of the diff as an\s+agent review/i);
    assert.match(msg, /Review automatizado/);
  });

  it("referencia o gate de pré-merge que lê o marcador (#6732) e o #5251 como não-satisfeito", () => {
    const msg = buildReviewInstruction("https://github.com/o/r/pull/1", "low");
    assert.match(msg, /check-pr-review-authenticity\.ts/);
    assert.match(msg, /NOT satisfying #5251/i);
  });

  it("SELF_REVIEW_MARKER exportado é o mesmo literal usado na instrução (regressão de drift)", () => {
    assert.equal(SELF_REVIEW_MARKER, "<!-- self-review: true -->");
  });
});

// #4234: o dispatch passou a usar os agentes do plugin pr-review-toolkit
// (opção (b) do plano do #4034, verificada em 260728). O nome é PREFIXADO pelo
// plugin — `code-reviewer` puro, como o plano do #4034 supunha, resolve
// `Agent type not found`. Estes testes travam justamente o que uma regressão
// silenciosa quebraria: o prefixo, o fallback e a distinção low/max.
describe("buildReviewInstruction — agentes do pr-review-toolkit (#4234)", () => {
  const PR = "https://github.com/o/r/pull/1";

  it("nome do agente é prefixado pelo plugin, nunca `code-reviewer` solto", () => {
    assert.equal(REVIEW_AGENT, "pr-review-toolkit:code-reviewer");
    const msg = buildReviewInstruction(PR, "low");
    assert.match(msg, /pr-review-toolkit:code-reviewer/);
    // sem prefixo em nenhum lugar: `(?<!pr-review-toolkit:)code-reviewer`
    assert.doesNotMatch(msg, /(?<!pr-review-toolkit:)code-reviewer/);
  });

  it("effort=low dispatcha UM agente — nenhum membro do fleet max aparece", () => {
    const msg = buildReviewInstruction(PR, "low");
    assert.match(msg, /ONE Agent/);
    for (const agent of REVIEW_FLEET_MAX) {
      assert.ok(!msg.includes(agent), `low não deveria citar ${agent}`);
    }
  });

  // #14931: `high` = code-reviewer + silent-failure-hunter, e nenhum dos
  // outros 3 analisadores (reservados ao `max`).
  it("effort=high dispatcha 2 agentes em paralelo, só code-reviewer + silent-failure-hunter (#14931)", () => {
    assert.deepEqual(REVIEW_FLEET_HIGH, ["pr-review-toolkit:silent-failure-hunter"]);
    const msg = buildReviewInstruction(PR, "high");
    assert.match(msg, /HIGH effort/);
    assert.match(msg, /TWO Agents IN PARALLEL/);
    assert.match(msg, /pr-review-toolkit:code-reviewer → "opus"/);
    assert.match(msg, /pr-review-toolkit:silent-failure-hunter → "opus"/);
    assert.doesNotMatch(msg, /ULTRACODE|MAXIMUM effort/);
    assert.doesNotMatch(msg, /ONE Agent/);
    for (const agent of REVIEW_FLEET_MAX.filter((a: string) => !REVIEW_FLEET_HIGH.includes(a))) {
      // os 3 restantes só aparecem na lista do "Do NOT dispatch", nunca no mapa de modelo
      assert.ok(!msg.includes(`${agent} →`), `high não deveria dispatchar ${agent}`);
    }
    assert.match(msg, /Do NOT dispatch the other fleet analyzers/);
  });

  it("effort=max dispatcha o fleet completo em paralelo", () => {
    const msg = buildReviewInstruction(PR, "max");
    assert.match(msg, /IN PARALLEL/);
    assert.match(msg, /pr-review-toolkit:code-reviewer/);
    for (const agent of REVIEW_FLEET_MAX) {
      assert.ok(msg.includes(agent), `max deveria citar ${agent}`);
    }
  });

  // O plugin vem do marketplace por máquina: sessão cloud / clone fresco não o
  // tem, mesmo com `enabledPlugins` versionado. Sem esta instrução o hook
  // deixaria a PR sem review nenhum, em silêncio — a regressão exata que o
  // #4034 documentou como "degradação de qualidade invisível".
  it("todo effort carrega o fallback pro general-purpose com rubrico inline", () => {
    for (const effort of ["low", "high", "max"]) {
      const msg = buildReviewInstruction(PR, effort);
      assert.match(msg, /Agent type \.\.\. not found/);
      assert.match(msg, /general-purpose/);
      assert.match(msg, /correctness, simplification\/efficiency, test-coverage, security/);
    }
  });

  // Achado do review da própria PR #4238: o fallback precisa preservar a
  // PROFUNDIDADE, não só existir. Sem isso um `max` degradado (plugin ausente —
  // justamente sessão cloud / clone fresco) produzia instrução idêntica à de
  // `low`: review raso sob o effort mais caro, em silêncio.
  it("fallback preserva a profundidade do effort — max carrega instrução extra que low não tem", () => {
    const low = buildReviewInstruction(PR, "low");
    const max = buildReviewInstruction(PR, "max");
    assert.match(max, /Keep MAXIMUM depth in that degraded path too/);
    assert.doesNotMatch(low, /Keep MAXIMUM depth/);
    assert.match(max, /read every changed file, not just the diff hunks/);
    // #14931: o fallback de `high` também guarda profundidade própria.
    const high = buildReviewInstruction(PR, "high");
    assert.match(high, /Keep HIGH depth in that degraded path too/);
    assert.doesNotMatch(high, /Keep MAXIMUM depth/);
  });

  // O agente do plugin tem toolset completo e revisa `git diff` unstaged por
  // default — duas armadilhas: revisar o diff errado, e churnar um checkout
  // compartilhado com o coordenador (incidentes 260703/260708).
  // #17629: a instrução mandava `gh api`, que o guard de review cru bloqueia.
  it("todo effort manda postar pelos comandos que os guards aceitam", () => {
    for (const effort of ["low", "high", "max"]) {
      const msg = buildReviewInstruction("https://github.com/vjpixel/diaria-studio/pull/17", effort);
      assert.ok(
        msg.includes(
          "inline PR comments, one per finding, with `npx tsx scripts/gh-pr-review-api.ts comment --pr 17 --path <file> --line <line> --body-file <file.md>`",
        ),
        msg,
      );
      assert.ok(msg.includes("A general (non-inline) comment goes through `gh pr comment 17 --body-file <file.md>`"), msg);
      assert.ok(msg.includes("never with a raw `gh api` call"), msg);
      assert.ok(msg.includes("post a general comment (`gh pr comment 17 --body-file <file.md>`)"), msg);
      assert.doesNotMatch(msg, /`gh pr comment`\/`gh api`/);
    }
  });

  it("PR de outro repo leva --repo nos dois comandos", () => {
    const msg = buildReviewInstruction("https://github.com/vjpixel/diaria-design/pull/9", "low");
    assert.match(msg, /gh-pr-review-api\.ts comment --pr 9 [^`]*--repo vjpixel\/diaria-design`/);
    assert.match(msg, /gh pr comment 9 --body-file <file\.md> --repo vjpixel\/diaria-design`/);
  });

  it("todo effort exige escopo de diff explícito e agente read-only", () => {
    for (const effort of ["low", "high", "max"]) {
      const msg = buildReviewInstruction(PR, effort);
      assert.match(msg, /UNSTAGED changes, which are not this PR/);
      assert.match(msg, /READ-ONLY/);
      assert.match(msg, /no `git checkout`/);
    }
  });
});

// #3322: isOvernightRoundActive lida com o disco de verdade (via repoRoot/machineTag/now
// injetados), não com o hook em si. O marker é um arquivo dedicado por máquina
// (`data/overnight/.active-session-{tag}.json`) — não `plan.json` — então cada teste só
// precisa escrever esse único arquivo, sem se preocupar com "qual dir é mais recente"
// (a limitação que motivou uma raiz tmpdir isolada por caso na revisão anterior deste
// teste não existe mais aqui, mas mantemos raízes isoladas por clareza/hermeticidade).
describe("isOvernightRoundActive (#3322)", () => {
  const roots = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(tmpdir(), `pr-create-review-hook-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    return root;
  }

  function writeMarker(root: string, tag: string, marker: Record<string, unknown>) {
    const dir = join(root, "data", "overnight");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `.active-session-${tag}.json`), JSON.stringify(marker), "utf8");
  }

  const NOW = Date.parse("2026-07-11T12:00:00.000Z");
  const ONE_HOUR_MS = 60 * 60 * 1000;

  it("sem marker no disco → false", () => {
    assert.equal(isOvernightRoundActive(freshRoot(), "host-a", NOW), false);
  });

  it("marker fresco (started_at recente) → true", () => {
    const root = freshRoot();
    writeMarker(root, "host-a", { started_at: new Date(NOW - ONE_HOUR_MS).toISOString() });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), true);
  });

  it("marker de OUTRA máquina (tag diferente no filename) → false, mesmo fresco", () => {
    const root = freshRoot();
    writeMarker(root, "host-b", { started_at: new Date(NOW - ONE_HOUR_MS).toISOString() });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), false);
  });

  it("marker mais velho que MAX_SESSION_AGE_MS (24h) → false (round abandonado não fica ativo pra sempre)", () => {
    const root = freshRoot();
    writeMarker(root, "host-a", { started_at: new Date(NOW - 25 * ONE_HOUR_MS).toISOString() });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), false);
  });

  // Achado da verificação adversarial pós-redesign: sem o guard `ageMs >= 0`, um
  // started_at no FUTURO (clock skew, marker corrompido/editado à mão) produz idade
  // negativa, que passa trivialmente em `<= MAX_SESSION_AGE_MS` — invertendo a
  // direção de fail-safe (deveria cair em "não confirmado como ativo", não fingir
  // certeza sobre um marker corrompido — #3326: essa direção nunca foi sobre
  // low/max diretamente, é sobre não afirmar "rodada ativa" com dado duvidoso;
  // o efeito em max/low mudou desde #3326, mas essa direção da função não).
  it("marker com started_at no FUTURO → false (clock skew/corrupção não pode virar 'ativo')", () => {
    const root = freshRoot();
    writeMarker(root, "host-a", { started_at: new Date(NOW + 10 * ONE_HOUR_MS).toISOString() });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), false);

    const rootFarFuture = freshRoot();
    writeMarker(rootFarFuture, "host-a", { started_at: new Date(NOW + 1000 * 24 * ONE_HOUR_MS).toISOString() }); // ~1000 dias no futuro
    assert.equal(isOvernightRoundActive(rootFarFuture, "host-a", NOW), false);
  });

  it("marker no limite (23h59) ainda conta como fresco; 24h01 já não conta", () => {
    const root = freshRoot();
    writeMarker(root, "host-a", { started_at: new Date(NOW - (24 * ONE_HOUR_MS - 60_000)).toISOString() });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), true);

    const root2 = freshRoot();
    writeMarker(root2, "host-a", { started_at: new Date(NOW - (24 * ONE_HOUR_MS + 60_000)).toISOString() });
    assert.equal(isOvernightRoundActive(root2, "host-a", NOW), false);
  });

  it("started_at ausente/malformado → false (nunca finge que está ativo por dado corrompido)", () => {
    const root = freshRoot();
    writeMarker(root, "host-a", { started_at: "not-a-real-date" });
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), false);

    const root2 = freshRoot();
    writeMarker(root2, "host-a", {});
    assert.equal(isOvernightRoundActive(root2, "host-a", NOW), false);
  });

  it("JSON malformado no marker → fail-safe false", () => {
    const root = freshRoot();
    const dir = join(root, "data", "overnight");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".active-session-host-a.json"), "{not valid json", "utf8");
    assert.equal(isOvernightRoundActive(root, "host-a", NOW), false);
  });

  // Regressão direta do bug encontrado na revisão do PR: a versão anterior desta função
  // resolvia a raiz do repo a partir de `import.meta.url` (localização do PRÓPRIO arquivo
  // do hook), que aponta pro WORKTREE quando o hook roda de dentro de um worktree
  // linkado (exatamente o contexto de todo subagente implementador do overnight,
  // `isolation: "worktree"`) — e o worktree não tem a junction `data/`. A cobertura
  // dessa regressão específica (via `git rev-parse --git-common-dir` real, dentro de um
  // worktree real) está fora do escopo de um teste unitário puro (exige um worktree git
  // de verdade) — foi verificada manualmente durante a revisão deste PR. Este teste cobre
  // só a metade testável em unidade: `repoRoot` é sempre um parâmetro explícito, nunca
  // hardcoded, então o caller (produção: `resolveMainRepoRoot()`) é livre de resolver
  // corretamente sem exigir mudança nesta função.
  it("repoRoot é sempre parâmetro explícito — não há caminho hardcoded pro checkout principal", () => {
    const root = freshRoot();
    writeMarker(root, "any-tag", { started_at: new Date(NOW).toISOString() });
    assert.equal(isOvernightRoundActive(root, "any-tag", NOW), true);
    assert.equal(isOvernightRoundActive(freshRoot(), "any-tag", NOW), false);
  });

  // #5156: marker session-aware — mesma garantia de retrocompat e o caso
  // explícito pedido pela issue ("overnight autônomo ativo + PR de OUTRA
  // sessão → não deve resolver o desconto low").
  describe("session-aware (#5156)", () => {
    it("marker SEM session_id (formato antigo) → true independente de callerSessionId (retrocompat)", () => {
      const root = freshRoot();
      writeMarker(root, "host-a", { started_at: new Date(NOW - ONE_HOUR_MS).toISOString() });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sessao-develop-xyz"), true);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, undefined), true);
    });

    it("marker COM session_id + callerSessionId da MESMA sessão → true", () => {
      const root = freshRoot();
      writeMarker(root, "host-a", {
        started_at: new Date(NOW - ONE_HOUR_MS).toISOString(),
        session_id: "sessao-overnight-abc",
      });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sessao-overnight-abc"), true);
    });

    it("marker COM session_id + callerSessionId de OUTRA sessão (develop em paralelo) → false", () => {
      const root = freshRoot();
      writeMarker(root, "host-a", {
        started_at: new Date(NOW - ONE_HOUR_MS).toISOString(),
        session_id: "sessao-overnight-abc",
      });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sessao-develop-xyz"), false);
    });

    it("marker COM session_id + callerSessionId ausente → false, nunca finge identidade", () => {
      const root = freshRoot();
      writeMarker(root, "host-a", {
        started_at: new Date(NOW - ONE_HOUR_MS).toISOString(),
        session_id: "sessao-overnight-abc",
      });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, undefined), false);
    });
  });

  // #9347: marker POR SESSÃO — `.active-session-{tag}.{sessionId}.json`. Com 2
  // rodadas vivas na mesma máquina, cada PR tem que achar o marker da PRÓPRIA
  // rodada (antes, a 2ª sobrescrevia o marker único e o desconto da 1ª sumia).
  describe("marker por sessão (#9347)", () => {
    function writeNamed(root: string, name: string, marker: Record<string, unknown>) {
      const dir = join(root, "data", "overnight");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), JSON.stringify(marker), "utf8");
    }
    const fresh = new Date(NOW - ONE_HOUR_MS).toISOString();

    it("2 rodadas vivas na mesma máquina → PR de cada uma reconhece a própria; sessão alheia não", () => {
      const root = freshRoot();
      writeNamed(root, ".active-session-host-a.sess-A.json", { started_at: fresh, session_id: "sess-A" });
      writeNamed(root, ".active-session-host-a.sess-B.json", { started_at: fresh, session_id: "sess-B" });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-A"), true);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-B"), true);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-develop"), false);
    });

    it("legado (rodada pré-#9347) + por-sessão coexistem — ambos lidos", () => {
      const root = freshRoot();
      writeMarker(root, "host-a", { started_at: fresh, session_id: "sess-legado" });
      writeNamed(root, ".active-session-host-a.sess-B.json", { started_at: fresh, session_id: "sess-B" });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-legado"), true);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-B"), true);
    });

    it("marker por-sessão de OUTRA máquina com prefixo parecido (host-a-b) não conta pra host-a", () => {
      const root = freshRoot();
      writeNamed(root, ".active-session-host-a-b.sess-A.json", { started_at: fresh, session_id: "sess-A" });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-A"), false);
    });

    it("marker da própria sessão com 27h segue ativo (#16639)", () => {
      const root = freshRoot();
      writeNamed(root, ".active-session-host-a.sess-A.json", {
        started_at: new Date(NOW - 27 * ONE_HOUR_MS).toISOString(),
        session_id: "sess-A",
      });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-A"), true);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-develop"), false);
    });

    it("marker por-sessão stale não conta; um corrompido não derruba os demais", () => {
      const root = freshRoot();
      writeNamed(root, ".active-session-host-a.sess-A.json", {
        started_at: new Date(NOW - 8 * 24 * ONE_HOUR_MS).toISOString(),
        session_id: "sess-A",
      });
      const dir = join(root, "data", "overnight");
      writeFileSync(join(dir, ".active-session-host-a.sess-C.json"), "{nope", "utf8");
      writeNamed(root, ".active-session-host-a.sess-B.json", { started_at: fresh, session_id: "sess-B" });
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-A"), false);
      assert.equal(isOvernightRoundActive(root, "host-a", NOW, "sess-B"), true);
    });
  });
});

// #4252: a issue pede um dado de custo de 1-2 rodadas completas com
// DEFAULT_EFFORT=max antes de decidir se reverte pra `low` — mas descobriu, ao
// ser escrita, que nada hoje registra qual effort foi resolvido por PR nem
// quantos agentes rodaram (`resolveEffort` decide, o hook emite a instrução,
// nenhum dos dois loga). Este bloco cobre a instrumentação (opção 2 da issue):
// `reason` em `resolveEffort` identifica QUAL ramo decidiu, e `logEffortDecision`
// grava isso em `data/run-log.jsonl` no mesmo formato de `scripts/log-event.ts`.
// Não decide o valor de DEFAULT_EFFORT nem fecha a #4252 — só fecha a lacuna de
// instrumentação que ela descreve.
describe("resolveEffort — campo `reason` (#4252)", () => {
  it("branch overnight/* → low, reason branch_overnight", () => {
    const execFn = () => "overnight/fix-1234\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "branch_overnight");
  });

  it("sessão overnight ativa (sem prefixo na branch) → low, reason sessao_overnight_ativa", () => {
    const execFn = () => "fix-3321-branch-naming\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, activeRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "sessao_overnight_ativa");
  });

  it("diff pequeno (< limiar) → low, reason diff_pequeno", () => {
    const execFn = (_cmd: string, args: string[]) =>
      args.includes("additions,deletions,files")
        ? JSON.stringify({ additions: 1, deletions: 0 })
        : "develop/fix-4813\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "low");
    assert.equal(result.reason, "diff_pequeno");
  });

  it("branch normal, sem rodada ativa, diff grande CONHECIDO (> 1500, #14931) → max, reason diff_grande", () => {
    const execFn = (_cmd: string, args: string[]) =>
      args.includes("additions,deletions,files")
        ? JSON.stringify({ additions: 1400, deletions: 600 })
        : "develop/fix-4813\n";
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, DEFAULT_EFFORT);
    assert.equal(result.effort, "max");
    assert.equal(result.reason, "diff_grande");
  });

  it("URL sem número de PR → max, reason pr_sem_numero", () => {
    const execFn = () => "overnight/fix-1\n";
    const result = resolveEffort("https://github.com/o/r/not-a-pr-url", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.reason, "pr_sem_numero");
  });

  it("estado indeterminado (gh lança erro) → max, reason estado_indeterminado", () => {
    const execFn = () => {
      throw new Error("gh: command not found");
    };
    const result = resolveEffort("https://github.com/o/r/pull/1", execFn, noActiveRound);
    assert.equal(result.effort, "max");
    assert.equal(result.reason, "estado_indeterminado");
  });
});

describe("logEffortDecision (#4252)", () => {
  const roots = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(
      tmpdir(),
      `pr-create-review-hook-effort-log-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    return root;
  }

  function readLoggedEvents(root: string) {
    const logPath = join(root, "data", "run-log.jsonl");
    return readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it("grava um evento no formato de scripts/log-event.ts (timestamp, edition, stage, agent, level, message, details)", () => {
    const root = freshRoot();
    logEffortDecision(
      { prUrl: "https://github.com/o/r/pull/42", effort: "low", reason: "branch_overnight" },
      { repoRoot: root },
    );
    const [event] = readLoggedEvents(root);
    assert.equal(typeof event.timestamp, "string");
    assert.ok(!Number.isNaN(Date.parse(event.timestamp)));
    assert.equal(event.edition, null);
    assert.equal(event.stage, null);
    assert.equal(event.agent, "code-review");
    assert.equal(event.level, "info");
    assert.equal(event.message, "effort_resolved");
    assert.deepEqual(event.details, { pr: "42", effort: "low", motivo: "branch_overnight", agentes: 1 });
  });

  it("effort=max conta 5 agentes (REVIEW_AGENT + REVIEW_FLEET_MAX)", () => {
    const root = freshRoot();
    logEffortDecision(
      { prUrl: "https://github.com/o/r/pull/7", effort: "max", reason: "default" },
      { repoRoot: root },
    );
    const [event] = readLoggedEvents(root);
    assert.equal(event.details.agentes, REVIEW_FLEET_MAX.length + 1);
    assert.equal(event.details.agentes, 5);
  });

  it("URL sem número de PR reconhecível → details.pr é null, não lança", () => {
    const root = freshRoot();
    assert.doesNotThrow(() =>
      logEffortDecision(
        { prUrl: "https://github.com/o/r/not-a-pr-url", effort: "max", reason: "pr_sem_numero" },
        { repoRoot: root },
      ),
    );
    const [event] = readLoggedEvents(root);
    assert.equal(event.details.pr, null);
  });

  it("é append-only — duas chamadas escrevem duas linhas, sem sobrescrever a anterior", () => {
    const root = freshRoot();
    logEffortDecision({ prUrl: "https://github.com/o/r/pull/1", effort: "low", reason: "diff_pequeno" }, { repoRoot: root });
    logEffortDecision({ prUrl: "https://github.com/o/r/pull/2", effort: "max", reason: "default" }, { repoRoot: root });
    const events = readLoggedEvents(root);
    assert.equal(events.length, 2);
    assert.equal(events[0].details.pr, "1");
    assert.equal(events[1].details.pr, "2");
  });

  it("cria data/ se ainda não existir (worktree/tmpdir sem a pasta)", () => {
    const root = freshRoot(); // freshRoot() nunca cria o diretório — só reserva o path
    assert.doesNotThrow(() =>
      logEffortDecision({ prUrl: "https://github.com/o/r/pull/1", effort: "low", reason: "branch_overnight" }, { repoRoot: root }),
    );
    assert.equal(readLoggedEvents(root).length, 1);
  });

  // Fail-soft (mesmo contrato do resto do hook): uma falha ao logar (ex: disco
  // cheio, permissão negada) nunca pode lançar nem bloquear a criação da PR ou
  // a instrução de review — só o logging é perdido.
  it("appendFn lançando erro é engolido — nunca propaga", () => {
    const throwingAppend = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    assert.doesNotThrow(() =>
      logEffortDecision(
        { prUrl: "https://github.com/o/r/pull/1", effort: "low", reason: "branch_overnight" },
        { repoRoot: freshRoot(), appendFn: throwingAppend },
      ),
    );
  });

  it("mkdirFn lançando erro é engolido — nunca propaga", () => {
    const throwingMkdir = () => {
      throw new Error("EACCES: permission denied");
    };
    assert.doesNotThrow(() =>
      logEffortDecision(
        { prUrl: "https://github.com/o/r/pull/1", effort: "low", reason: "branch_overnight" },
        { repoRoot: freshRoot(), mkdirFn: throwingMkdir },
      ),
    );
  });
});

// Cenários fim-a-fim pedidos pela unidade #4252: resolveEffort → logEffortDecision,
// para os 4 casos citados no dispatch (branch overnight/* → low; diff trivial → low;
// branch normal com diff grande → max; estado indeterminado → max). Simula o que o
// entrypoint CLI do hook faz na prática (ver o handler `process.stdin.on("end", ...)`
// no final de pr-create-review.mjs), sem tocar disco real fora do tmpdir injetado.
describe("resolveEffort + logEffortDecision — cenários fim-a-fim (#4252)", () => {
  const roots = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(
      tmpdir(),
      `pr-create-review-hook-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    return root;
  }

  function readLoggedEvent(root: string) {
    const logPath = join(root, "data", "run-log.jsonl");
    return JSON.parse(readFileSync(logPath, "utf8").trim().split("\n")[0]);
  }

  function runAndLog(
    prUrl: string,
    execFn: (cmd: string, args: string[]) => string,
    checkRoundActive: () => boolean,
    root: string,
  ) {
    const { effort, reason } = resolveEffort(prUrl, execFn, checkRoundActive);
    logEffortDecision({ prUrl, effort, reason }, { repoRoot: root });
    return effort;
  }

  it("branch overnight/* → low, evento loga effort=low motivo=branch_overnight agentes=1", () => {
    const root = freshRoot();
    const execFn = () => "overnight/fix-4252\n";
    const effort = runAndLog("https://github.com/o/r/pull/100", execFn, noActiveRound, root);
    assert.equal(effort, "low");
    const event = readLoggedEvent(root);
    assert.deepEqual(event.details, { pr: "100", effort: "low", motivo: "branch_overnight", agentes: 1 });
  });

  it("diff pequeno (< limiar, #4813/#5420) → low, evento loga motivo=diff_pequeno agentes=1", () => {
    const root = freshRoot();
    const execFn = (_cmd: string, args: string[]) =>
      args.includes("additions,deletions,files")
        ? JSON.stringify({ additions: 10, deletions: 5 })
        : "develop/fix-4252\n";
    const effort = runAndLog("https://github.com/o/r/pull/101", execFn, noActiveRound, root);
    assert.equal(effort, "low");
    const event = readLoggedEvent(root);
    assert.deepEqual(event.details, { pr: "101", effort: "low", motivo: "diff_pequeno", agentes: 1 });
  });

  it("branch normal com diff grande CONHECIDO (> 1500, #14931), sem rodada ativa → max, evento loga motivo=diff_grande agentes=5", () => {
    const root = freshRoot();
    const execFn = (_cmd: string, args: string[]) =>
      args.includes("additions,deletions,files")
        ? JSON.stringify({ additions: 1400, deletions: 600 })
        : "fix-something-manual\n";
    const effort = runAndLog("https://github.com/o/r/pull/102", execFn, noActiveRound, root);
    assert.equal(effort, "max");
    const event = readLoggedEvent(root);
    assert.deepEqual(event.details, { pr: "102", effort: "max", motivo: "diff_grande", agentes: 5 });
  });

  it("branch normal com diff médio (500 a 1500, #14931) → high, evento loga motivo=diff_medio agentes=2", () => {
    const root = freshRoot();
    const execFn = (_cmd: string, args: string[]) =>
      args.includes("additions,deletions,files")
        ? JSON.stringify({ additions: 700, deletions: 300 })
        : "develop/fix-14931\n";
    const effort = runAndLog("https://github.com/o/r/pull/104", execFn, noActiveRound, root);
    assert.equal(effort, "high");
    const event = readLoggedEvent(root);
    assert.deepEqual(event.details, { pr: "104", effort: "high", motivo: "diff_medio", agentes: 2 });
  });

  it("estado indeterminado (gh indisponível) → max, evento loga motivo=estado_indeterminado agentes=5", () => {
    const root = freshRoot();
    const execFn = () => {
      throw new Error("gh: command not found");
    };
    const effort = runAndLog("https://github.com/o/r/pull/103", execFn, noActiveRound, root);
    assert.equal(effort, "max");
    const event = readLoggedEvent(root);
    assert.deepEqual(event.details, { pr: "103", effort: "max", motivo: "estado_indeterminado", agentes: 5 });
  });
});

// #5161 fleet review item 11 (pr-test-analyzer, opcional/P2): o wrapper
// DEFAULT de `checkRoundActive` (`(sid) => isOvernightRoundActive(undefined,
// undefined, undefined, sid)`) nunca é exercitado de ponta a ponta em nenhum
// teste existente — todos os ~20 call sites acima injetam um mock explícito
// (`noActiveRound`/`activeRound`/similar). O default real resolve
// `repoRoot`/`machineTag`/`now` via `resolveMainRepoRoot()` (git real),
// `localMachineTag()` (hostname real) e `Date.now()` — sem cobertura, um bug
// na FIAÇÃO desses 3 defaults (não na lógica pura de `isOvernightRoundActive`,
// já coberta acima) passaria despercebido.
//
// Escrever o marker no PATH REAL do repo principal (`data/overnight/`) seria
// perigoso aqui: esta é uma junction OneDrive compartilhada entre TODOS os
// worktrees e sessões desta máquina — sujar `.active-session-{hostname real}.json`
// contaminaria coordenação de produção de uma rodada overnight/develop
// genuinamente em andamento. Em vez disso, isolamos via `process.chdir()`
// pra dentro de um repo git TEMPORÁRIO — `resolveMainRepoRoot()` (chamada sem
// argumentos pelo default de `isOvernightRoundActive`) resolve `git
// rev-parse --git-common-dir` relativo a `process.cwd()`, então isto redireciona
// a resolução inteira pro tmpdir isolado, sem tocar nada real. `hostname()`
// sozinho já é o mesmo valor real que `localMachineTag()` usaria — só
// replicamos a sanitização (idêntica, função tão pequena que os hooks
// self-contained já a duplicam entre si por design, ver docblocks deles).
describe("resolveEffort — checkRoundActive DEFAULT real, fim-a-fim (#5161 item 11)", () => {
  function sanitizedHostname() {
    try {
      return (hostname() || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
    } catch {
      return "unknown";
    }
  }

  function withIsolatedGitCwd(run: (tmpRoot: string) => void) {
    const tmpRoot = mkdtempSync(join(tmpdir(), "pr-create-review-default-checkround-"));
    const originalCwd = process.cwd();
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: tmpRoot, timeout: 10_000 });
      process.chdir(tmpRoot);
      return run(tmpRoot);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  it("marker fresco (formato antigo, sem session_id) escrito em disco real → resolveEffort(prUrl, execFn) SÓ com 2 args reflete o marker (low)", () => {
    withIsolatedGitCwd((tmpRoot) => {
      const tag = sanitizedHostname();
      const markerDir = join(tmpRoot, "data", "overnight");
      mkdirSync(markerDir, { recursive: true });
      writeFileSync(
        join(markerDir, `.active-session-${tag}.json`),
        JSON.stringify({ started_at: new Date().toISOString() }),
        "utf8",
      );

      const execFn = (_cmd: string, args: string[]) => {
        if (args[0] === "pr" && args[1] === "view" && args.includes("headRefName")) return "fix-manual\n";
        throw new Error(`execFn inesperado neste teste: ${args.join(" ")}`);
      };

      // Só 2 args — exercita o default de checkRoundActive de verdade, não um mock.
      const result = resolveEffort("https://github.com/o/r/pull/999", execFn);
      assert.equal(result.effort, "low");
      assert.equal(result.reason, "sessao_overnight_ativa");
    });
  });

  it("nenhum marker em disco → resolveEffort(prUrl, execFn) SÓ com 2 args não confunde 'ausente' com 'ativo'", () => {
    withIsolatedGitCwd(() => {
      const execFn = (_cmd: string, args: string[]) => {
        if (args[0] === "pr" && args[1] === "view" && args.includes("headRefName")) return "fix-manual\n";
        if (args[0] === "pr" && args[1] === "view" && args.includes("additions,deletions,files")) {
          return JSON.stringify({ additions: 1400, deletions: 600 }); // diff grande (> 1500), evita diff_pequeno/diff_medio
        }
        throw new Error(`execFn inesperado neste teste: ${args.join(" ")}`);
      };
      const result = resolveEffort("https://github.com/o/r/pull/998", execFn);
      assert.equal(result.effort, "max");
      assert.equal(result.reason, "diff_grande");
    });
  });
});

// #6298: o hook disparou o fleet completo de review para um `gh pr comment`
// isolado — a saída dele (`.../pull/6282#issuecomment-5427611867`) casava o
// regex antigo, que só olhava até o número da PR e ignorava o fragmento
// depois. Estes testes travam os dois fixes: (1) `extractCreatedPrUrl`
// rejeita URL de comentário/review pelo sufixo de fragmento; (2)
// `isGhPrCreateCommand` reconfere que o comando é de fato `gh pr create`,
// espelhando `isGhPrMergeCommand` do hook irmão `block-gh-pr-merge-subagent.mjs`.
describe("extractCreatedPrUrl (#6298 fix 1)", () => {
  it("URL limpa de PR recém-criada → extrai normalmente", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    assert.equal(extractCreatedPrUrl(resp), "https://github.com/vjpixel/diaria-studio/pull/6282");
  });

  it("URL de gh pr comment (#issuecomment-N) → null, nunca extrai (regressão direta do #6298)", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#issuecomment-5427611867";
    assert.equal(extractCreatedPrUrl(resp), null);
  });

  it("URL de comentário inline de review (#discussion_r<id>) → null", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#discussion_r1234567890";
    assert.equal(extractCreatedPrUrl(resp), null);
  });

  it("URL de review (#pullrequestreview-<id>) → null", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#pullrequestreview-9876543210";
    assert.equal(extractCreatedPrUrl(resp), null);
  });

  it("não produz match truncado (ex: .../pull/628) quando o número completo tem sufixo de comentário", () => {
    const resp = "criei em https://github.com/o/r/pull/6282#issuecomment-1 — revisar depois";
    assert.equal(extractCreatedPrUrl(resp), null);
  });

  it("tool_response não-string (objeto serializado) → null sem lançar", () => {
    assert.equal(extractCreatedPrUrl(undefined), null);
    assert.equal(extractCreatedPrUrl(null), null);
  });

  it("saída sem nenhuma URL de PR (ex: --help) → null", () => {
    assert.equal(extractCreatedPrUrl("Usage: gh pr create [flags]"), null);
  });
});

describe("isGhPrCreateCommand (#6298 fix 2; contrato de 3 estados desde o fleet review pós-#6298, finding #1)", () => {
  it('comando standalone gh pr create → "create"', () => {
    assert.equal(isGhPrCreateCommand("gh pr create --title x --body y"), "create");
  });

  it('gh pr create depois de separador (&&) → "create"', () => {
    assert.equal(isGhPrCreateCommand("git push && gh pr create --title x"), "create");
  });

  it('gh pr comment → "not-create" (o comando real do incidente #6298)', () => {
    assert.equal(isGhPrCreateCommand("gh pr comment 6282 --body-file /tmp/body.md"), "not-create");
  });

  it('gh pr create citado dentro de --body de OUTRO comando → "not-create"', () => {
    const cmd = `gh pr comment 6282 --body "rode gh pr create depois disso"`;
    assert.equal(isGhPrCreateCommand(cmd), "not-create");
  });

  it('gh pr create citado dentro de --body com newline LITERAL dentro das aspas → "not-create" (#5805-style)', () => {
    // Mesmo caso que a docstring de isGhPrMergeCommand descreve: um --body com
    // newline literal DENTRO das aspas duplas — stripQuotedSpans varre char a
    // char (não linha a linha), então o span aberto pelo `"` só fecha no `"`
    // seguinte, mesmo atravessando quebras de linha.
    const cmd = 'gh pr comment 6282 --body "medi X e Y\ngh pr create nao deveria disparar aqui\nfim"';
    assert.equal(isGhPrCreateCommand(cmd), "not-create");
  });

  // Finding #1 do fleet review pós-#6298 (confiança alta, P2): antes desta
  // mudança, `command` ausente resolvia o MESMO `false` que um comando
  // reconhecido como NÃO sendo `gh pr create` — colapsando "sei que não é"
  // com "não sei". Este teste é a regressão direta: os dois casos agora
  // resolvem estados DIFERENTES, e nenhum dos dois é o boolean antigo.
  it('command não-string → "unknown", distinto de "not-create" (finding #1: ausência ≠ negação)', () => {
    assert.equal(isGhPrCreateCommand(undefined), "unknown");
    assert.equal(isGhPrCreateCommand(null), "unknown");
    assert.notEqual(isGhPrCreateCommand(undefined), isGhPrCreateCommand("gh pr comment 1"));
  });
});

describe("shouldEmitReviewInstruction (#6298 — combina os dois fixes)", () => {
  it("(a) URL de comentário → null, nenhuma instrução, mesmo com comando ausente", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#issuecomment-5427611867";
    assert.equal(shouldEmitReviewInstruction(resp, undefined), null);
  });

  it("(b) URL de PR limpa + comando gh pr create → instrução emitida (URL retornada) como hoje", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    const prUrl = shouldEmitReviewInstruction(resp, "gh pr create --title x --body y");
    assert.equal(prUrl, "https://github.com/vjpixel/diaria-studio/pull/6282");
  });

  it("(c) gh pr create citado dentro de --body de outro comando → não dispara, mesmo com URL de PR limpa no tool_response", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    const cmd = `gh pr comment 6282 --body "gh pr create nao deveria disparar aqui"`;
    assert.equal(shouldEmitReviewInstruction(resp, cmd), null);
  });

  it("(d) payload sem command (undefined) → dispara (fail-safe permissivo, decide só pela URL)", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    assert.equal(shouldEmitReviewInstruction(resp, undefined), "https://github.com/vjpixel/diaria-studio/pull/6282");
  });

  it("comando real gh pr comment (payload verdadeiro do incidente #6298) → null mesmo se a URL não tivesse fragmento", () => {
    // Defesa em profundidade: mesmo que fix 1 falhasse (URL sem fragmento por
    // algum motivo), fix 2 sozinho já barra pelo comando.
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    assert.equal(shouldEmitReviewInstruction(resp, "gh pr comment 6282 --body-file /tmp/body.md"), null);
  });
});

// Finding #2 do fleet review pós-#6298 (confiança alta, P2): resolveEmitDecision
// expõe o motivo que shouldEmitReviewInstruction escondia atrás de um `null`
// só — os 3 motivos indistinguíveis (nenhuma URL, URL de comentário/review,
// comando não é gh pr create) agora resolvem `reason` diferentes.
describe("resolveEmitDecision (#6298 finding #2 — motivo de supressão observável)", () => {
  it('nenhuma URL de PR na saída → { prUrl: null, reason: "no_pr_url" }', () => {
    const result = resolveEmitDecision("Usage: gh pr create [flags]", undefined);
    assert.deepEqual(result, { prUrl: null, reason: "no_pr_url" });
  });

  it('URL de comentário (#issuecomment-N) → { prUrl: null, reason: "comment_or_review_url" }', () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#issuecomment-5427611867";
    const result = resolveEmitDecision(resp, undefined);
    assert.deepEqual(result, { prUrl: null, reason: "comment_or_review_url" });
  });

  it('URL de review (#pullrequestreview-N) → reason "comment_or_review_url"', () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282#pullrequestreview-9876543210";
    const result = resolveEmitDecision(resp, undefined);
    assert.equal(result.reason, "comment_or_review_url");
  });

  it('URL limpa + comando NÃO é gh pr create → { prUrl: null, reason: "not_gh_pr_create" }', () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    const result = resolveEmitDecision(resp, "gh pr comment 6282 --body-file /tmp/body.md");
    assert.deepEqual(result, { prUrl: null, reason: "not_gh_pr_create" });
  });

  it('URL limpa + comando gh pr create → { prUrl, reason: "ok" }', () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    const result = resolveEmitDecision(resp, "gh pr create --title x --body y");
    assert.deepEqual(result, { prUrl: "https://github.com/vjpixel/diaria-studio/pull/6282", reason: "ok" });
  });

  it('URL limpa + comando ausente (unknown) → { prUrl, reason: "ok" } (permissivo, nunca not_gh_pr_create)', () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    const result = resolveEmitDecision(resp, undefined);
    assert.deepEqual(result, { prUrl: "https://github.com/vjpixel/diaria-studio/pull/6282", reason: "ok" });
  });

  it("shouldEmitReviewInstruction continua um wrapper fino — mesma URL/null que resolveEmitDecision().prUrl", () => {
    const resp = "https://github.com/vjpixel/diaria-studio/pull/6282\n";
    assert.equal(
      shouldEmitReviewInstruction(resp, "gh pr create --title x"),
      resolveEmitDecision(resp, "gh pr create --title x").prUrl,
    );
    assert.equal(
      shouldEmitReviewInstruction("no url here", undefined),
      resolveEmitDecision("no url here", undefined).prUrl,
    );
  });
});

describe("logSuppressedReviewInstruction (#6298 finding #2)", () => {
  const roots: string[] = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(
      tmpdir(),
      `pr-create-review-hook-suppressed-log-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    return root;
  }

  function readLoggedEvents(root: string) {
    const logPath = join(root, "data", "run-log.jsonl");
    return readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it("grava reason + comando truncado no formato de scripts/log-event.ts", () => {
    const root = freshRoot();
    logSuppressedReviewInstruction(
      { reason: "not_gh_pr_create", command: "gh pr comment 1 --body x" },
      { repoRoot: root },
    );
    const [event] = readLoggedEvents(root);
    assert.equal(event.agent, "code-review");
    assert.equal(event.level, "info");
    assert.equal(event.message, "review_instruction_suppressed");
    assert.deepEqual(event.details, { reason: "not_gh_pr_create", command: "gh pr comment 1 --body x" });
  });

  it("command ausente → details.command é null, não lança", () => {
    const root = freshRoot();
    assert.doesNotThrow(() =>
      logSuppressedReviewInstruction({ reason: "no_pr_url", command: undefined }, { repoRoot: root }),
    );
    const [event] = readLoggedEvents(root);
    assert.equal(event.details.command, null);
  });

  it("command gigante é truncado em 500 chars", () => {
    const root = freshRoot();
    const hugeCommand = "gh pr comment 1 --body " + "x".repeat(1000);
    logSuppressedReviewInstruction({ reason: "not_gh_pr_create", command: hugeCommand }, { repoRoot: root });
    const [event] = readLoggedEvents(root);
    assert.equal(event.details.command.length, 500);
  });

  it("é fail-soft: appendFn lançando erro nunca propaga", () => {
    assert.doesNotThrow(() =>
      logSuppressedReviewInstruction(
        { reason: "no_pr_url", command: undefined },
        {
          repoRoot: freshRoot(),
          appendFn: () => {
            throw new Error("ENOSPC: no space left on device");
          },
        },
      ),
    );
  });

  it("é fail-soft: mkdirFn lançando erro nunca propaga", () => {
    assert.doesNotThrow(() =>
      logSuppressedReviewInstruction(
        { reason: "no_pr_url", command: undefined },
        {
          repoRoot: freshRoot(),
          mkdirFn: () => {
            throw new Error("EACCES: permission denied");
          },
        },
      ),
    );
  });

  it("cria data/ se ainda não existir (worktree/tmpdir sem a pasta)", () => {
    const root = freshRoot();
    logSuppressedReviewInstruction({ reason: "no_pr_url", command: undefined }, { repoRoot: root });
    assert.equal(readLoggedEvents(root).length, 1);
  });
});

// #14046: no_pr_url é o desfecho de quase todo Bash; só loga quando o comando
// é (ou pode ser) um gh pr create. Os outros dois motivos seguem sempre logados.
describe("shouldLogSuppressedReviewInstruction (#14046)", () => {
  it("no_pr_url de um Bash comum não loga", () => {
    assert.equal(shouldLogSuppressedReviewInstruction("no_pr_url", "git status"), false);
    assert.equal(shouldLogSuppressedReviewInstruction("no_pr_url", "npx tsx --test test/x.test.ts"), false);
  });

  it("no_pr_url de um gh pr create (inclusive com prefixo de env) loga", () => {
    assert.equal(shouldLogSuppressedReviewInstruction("no_pr_url", "gh pr create --title x --body y"), true);
    assert.equal(shouldLogSuppressedReviewInstruction("no_pr_url", "GH_TOKEN=x gh pr create --fill"), true);
  });

  it("no_pr_url com command ausente do payload loga (lacuna do #6298)", () => {
    assert.equal(shouldLogSuppressedReviewInstruction("no_pr_url", undefined), true);
  });

  it("citação de gh pr create dentro de --body de outro comando não loga", () => {
    assert.equal(
      shouldLogSuppressedReviewInstruction("no_pr_url", 'gh issue comment 1 --body "rode gh pr create depois"'),
      false,
    );
  });

  it("not_gh_pr_create e comment_or_review_url seguem sempre logados", () => {
    assert.equal(shouldLogSuppressedReviewInstruction("not_gh_pr_create", "gh pr view 1"), true);
    assert.equal(shouldLogSuppressedReviewInstruction("comment_or_review_url", "gh pr comment 1 --body x"), true);
  });

  it("ok nunca loga supressão", () => {
    assert.equal(shouldLogSuppressedReviewInstruction("ok", "gh pr create"), false);
  });
});

// Finding #3 do fleet review pós-#6298 (confiança média, P2): a fiação
// `payload.tool_input?.command` no entrypoint CLI é referência NOVA nesta PR
// e nunca era exercitada fim-a-fim — toda a suíte acima chama as funções
// exportadas diretamente, nunca o hook como PROCESSO real lendo JSON do
// stdin. Se o nome/caminho do campo estivesse errado no payload real emitido
// pelo harness, o hook degradaria pro caminho permissivo e o #6298
// reapareceria em produção com a suíte inteira verde. Spawna o hook via
// `node` de verdade, alimentando o payload pelo stdin, e confere o stdout.
//
// Isolamento: `resolveMainRepoRoot()`/`resolveEffort` chamam `git` sem `cwd`
// explícito, herdando o cwd do processo — sem isolar, o subprocesso real
// escreveria em `data/run-log.jsonl` da junction OneDrive COMPARTILHADA
// (mesmo risco documentado no describe "checkRoundActive DEFAULT real"
// acima). Por isso cada teste roda com `cwd` apontando pra um repo git
// TEMPORÁRIO — `resolveMainRepoRoot()` resolve `git rev-parse
// --git-common-dir` relativo a esse cwd, redirecionando toda escrita de log
// pro tmpdir isolado.
describe("hook como processo real, fim-a-fim (#6298 fleet review, finding #3)", () => {
  const HOOK_PATH = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    ".claude",
    "hooks",
    "pr-create-review.mjs",
  );
  const roots: string[] = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function isolatedGitRoot() {
    const root = mkdtempSync(join(tmpdir(), "pr-create-review-e2e-"));
    roots.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root, timeout: 10_000 });
    return root;
  }

  function runHook(payload: unknown, cwd: string) {
    return spawnSync(process.execPath, [HOOK_PATH], {
      cwd,
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it("(a) payload de gh pr comment com URL de #issuecomment- → stdout vazio, sem additionalContext", () => {
    const root = isolatedGitRoot();
    const payload = {
      session_id: "sessao-teste-e2e",
      tool_input: { command: "gh pr comment 6282 --body-file /tmp/body.md" },
      tool_response: "https://github.com/vjpixel/diaria-studio/pull/6282#issuecomment-5427611867\n",
    };
    const result = runHook(payload, root);
    assert.equal(result.status, 0);
    assert.equal((result.stdout ?? "").trim(), "");
  });

  function suppressedEvents(root: string) {
    let text = "";
    try {
      text = readFileSync(join(root, "data", "run-log.jsonl"), "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.message === "review_instruction_suppressed");
  }

  it("(#14046) Bash comum sem URL de PR → nenhuma linha review_instruction_suppressed", () => {
    const root = isolatedGitRoot();
    const result = runHook(
      { session_id: "sessao-teste-e2e", tool_input: { command: "git status" }, tool_response: "nothing to commit\n" },
      root,
    );
    assert.equal(result.status, 0);
    assert.deepEqual(suppressedEvents(root), []);
  });

  it("(#14046) gh pr create sem URL na saída → loga no_pr_url com o comando", () => {
    const root = isolatedGitRoot();
    const result = runHook(
      {
        session_id: "sessao-teste-e2e",
        tool_input: { command: "gh pr create --title x --body y" },
        tool_response: "pull request create failed: GraphQL: No commits between master and x\n",
      },
      root,
    );
    assert.equal(result.status, 0);
    const events = suppressedEvents(root);
    assert.equal(events.length, 1);
    assert.equal(events[0].details.reason, "no_pr_url");
    assert.equal(events[0].details.command, "gh pr create --title x --body y");
  });

  it("(b) payload de gh pr create com URL limpa → stdout com additionalContext", () => {
    const root = isolatedGitRoot();
    const payload = {
      session_id: "sessao-teste-e2e",
      tool_input: { command: "gh pr create --title x --body y" },
      tool_response: "https://github.com/vjpixel/diaria-studio/pull/6282\n",
    };
    const result = runHook(payload, root);
    assert.equal(result.status, 0);
    const stdout = (result.stdout ?? "").trim();
    assert.ok(stdout.length > 0, "esperava stdout não-vazio com additionalContext");
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(parsed.hookSpecificOutput.additionalContext, /pull\/6282/);
  });
});

// #6920: "Fecha #N"/"Corrige #N"/"Resolve #N"/"Encerra #N" (com flexões) em
// português não aciona o auto-close do GitHub — só as palavras-chave em
// inglês (close/closes/closed, fix/fixes/fixed, resolve/resolves/resolved)
// fecham. O guard corrige em vez de reclamar: anexa "Closes #N" ao corpo via
// `gh pr edit`, sem tocar no texto em português já escrito.
describe("computeCloseKeywordAddendum (#6920)", () => {
  it("corpo com 'Fecha #N' e sem palavra-chave em inglês → produz 'Closes #N'", () => {
    assert.equal(computeCloseKeywordAddendum("Corrige um bug.\n\nFecha #6920"), "Closes #6920");
  });

  it("corpo que já tem a palavra-chave em inglês para o mesmo N → não duplica", () => {
    assert.equal(computeCloseKeywordAddendum("Fecha #6920\n\nCloses #6920"), null);
  });

  it("corpo sem referência de fechamento nenhuma → passa intocado (null)", () => {
    assert.equal(computeCloseKeywordAddendum("Refatora scripts/lib/foo.ts, sem issue associada."), null);
  });

  it("flexões verbais em português (fecham, corrigindo, resolvem, encerrando)", () => {
    assert.equal(computeCloseKeywordAddendum("Fecham #1 e #2"), "Closes #1\nCloses #2");
    assert.equal(computeCloseKeywordAddendum("Corrigindo o bug #3"), "Closes #3");
    assert.equal(computeCloseKeywordAddendum("Resolvem #4"), "Closes #4");
    assert.equal(computeCloseKeywordAddendum("Encerrando #5"), "Closes #5");
  });

  it("múltiplas issues em português, uma já com Closes em inglês → só anexa a que falta", () => {
    assert.equal(computeCloseKeywordAddendum("Fecha #10 e #11\n\nCloses #10"), "Closes #11");
  });

  it("verbo em português citando issue de OUTRO PR sem # próximo não conta (guard de distância)", () => {
    // "Fecha" aparece, mas o "#" mais próximo está a mais de 20 chars —
    // não deve casar como se fosse `Fecha #N`.
    assert.equal(
      computeCloseKeywordAddendum("Fecha o loop de retry mencionado faz tempo, ver #6920 pra contexto"),
      null,
    );
  });

  it("'resolve' está nas duas listas (PT e EN) de propósito — corpo com só 'Resolve #N' não duplica Closes", () => {
    // PT_CLOSE_VERBS e EN_CLOSE_KEYWORDS ambos contêm "resolve" (é palavra
    // válida nos dois idiomas e o GitHub já reconhece). Isso é intencional:
    // travar aqui pra que um "cleanup" futuro de uma das listas não
    // reintroduza duplicação sem que o CI acuse.
    assert.equal(computeCloseKeywordAddendum("Resolve #10"), null);
    assert.deepEqual(extractPtCloseIssueNumbers("Resolve #10"), [10]);
    assert.deepEqual(extractEnCloseIssueNumbers("Resolve #10"), [10]);
  });

  // #6938: a cauda de continuação (`Fecha #10 e #11`) casava qualquer `#N`
  // até 20 chars soltos de distância do verbo, mesmo quando era só uma
  // REFERÊNCIA de contexto na mesma linha — não uma 2ª issue fechada pelo
  // mesmo PR. O `#N` de verdade tem que vir COLADO ao verbo (só espaço em
  // branco entre os dois, igual à regra do GitHub).
  it("#6938: 'Fecha #N — regressão do #M' anexa Closes só para a issue colada ao verbo", () => {
    assert.equal(
      computeCloseKeywordAddendum("Fecha #6935 — regressão do #6930"),
      "Closes #6935",
    );
  });

  it("#6938: '#N (ver #M)' anexa Closes só para a issue colada ao verbo", () => {
    assert.equal(computeCloseKeywordAddendum("Fecha #6920 (ver #6919)"), "Closes #6920");
  });

  it("#6938: menção solta em frase separada não conta como fechamento", () => {
    assert.equal(
      computeCloseKeywordAddendum("Corrige o parser. Fecha #1. Relacionado: #2"),
      "Closes #1",
    );
  });

  it("#6938: conjunção explícita continua funcionando (não é regressão do fix)", () => {
    assert.equal(computeCloseKeywordAddendum("Fecha #10, #11"), "Closes #10\nCloses #11");
    assert.equal(computeCloseKeywordAddendum("Fecha #10 and #11"), "Closes #10\nCloses #11");
  });
});

describe("extractPtCloseIssueNumbers / extractEnCloseIssueNumbers (#6920)", () => {
  it("extrai números únicos, case-insensitive", () => {
    assert.deepEqual(extractPtCloseIssueNumbers("fecha #1\nFECHA #1\nCorrige #2"), [1, 2]);
    assert.deepEqual(extractEnCloseIssueNumbers("closes #3\nFixed #4"), [3, 4]);
  });
});

describe("extractPrNumberFromUrl (#6920)", () => {
  it("extrai o número da URL de PR", () => {
    assert.equal(extractPrNumberFromUrl("https://github.com/o/r/pull/6920"), 6920);
  });

  it("URL sem /pull/ → null", () => {
    assert.equal(extractPrNumberFromUrl("https://github.com/o/r/issues/6920"), null);
  });
});

describe("ensureCloseKeywords (#6920)", () => {
  it("anexa 'Closes #N' (escrita via writeFn, #10442) quando o corpo só tem a forma em português", () => {
    const calls: [string, string[]][] = [];
    const execFn = (cmd: string, args: string[]) => {
      calls.push([cmd, args]);
      if (args[1] === "view") return "Fecha #6920\n";
      return "";
    };
    const writes: [number, string][] = [];
    const writeFn = (num: number, body: string) => {
      writes.push([num, body]);
      return { ok: true };
    };
    const result = ensureCloseKeywords("https://github.com/o/r/pull/6920", { execFn, writeFn });
    assert.equal(result.applied, true);
    assert.equal(result.addendum, "Closes #6920");
    // Só a leitura passa por execFn — a escrita nunca é `gh pr edit` (#10442).
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["gh", ["pr", "view", "6920", "--json", "body", "-q", ".body"]]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], 6920);
    assert.match(writes[0][1], /Closes #6920/);
  });

  it("não chama 'gh pr edit' quando o corpo já está correto", () => {
    const calls: string[] = [];
    const execFn = (_cmd: string, args: string[]) => {
      calls.push(args[1]);
      return "Closes #6920\n";
    };
    const result = ensureCloseKeywords("https://github.com/o/r/pull/6920", { execFn });
    assert.equal(result.applied, false);
    assert.deepEqual(calls, ["view"]); // nunca chega a chamar "edit"
  });

  it("gh indisponível (execFn lança) → fail-soft, nunca propaga", () => {
    const execFn = () => {
      throw new Error("gh: command not found");
    };
    assert.doesNotThrow(() => {
      const result = ensureCloseKeywords("https://github.com/o/r/pull/6920", { execFn });
      assert.equal(result.applied, false);
      assert.equal(result.reason, "error");
    });
  });

  it("URL sem número de PR reconhecível → não chama gh, fail-soft", () => {
    const execFn = () => {
      throw new Error("não deveria ser chamado");
    };
    const result = ensureCloseKeywords("https://github.com/o/r/nao-e-uma-pr", { execFn });
    assert.equal(result.applied, false);
    assert.equal(result.reason, "no-pr-number");
  });
});
