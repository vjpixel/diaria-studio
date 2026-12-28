/**
 * test/model-mix-no-sonnet-medium-8941.test.ts (#8941)
 *
 * Guard de regressão pedido explicitamente no plano da issue #8941 (passo 6):
 * "nenhuma skill/agent/dispatch realiza tarefa alguma usando Sonnet 5 com
 * effort `medium` — nem por pin explícito, nem por herança de effort da
 * sessão" — a definição de feito da issue.
 *
 * Varre o frontmatter de `.claude/agents/*.md` e `.claude/skills/* /SKILL.md`
 * e falha se algum arquivo tiver:
 *   (a) `model:` resolvendo pra Sonnet (`sonnet` ou `claude-sonnet-5`) COM
 *       `effort: medium`, ou
 *   (b) `model:` resolvendo pra Sonnet SEM nenhum `effort:` no frontmatter
 *       (brecha de herança/default do CLI que o #8941 fechou).
 *
 * Não cobre o corpo de prosa de cada skill (dispatches de subagente ad-hoc
 * descritos em texto) — esses são cobertos por testes específicos por
 * arquivo (ex: test/claude-openrouter-subscription-lane-7649.test.ts,
 * test/pr-create-review-hook.test.ts, test/token-reduction-3453-3454.test.ts).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXPECTED_MODEL } from "../scripts/lib/effective-model-probe.ts";
import { NIGHTLY_OVERNIGHT_MODEL } from "../scripts/overnight/run-nightly-chain.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENTS_DIR = resolve(ROOT, ".claude/agents");
const SKILLS_DIR = resolve(ROOT, ".claude/skills");

function frontmatter(content: string): string | null {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  return m ? m[1] : null;
}

function isSonnetModel(value: string): boolean {
  const v = value.trim().replace(/^["']|["']$/g, "");
  return v === "sonnet" || v === "claude-sonnet-5" || v === "claude-sonnet-5-5" || v === "claude-sonnet-5-6";
}

/** Coleta todos os `.md` de agents/ + todos os `SKILL.md` de skills/. */
function collectFrontmatterFiles(): string[] {
  const files: string[] = [];
  if (existsSync(AGENTS_DIR)) {
    for (const f of readdirSync(AGENTS_DIR)) {
      if (f.endsWith(".md")) files.push(join(AGENTS_DIR, f));
    }
  }
  if (existsSync(SKILLS_DIR)) {
    for (const skillId of readdirSync(SKILLS_DIR)) {
      const skillMd = join(SKILLS_DIR, skillId, "SKILL.md");
      if (existsSync(skillMd)) files.push(skillMd);
    }
  }
  return files;
}

/**
 * #9530 (03/10/2026) — exceções nominais à proibição de Sonnet+medium, cada uma
 * decidida explicitamente pelo editor. Começou só com COORDENADORES (overnight #9530, develop #14963): a
 * análise de 03/10 mediu que o modelo do coordenador não afeta a qualidade, e
 * os implementadores/fixers/revisores não herdam mais o effort dele (agents
 * dedicados `dev-*`, #9081 — par travado abaixo). #14963
 * (07/12/2026): o coordenador do develop entra pelo mesmo motivo, decidido
 * pelo editor depois da medição de tokens por papel. #14969 (07/12/2026): o
 * `dev-fixer` entra como teste de 1 semana (adotado pelo editor em 14/12/2026). #15242/#15243
 * (15/12/2026): `dev-implementador` e `dev-revisor` entram como teste de 15 a
 * 22/12/2026, nos moldes do #14969, e adotados pelo editor em 22/12/2026
 * depois de 1 semana de teste (#15663). Nenhum outro arquivo ganha a exceção por
 * tabela.
 */
const SONNET_MEDIUM_DECIDED = new Set([
  ".claude/skills/diaria-overnight/SKILL.md",
  ".claude/skills/diaria-develop/SKILL.md",
  // #14969 (07/12/2026): teste de 1 semana (07 a 14/12), adotado em 14/12/2026, só do dev-fixer em
  // Sonnet 5.5/medium, decidido pelo editor depois do replay de 4 PRs.
  ".claude/agents/dev-fixer.md",
  // #15242/#15243 (15/12/2026): teste de 15 a 22/12/2026 do implementador e do
  // revisor em Sonnet 5.5/medium (antes Opus 5.5/medium, #9530), adotado pelo
  // editor em 22/12/2026 (#15663). Critério de reversão no corpo de cada agent.
  ".claude/agents/dev-implementador.md",
  ".claude/agents/dev-revisor.md",
  // #16650 (decisão do editor, 23/12/2026): coordenador do contínuo, mesmo par
  // de overnight e develop.
  ".claude/skills/diaria-continuo/SKILL.md",
  // #16653 (decisão do editor, 27/12/2026): mesmo par das atuais, para o piloto
  // comparar só o texto.
  ".claude/skills/diaria-overnight-v2/SKILL.md",
  ".claude/skills/diaria-develop-v2/SKILL.md",
  // #17240 (decisão do editor, 27/12/2026): leitura às cegas de 4 pares, nenhuma
  // preferência pelo Opus. O `social-writer` ficou sem leitura e segue em Opus.
  ".claude/agents/writer-destaque.md",
]);

describe("#17240 — writer-destaque trocou, social-writer não", () => {
  for (const [agent, model, effort] of [
    ["writer-destaque", "claude-sonnet-5-6", "medium"],
    ["social-writer", "claude-opus-5-6", "low"],
  ] as const) {
    it(`${agent}: ${model} + effort ${effort}`, () => {
      const fm = frontmatter(readFileSync(join(AGENTS_DIR, `${agent}.md`), "utf8"));
      assert.match(fm!, new RegExp(`^model:\\s*${model}\\s*$`, "m"));
      assert.match(fm!, new RegExp(`^effort:\\s*${effort}\\s*$`, "m"));
    });
  }
});

describe("#9530/#9081 — par do overnight e agents dedicados de dev", () => {
  it("diaria-overnight: model claude-sonnet-5-6 + effort medium (#9530, versão 5.6 em #16181)", () => {
    const fm = frontmatter(readFileSync(join(SKILLS_DIR, "diaria-overnight", "SKILL.md"), "utf8"));
    assert.match(fm!, /^model:\s*claude-sonnet-5-6\s*$/m);
    assert.match(fm!, /^effort:\s*medium\s*$/m);
  });
  for (const agent of ["dev-implementador", "dev-revisor"]) {
    it(`${agent}: claude-sonnet-5-6 + effort medium adotado em 22/12/2026 (#15242/#15243/#15663, versão 5.6 em #16181)`, () => {
      const fm = frontmatter(readFileSync(join(AGENTS_DIR, `${agent}.md`), "utf8"));
      assert.match(fm!, /^model:\s*claude-sonnet-5-6\s*$/m);
      assert.match(fm!, /^effort:\s*medium\s*$/m);
    });
  }
  it("dev-implementador sem tools: (precisa commitar/pushar, #9081); dev-revisor sem Edit/Write/Agent (#16733)", () => {
    const fmOf = (a: string) => frontmatter(readFileSync(join(AGENTS_DIR, `${a}.md`), "utf8"))!;
    assert.doesNotMatch(fmOf("dev-implementador"), /^tools:/m);
    assert.match(fmOf("dev-revisor"), /^tools: Read, Grep, Glob, Bash$/m);
  });
  for (const [agent, issue, criterio] of [
    ["dev-implementador", "15242", /draft-ci-vermelho/],
    ["dev-revisor", "15243", /session-finding/],
  ] as const) {
    it(`${agent}: corpo registra a adoção (#${issue}, #15663) com a medição e o critério de reversão`, () => {
      const body = readFileSync(join(AGENTS_DIR, `${agent}.md`), "utf8");
      assert.match(body, new RegExp(`Modelo adotado \\(#${issue}, decisão do editor de 22/12/2026, #15663\\)`));
      assert.doesNotMatch(body, /Modelo em teste/, "o texto 'em teste' vira 'adotado' (#15663)");
      assert.match(body, /11%\s+\(Opus\)\s+contra\s+21%\s+\(Sonnet\),\s+p=0,11/, "resultado medido da janela");
      assert.match(body, /remedição\s+é\s+em\s+2\s+semanas/, "a remedição fica registrada");
      assert.match(body, criterio, "critério de reversão da issue");
      assert.match(body, /volta(m)?\s+o\s+`model:`\s+para\s+`claude-opus-5-6`/, "o caminho da reversão fica escrito (Opus 5.6 desde #16181)");
    });
  }
  it("dev-fixer: claude-sonnet-5-6 + effort medium adotado em 14/12/2026 (#14969, versão 5.6 em #16181), sem tools", () => {
    const fm = frontmatter(readFileSync(join(AGENTS_DIR, "dev-fixer.md"), "utf8"));
    assert.match(fm!, /^model:\s*claude-sonnet-5-6\s*$/m);
    assert.match(fm!, /^effort:\s*medium\s*$/m);
    assert.doesNotMatch(fm!, /^tools:/m, "tools: restringiria o toolset — o fixer precisa commitar/pushar");
  });
  it("dev-fixer: instrui a listar os findings P2 pulados no retorno (indicador do #14969)", () => {
    const body = readFileSync(join(AGENTS_DIR, "dev-fixer.md"), "utf8");
    assert.match(body, /## P2 pulados no retorno \(#14969\)/);
    assert.match(body, /P2 pulados: 0/, "o zero explícito separa 'nada pulado' de 'dado faltando'");
  });
  it("adhoc-opus-low: claude-opus-5-6 + effort low, sem tools: (#8941/#9081, #16181)", () => {
    const fm = frontmatter(readFileSync(join(AGENTS_DIR, "adhoc-opus-low.md"), "utf8"));
    assert.match(fm!, /^model:\s*claude-opus-5-6\s*$/m);
    assert.match(fm!, /^effort:\s*low\s*$/m);
    assert.doesNotMatch(fm!, /^tools:/m);
  });
  it("adhoc-opus-medium: claude-opus-5-6 + effort medium, sem tools: (#9081/#9526, #16181)", () => {
    const fm = frontmatter(readFileSync(join(AGENTS_DIR, "adhoc-opus-medium.md"), "utf8"));
    assert.match(fm!, /^model:\s*claude-opus-5-6\s*$/m);
    assert.match(fm!, /^effort:\s*medium\s*$/m);
    assert.doesNotMatch(fm!, /^tools:/m);
  });
  it("nenhuma skill despacha general-purpose com effort= (parâmetro inexistente no Agent tool, #9081)", () => {
    for (const skillId of readdirSync(SKILLS_DIR)) {
      const p = join(SKILLS_DIR, skillId, "SKILL.md");
      if (!existsSync(p)) continue;
      const body = readFileSync(p, "utf8");
      assert.doesNotMatch(
        body,
        /subagent_type="general-purpose"[^)\n]*effort=/,
        `${skillId}: dispatch general-purpose com effort= — usar agent dedicado (#9081)`,
      );
      assert.doesNotMatch(
        body,
        /`general-purpose`[^.\n]{0,80}`effort: "?low"?`/,
        `${skillId}: prosa de dispatch general-purpose com effort — usar agent dedicado (#9081)`,
      );
      // #9539 item 1: o guard acima só olhava `general-purpose`; o develop seguia
      // mandando `effort: "low"` aos agentes `pr-review-toolkit:*`. Valor ENTRE
      // ASPAS é a forma de parâmetro de dispatch — frontmatter citado em prosa
      // (`effort: medium`, sem aspas) continua permitido.
      assert.doesNotMatch(
        body,
        /`effort: "(?:low|medium|high|xhigh|max)"`/,
        `${skillId}: prosa manda passar effort ao Agent tool (parâmetro inexistente, #9081/#9539)`,
      );
      // #9547: a forma SEM aspas escapava do assert acima — o develop seguia
      // dizendo que "a implementação continua sempre `claude-opus-5-5` +
      // `effort: low`". Implementador é `dev-implementador` (medium, #9081/#9530).
      // Escopo estreito de propósito: só `implementa*` na mesma frase (sem `.`
      // nem quebra de linha no meio). `effort: low` legítimo — frontmatter da
      // própria skill, `adhoc-opus-low`, coordenador do continuo — não cita
      // implementação e segue permitido.
      assert.doesNotMatch(
        body,
        /implementa[^.\n]{0,160}`effort: low`|`effort: low`[^.\n]{0,160}implementa/i,
        `${skillId}: prosa atribui effort low à implementação — implementador é dev-implementador/medium (#9081/#9547)`,
      );
    }
  });
});

/**
 * #16181 — o par do coordenador do overnight vive em 4 lugares que mudam juntos:
 * o frontmatter da skill, `EXPECTED_MODEL` da sonda, `NIGHTLY_OVERNIGHT_MODEL` do
 * runner agendado e o `--model` do `start.sh`. Se um ficar para trás, a sonda
 * reprova a rodada (ou o launcher abre a sessão no modelo errado).
 */
describe("#16181 — o modelo do coordenador do overnight é o mesmo nos 4 lugares", () => {
  it("frontmatter da skill, EXPECTED_MODEL, NIGHTLY_OVERNIGHT_MODEL e start.sh concordam", () => {
    const fm = frontmatter(readFileSync(join(SKILLS_DIR, "diaria-overnight", "SKILL.md"), "utf8"));
    const skillModel = fm!.match(/^model:\s*(\S+)\s*$/m)![1];
    const startSh = readFileSync(resolve(ROOT, "scripts/overnight/start.sh"), "utf8");
    const startModel = startSh.match(/claude --model (\S+) --effort/)![1];
    assert.equal(EXPECTED_MODEL, skillModel);
    assert.equal(NIGHTLY_OVERNIGHT_MODEL, skillModel);
    assert.equal(startModel, skillModel);
  });
});

/** Caminho relativo à raiz com `/` — o SO pode devolver `\` (Windows), e as exceções nominais usam `/` (#9539 item 5). */
function toRel(file: string): string {
  return file.slice(ROOT.length + 1).replace(/\\/g, "/");
}

describe("#9539 item 5 — rel normalizado independe do separador do SO", () => {
  it("caminho com `\\` casa a exceção nominal do overnight", () => {
    const winPath = ROOT + "\\" + ".claude\\skills\\diaria-overnight\\SKILL.md";
    assert.equal(toRel(winPath), ".claude/skills/diaria-overnight/SKILL.md");
    assert.ok(SONNET_MEDIUM_DECIDED.has(toRel(winPath)));
  });
});

describe("#8941 — nenhum pin de Sonnet 5 com effort medium ou sem effort explícito", () => {
  const files = collectFrontmatterFiles();

  it("encontrou arquivos de agent/skill pra varrer (sanity check do próprio guard)", () => {
    assert.ok(files.length > 10, "esperado dezenas de agents/skills no repo");
  });

  for (const file of files) {
    const rel = toRel(file);
    it(`${rel}: sem Sonnet+medium, sem Sonnet sem effort`, () => {
      const content = readFileSync(file, "utf8");
      const fm = frontmatter(content);
      if (!fm) return; // arquivo sem frontmatter — fora de escopo deste guard

      const modelMatch = fm.match(/^model:\s*(.+)$/m);
      if (!modelMatch) return; // sem model: explícito — nada a checar aqui
      const modelValue = modelMatch[1];
      if (!isSonnetModel(modelValue)) return; // não é Sonnet — fora de escopo

      const effortMatch = fm.match(/^effort:\s*(.+)$/m);
      assert.ok(
        effortMatch,
        `${rel}: model resolve pra Sonnet mas frontmatter não tem effort: explícito (#8941)`,
      );
      const effortValue = effortMatch![1].trim().replace(/^["']|["']$/g, "");
      if (SONNET_MEDIUM_DECIDED.has(rel)) return; // exceção decidida pelo editor — ver abaixo
      assert.notEqual(
        effortValue,
        "medium",
        `${rel}: Sonnet + effort:medium é exatamente o que o #8941 proíbe`,
      );
    });
  }
});

/**
 * #9003 item 7 — pins explícitos de versão (sem alias) e effort sempre explícito.
 * Alias (`sonnet`/`opus`/`haiku`) e pins antigos (`claude-sonnet-5`, `claude-opus-5`)
 * seguem "latest" ou ficam defasados sem ninguém decidir; todo `model:` deve ser um
 * dos IDs do mix aprovado. O Haiku 5.5 aceita `effort` (#16650), então a exigência
 * vale pra ele também.
 */
// #16181 (22/12/2026): o par vigente é 5.6; os IDs 5.5 saíram do mix aprovado
// (um `model:` esquecido em 5.5 reprova aqui). Agent que piorar no eval e ficar
// na 5.5 volta para esta lista com o motivo registrado na issue.
const APPROVED_MODELS = new Set(["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);

describe("#9003 — model: pinado por ID aprovado e effort explícito", () => {
  for (const file of collectFrontmatterFiles()) {
    const rel = toRel(file);
    it(`${rel}: model aprovado + effort`, () => {
      const fm = frontmatter(readFileSync(file, "utf8"));
      if (!fm) return;
      const modelMatch = fm.match(/^model:\s*(.+)$/m);
      if (!modelMatch) return;
      const model = modelMatch[1].trim().replace(/^["']|["']$/g, "");
      assert.ok(APPROVED_MODELS.has(model), `${rel}: model "${model}" fora do mix aprovado`);
      assert.ok(/^effort:/m.test(fm), `${rel}: ${model} sem effort: explícito`);
    });
  }
});

/**
 * #9003 item 5 (resíduo #9043 item 2) — sessões de edição em Sonnet 5.5 `low`
 * via frontmatter da skill. O override de skill vale até a próxima resposta do
 * editor: cobre os trechos sem ele (Etapas 1-3 até o gate da Etapa 4; o
 * dispatch da Etapa 5) e devolve a sessão ao modelo padrão no gate. (O perfil
 * Jev `/diaria-edicao-jev`, que espelhava este frontmatter, foi aposentado no #9551.)
 * Limite: este guard só confere o TEXTO do frontmatter. Não há prova no repo de
 * que o Claude Code aplica `effort:` de skill (o `model:` é campo conhecido);
 * se for ignorado, a sessão roda no effort padrão dela, sem erro.
 */
describe("#9003 item 5 — skills de edição com model/effort de sessão", () => {
  for (const skill of ["diaria-edicao", "diaria-5-publicacao"]) {
    it(`${skill}: model claude-sonnet-5-6 + effort low no frontmatter`, () => {
      const fm = frontmatter(readFileSync(join(SKILLS_DIR, skill, "SKILL.md"), "utf8"));
      assert.ok(fm, `${skill}: sem frontmatter`);
      assert.match(fm!, /^model:\s*claude-sonnet-5-6\s*$/m);
      assert.match(fm!, /^effort:\s*low\s*$/m);
    });
  }
});

/** #16650 (decisão do editor, 23/12/2026) — pares de modelo/effort por ponto de uso. */
describe("#16650 — pares decididos", () => {
  const agent = (n: string) => join(AGENTS_DIR, `${n}.md`);
  const skill = (n: string) => join(SKILLS_DIR, n, "SKILL.md");
  const PAIRS: Array<[string, string, string]> = [
    ...["source-researcher", "discovery-searcher", "research-reviewer", "review-test-email", "auto-reporter"].map(
      (n): [string, string, string] => [agent(n), "claude-haiku-5-5", "medium"],
    ),
    [agent("carrossel-roteirista"), "claude-opus-5-6", "low"],
    // `low` empatou com `medium` numa edição passada (26/12/2026).
    [agent("writer-monthly"), "claude-opus-5-6", "low"],
    [agent("writer-anual"), "claude-opus-5-6", "low"],
    [skill("diaria-continuo"), "claude-sonnet-5-6", "medium"],
    [skill("diaria-video-roteiro"), "claude-opus-5-6", "low"],
    [skill("diaria-desbloqueia"), "claude-opus-5-6", "low"],
    [skill("diaria-publica"), "claude-opus-5-6", "low"],
  ];
  for (const [file, model, effort] of PAIRS) {
    it(`${toRel(file)}: ${model} + ${effort}`, () => {
      const fm = frontmatter(readFileSync(file, "utf8"));
      assert.match(fm!, new RegExp(`^model:\\s*${model}\\s*$`, "m"));
      assert.match(fm!, new RegExp(`^effort:\\s*${effort}\\s*$`, "m"));
    });
  }
  it("review diário do 300: claude-opus-5-6 com --effort medium", () => {
    const sh = readFileSync(resolve(ROOT, "hermes/scripts/opus-daily-diff-review.sh"), "utf8");
    assert.match(sh, /--model claude-opus-5-6 --effort medium /);
    assert.doesNotMatch(sh, /--effort high/);
  });
});

/** #9003 item 3 (resíduo #9082 item a) — /diaria-zerar-fila em Opus (5.6 desde #16181) `medium`, não `high`. */
describe("#9003 item 3 — /diaria-zerar-fila", () => {
  it("diaria-zerar-fila: model claude-opus-5-6 + effort medium no frontmatter", () => {
    const fm = frontmatter(readFileSync(join(SKILLS_DIR, "diaria-zerar-fila", "SKILL.md"), "utf8"));
    assert.ok(fm, "diaria-zerar-fila: sem frontmatter");
    assert.match(fm!, /^model:\s*claude-opus-5-6\s*$/m);
    assert.match(fm!, /^effort:\s*medium\s*$/m);
  });
});

/**
 * #15242/#15243 (15/12/2026) — com `dev-implementador`/`dev-revisor` em Sonnet,
 * prosa que ainda atribui `claude-opus-5-5` a eles (ou a `dev-*`) é falsa: o
 * review da PR #15662 achou 7 menções assim em skills e docs. Varre a prosa
 * viva; os arquivos de histórico ficam de fora, e a menção ao par antigo
 * ("antes `claude-opus-5-5`") ou ao caminho da reversão ("volta o `model:`
 * para `claude-opus-5-5`") é legítima.
 */
const STALE_PAIR_SCAN_EXCLUDED = new Set([
  "docs/rodadas-autonomas-historico.md",
  "docs/model-mix-historico.md",
]);

function collectProseFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "worktrees" || e.name === "node_modules") continue;
        walk(p);
      } else if (e.name.endsWith(".md")) out.push(p);
    }
  };
  for (const d of [".claude", "docs", "context"]) walk(resolve(ROOT, d));
  out.push(resolve(ROOT, "CLAUDE.md"));
  return out.filter((f) => !STALE_PAIR_SCAN_EXCLUDED.has(f.slice(ROOT.length + 1).replace(/\\/g, "/")));
}

/** Menções de `dev-implementador`/`dev-revisor`/`dev-*` seguidas, na mesma frase, de `claude-opus-5-5` ou `-5-6` como par atual. */
function findStaleDevOpusMentions(text: string): string[] {
  const re = /`dev-(?:implementador|revisor|\*)`([^.]{0,80}?)`claude-opus-5-[56]`/g;
  const hits: string[] = [];
  for (const m of text.matchAll(re)) {
    if (/\b(antes|volta|voltam|era)\b/i.test(m[1])) continue;
    // Outro agent nomeado no meio (`adhoc-opus-medium`, Opus de fato) é dono do modelo citado.
    if (/`[a-z]+-[a-z-]+`/.test(m[1])) continue;
    hits.push(m[0].replace(/\s+/g, " "));
  }
  return hits;
}

describe("#15242/#15243 — prosa não atribui Opus aos dev-* em Sonnet", () => {
  it("detector: pega a menção velha e libera 'antes' e o caminho da reversão", () => {
    assert.equal(findStaleDevOpusMentions("`dev-revisor` (`claude-opus-5-6`/`medium` no frontmatter)").length, 1, "5.6 também (#16181)");
    assert.equal(findStaleDevOpusMentions("`dev-revisor` (`claude-opus-5-5`/`medium` no frontmatter)").length, 1);
    assert.equal(findStaleDevOpusMentions("os agents `dev-*` (`claude-opus-5-5` + `effort: medium`)").length, 1);
    assert.equal(findStaleDevOpusMentions("`dev-implementador` (`claude-sonnet-5-5`, antes `claude-opus-5-5`)").length, 0);
    assert.equal(findStaleDevOpusMentions("`dev-revisor` piorou. Depois `claude-opus-5-5` volta.").length, 0, "outra frase não conta");
    assert.equal(
      findStaleDevOpusMentions("se o `dev-revisor` também não resolver, `adhoc-opus-medium` (agent dedicado, `claude-opus-5-5`)").length,
      0,
      "o modelo é do adhoc-opus-medium",
    );
  });
  it("skills, agents, docs, context e CLAUDE.md sem a menção velha", () => {
    const offenders: string[] = [];
    for (const f of collectProseFiles()) {
      if (!existsSync(f)) continue;
      for (const hit of findStaleDevOpusMentions(readFileSync(f, "utf8"))) {
        offenders.push(`${f.slice(ROOT.length + 1).replace(/\\/g, "/")}: ${hit}`);
      }
    }
    assert.deepEqual(offenders, [], "par antigo citado como atual:\n" + offenders.join("\n"));
  });
});

describe("#15663 — prosa não descreve implementador/revisor como 'em teste'", () => {
  it("skills, agents, docs, context e CLAUDE.md sem 'em teste de 15 a 22/12'", () => {
    const offenders: string[] = [];
    for (const f of collectProseFiles()) {
      if (!existsSync(f)) continue;
      const text = readFileSync(f, "utf8");
      if (/em TESTE de 15 a 22\/12|em teste de 15 a 22\/12|no teste de 15 a 22\/12|Modelo em teste \(#1524[23]/.test(text)) {
        offenders.push(f.slice(ROOT.length + 1).replace(/\\/g, "/"));
      }
    }
    assert.deepEqual(offenders, [], "decisão do editor de 22/12/2026: 'em teste' vira 'adotado' (#15663)");
  });
});
