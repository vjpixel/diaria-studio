/**
 * test/check-overnight-comment-coverage.test.ts (#5816)
 *
 * Cobre `scripts/lib/overnight-comment-coverage.ts` — a lógica pura do gate
 * de cobertura de comentário. O I/O (gh CLI) fica no entrypoint
 * `scripts/check-overnight-comment-coverage.ts`, testado aqui só via as
 * funções puras que ele orquestra (mesmo padrão de
 * `test/check-state-changed-pending` para o gate irmão).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatRouteIssueMarker } from "../scripts/lib/issue-route.ts";
import {
  checkCoverage,
  checkLabelCoverage,
  deriveCandidateIssues,
  deriveLabelCandidates,
  hasOvernightComment,
  isRefsNotClosesBody,
  isRouteIssueReasonComment,
  isScheduledByWaitUntil,
  requiredLabelForMotivo,
  sessionKindFromPlanPath,
  type CandidateIssue,
  type LabelCandidateIssue,
  type PlanIssueLike,
} from "../scripts/lib/overnight-comment-coverage.ts";

// ─── isRefsNotClosesBody ────────────────────────────────────────────────────

describe("isRefsNotClosesBody", () => {
  it("detecta o padrão REFS #N ... NÃO CLOSES", () => {
    assert.equal(
      isRefsNotClosesBody("REFS #5791, NÃO CLOSES (instrumentação aplicada, causa raiz não confirmada)", 5791),
      true,
    );
  });

  it("tolera variação de acentuação (NAO sem til)", () => {
    assert.equal(isRefsNotClosesBody("REFS #123, NAO CLOSES", 123), true);
  });

  it("não casa Closes normal", () => {
    assert.equal(isRefsNotClosesBody("Closes #5791\n\nFix completo.", 5791), false);
  });

  it("não casa REFS de outra issue", () => {
    assert.equal(isRefsNotClosesBody("REFS #999, NÃO CLOSES", 5791), false);
  });

  it("body ausente/vazio nunca lança e retorna false", () => {
    assert.equal(isRefsNotClosesBody(null, 5791), false);
    assert.equal(isRefsNotClosesBody(undefined, 5791), false);
    assert.equal(isRefsNotClosesBody("", 5791), false);
  });
});

// ─── hasOvernightComment ─────────────────────────────────────────────────────

describe("hasOvernightComment", () => {
  it("true quando ao menos 1 comentário contém 'overnight' (case-insensitive)", () => {
    assert.equal(
      hasOvernightComment([{ authorAssociation: "OWNER", body: "outro comentário" }, { authorAssociation: "OWNER", body: "Rodada Overnight: pulada por bloqueio X" }]),
      true,
    );
  });

  it("false quando nenhum comentário contém 'overnight'", () => {
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "comentário do editor" }, { authorAssociation: "OWNER", body: null }]), false);
  });

  it("#15500: comentário do route-issue com motivo cobre (qualquer kind)", () => {
    const body = formatRouteIssueMarker("develop") + "\n\nRoteado para **develop** — exige o editor presente";
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body }]), true);
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body }], "overnight"), true);
    assert.equal(isRouteIssueReasonComment(body), true);
  });

  it("#15500: route-issue sem motivo (ou sem marcador no início) não cobre", () => {
    const semMotivo = formatRouteIssueMarker("develop") + "\n\nRoteado para **develop**.";
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: semMotivo }], "overnight"), false);
    const semMarcador = "Roteado para **develop** — motivo";
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: semMarcador }], "overnight"), false);
  });

  it("array vazio → false", () => {
    assert.equal(hasOvernightComment([]), false);
  });

  // #6115 — bug reproduzido ao vivo na sessão /diaria-develop 260825: comentário
  // de cobertura legítimo diz "sessão /diaria-develop..." e o gate exigia
  // literalmente "overnight", acusando falso positivo.
  it("#6115: kind=develop aceita comentário que só contém '/diaria-develop' (bug ao vivo)", () => {
    const comments = [
      { authorAssociation: "OWNER", body: "Pulada nesta rodada: investigação registrada. — sessão /diaria-develop 260825" },
    ];
    assert.equal(hasOvernightComment(comments, "develop"), true);
  });

  it("#6115: kind=develop NÃO aceita comentário sem nenhum token de sessão", () => {
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "comentário do editor" }], "develop"), false);
  });

  it("#6115: kind=overnight preserva comportamento original (exige 'overnight')", () => {
    const comments = [{ authorAssociation: "OWNER", body: "sessão /diaria-develop cobre esta issue" }];
    assert.equal(hasOvernightComment(comments, "overnight"), false);
  });

  it("#6115: sem kind (agnóstico) aceita qualquer token das 3 skills", () => {
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "— continuo 260825" }]), true);
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "Rodada Overnight: pulada" }]), true);
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "/diaria-develop" }]), true);
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body: "nada aqui" }]), false);
  });
});

// ─── sessionKindFromPlanPath (#6115) ────────────────────────────────────────

describe("sessionKindFromPlanPath", () => {
  it("deriva overnight/develop/continuo do path do plan.json", () => {
    assert.equal(sessionKindFromPlanPath("data/overnight/260819/plan.json"), "overnight");
    assert.equal(sessionKindFromPlanPath("data/develop/260825/plan.json"), "develop");
    assert.equal(sessionKindFromPlanPath("/abs/path/data/continuo/260824/plan.json"), "continuo");
  });

  it("path desconhecido → null (modo agnóstico)", () => {
    assert.equal(sessionKindFromPlanPath("data/outro-lugar/plan.json"), null);
  });
});

// ─── deriveCandidateIssues ───────────────────────────────────────────────────

describe("deriveCandidateIssues", () => {
  it("issue pulada é candidata direto (sem precisar de PR body)", () => {
    const issues: PlanIssueLike[] = [{ number: 5797, status: "pulada" }];
    const candidates = deriveCandidateIssues(issues, new Map());
    assert.deepEqual(candidates, [{ number: 5797, reason: "pulada-sem-comentario" }]);
  });

  // #5909 + #7065 — motivos de Coordenação de sessão são isentos de
  // propósito por desenho: a skill `.claude/skills/diaria-develop/SKILL.md`
  // diz explicitamente que ambos NÃO levam comentário na issue ("corrida
  // evitada, não bloqueio"), e o roteamento label-driven
  // (`classifyExecTrack`) já recoloca cada uma no track certo.
  it("issue pulada com motivo deixado-para-o-300 NUNCA é candidata (#5909)", () => {
    const issues: PlanIssueLike[] = [
      { number: 5878, status: "pulada", motivo: "deixado-para-o-300" },
      { number: 5869, status: "pulada", motivo: "deixado-para-o-300" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  // #7682 — rename da máquina helios/predator → 300: o alias legado
  // `deixado-para-o-helios` (valor gravado por rodadas anteriores ao
  // rename, 08-10/09/2026) precisa continuar isento IDÊNTICO ao valor novo.
  it("issue pulada com motivo LEGADO deixado-para-o-helios também NUNCA é candidata (#7682, regressão)", () => {
    const issues: PlanIssueLike[] = [
      { number: 5878, status: "pulada", motivo: "deixado-para-o-helios" },
      { number: 5869, status: "pulada", motivo: "deixado-para-o-helios" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  // #7069 — a SEGUNDA exceção que a SKILL do overnight documenta, e que o
  // #7065 não cobriu: `sem-resposta` é o "decido depois" do briefing (Fase 0
  // passo 5). A SKILL é explícita — "a issue não foi prometida, então não
  // recebe comentário". Não há veredito da rodada a gravar: o editor decidiu
  // não decidir.
  it("issue pulada com motivo sem-resposta NUNCA é candidata (#7069)", () => {
    const issues: PlanIssueLike[] = [
      { number: 7101, status: "pulada", motivo: "sem-resposta" },
      { number: 7102, status: "pulada", motivo: "sem-resposta" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  // #12105 — issue fechada por outra sessão no meio da rodada: comentar numa
  // issue já fechada seria ruído; a evidência fica no plan.json.
  it("issue pulada com motivo fechada-durante-a-sessao NUNCA é candidata (#12105)", () => {
    const issues: PlanIssueLike[] = [
      { number: 12038, status: "pulada", motivo: "fechada-durante-a-sessao" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  // #7069 — o guard que impede a isenção de virar afrouxamento geral: motivo
  // NORMAL continua sendo cobrado. A isenção é nominal (3 motivos listados),
  // nunca "pulada não precisa de comentário".
  it("motivo normal CONTINUA exigindo comentário — a isenção é nominal (#7069)", () => {
    const issues: PlanIssueLike[] = [
      { number: 7103, status: "pulada", motivo: "bloqueio-externo" },
      { number: 7104, status: "pulada", motivo: "ambigua" },
      { number: 7105, status: "pulada", motivo: "requer-sessao-local" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), [
      { number: 7103, reason: "pulada-sem-comentario" },
      { number: 7104, reason: "pulada-sem-comentario" },
      { number: 7105, reason: "pulada-sem-comentario" },
    ]);
  });

  // #7065 — o mesmo raciocínio do #5909 se aplica a `claimed-por-outra-sessao`
  // (a skill diz explicitamente que este motivo também não leva comentário):
  // outra sessão ativa já está trabalhando a issue, então commentar seria
  // ruído — e o gate a acusava de falso positivo em rodada real (7 issues).
  it("issue pulada com motivo claimed-por-outra-sessao NUNCA é candidata (#7065)", () => {
    const issues: PlanIssueLike[] = [
      { number: 6634, status: "pulada", motivo: "claimed-por-outra-sessao" },
      { number: 6977, status: "pulada", motivo: "claimed-por-outra-sessao" },
      { number: 6980, status: "pulada", motivo: "claimed-por-outra-sessao" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  it("isenção de deixado-para-o-300 não vaza pra outros motivos nem pra pulada sem motivo", () => {
    const issues: PlanIssueLike[] = [
      { number: 1, status: "pulada", motivo: "bloqueio-externo" },
      { number: 2, status: "pulada", motivo: "decisao-adiada" },
      { number: 3, status: "pulada" },
    ];
    const candidates = deriveCandidateIssues(issues, new Map());
    assert.deepEqual(
      candidates.map((c) => c.number),
      [1, 2, 3],
    );
  });

  it("issue mergeada com PR usando REFS-NÃO-CLOSES é candidata", () => {
    const issues: PlanIssueLike[] = [{ number: 5791, status: "mergeada", pr: 5820 }];
    const prBodies = new Map([[5820, "REFS #5791, NÃO CLOSES (causa raiz não confirmada)"]]);
    const candidates = deriveCandidateIssues(issues, prBodies);
    assert.deepEqual(candidates, [{ number: 5791, reason: "refs-not-closes-sem-comentario", pr: 5820 }]);
  });

  it("issue mergeada com Closes normal NUNCA é candidata (issues resolvidas dispensam comentário extra)", () => {
    const issues: PlanIssueLike[] = [{ number: 5700, status: "mergeada", pr: 5701 }];
    const prBodies = new Map([[5701, "Closes #5700\n\nfix completo."]]);
    const candidates = deriveCandidateIssues(issues, prBodies);
    assert.deepEqual(candidates, []);
  });

  it("issue mergeada sem pr registrado nunca é candidata (não há como checar o body)", () => {
    const issues: PlanIssueLike[] = [{ number: 5700, status: "mergeada" }];
    const candidates = deriveCandidateIssues(issues, new Map());
    assert.deepEqual(candidates, []);
  });

  it("PR body ausente do mapa (fetch falhou) nunca é candidata forçada", () => {
    const issues: PlanIssueLike[] = [{ number: 5700, status: "mergeada", pr: 5701 }];
    const candidates = deriveCandidateIssues(issues, new Map([[5701, null]]));
    assert.deepEqual(candidates, []);
  });

  it("status elegivel/draft-ci-vermelho/elegivel_especial nunca são candidatas", () => {
    const issues: PlanIssueLike[] = [
      { number: 1, status: "elegivel" },
      { number: 2, status: "draft-ci-vermelho" },
      { number: 3, status: "elegivel_especial" },
    ];
    assert.deepEqual(deriveCandidateIssues(issues, new Map()), []);
  });

  it("mistura pulada + REFS-NÃO-CLOSES + Closes normal no mesmo plano", () => {
    const issues: PlanIssueLike[] = [
      { number: 5797, status: "pulada" },
      { number: 5791, status: "mergeada", pr: 5820 },
      { number: 5700, status: "mergeada", pr: 5701 },
    ];
    const prBodies = new Map([
      [5820, "REFS #5791, NÃO CLOSES"],
      [5701, "Closes #5700"],
    ]);
    const candidates = deriveCandidateIssues(issues, prBodies);
    assert.deepEqual(
      candidates.map((c) => c.number).sort((a, b) => a - b),
      [5791, 5797],
    );
  });
});

// ─── checkCoverage ────────────────────────────────────────────────────────────

describe("checkCoverage", () => {
  it("sem candidatas → not-evaluated (nada pra checar)", () => {
    const verdict = checkCoverage([], new Map());
    assert.equal(verdict.status, "not-evaluated");
    assert.deepEqual(verdict.missing, []);
  });

  it("candidata pulada SEM comentário → falha (cenário #1 da issue)", () => {
    const candidates: CandidateIssue[] = [{ number: 5797, reason: "pulada-sem-comentario" }];
    const verdict = checkCoverage(candidates, new Map([[5797, []]]));
    assert.equal(verdict.status, "missing");
    assert.equal(verdict.missing.length, 1);
    assert.equal(verdict.missing[0].number, 5797);
  });

  it("candidata pulada COM comentário overnight → passa", () => {
    const candidates: CandidateIssue[] = [{ number: 5797, reason: "pulada-sem-comentario" }];
    const verdict = checkCoverage(
      candidates,
      new Map([[5797, [{ authorAssociation: "OWNER", body: "Rodada Overnight 260819: pulada, motivo bloqueio-externo." }]]]),
    );
    assert.equal(verdict.status, "ok");
    assert.deepEqual(verdict.missing, []);
  });

  it("candidata REFS-NÃO-CLOSES SEM comentário → falha (cenário #2 da issue)", () => {
    const candidates: CandidateIssue[] = [{ number: 5791, reason: "refs-not-closes-sem-comentario", pr: 5820 }];
    const verdict = checkCoverage(candidates, new Map([[5791, [{ authorAssociation: "OWNER", body: "comentário do editor, sem a palavra" }]]]));
    assert.equal(verdict.status, "missing");
    assert.equal(verdict.missing[0].number, 5791);
  });

  it("candidata REFS-NÃO-CLOSES COM comentário overnight → passa", () => {
    const candidates: CandidateIssue[] = [{ number: 5791, reason: "refs-not-closes-sem-comentario", pr: 5820 }];
    const verdict = checkCoverage(
      candidates,
      new Map([[5791, [{ authorAssociation: "OWNER", body: "overnight: instrumentação aplicada, causa raiz ainda sob investigação." }]]]),
    );
    assert.equal(verdict.status, "ok");
  });

  it("fetch de comentários falhou (null) → unresolved, NUNCA conta como missing", () => {
    const candidates: CandidateIssue[] = [{ number: 5797, reason: "pulada-sem-comentario" }];
    const verdict = checkCoverage(candidates, new Map([[5797, null]]));
    assert.equal(verdict.status, "ok", "unresolved não deve derrubar o gate por si só");
    assert.deepEqual(verdict.missing, []);
    assert.equal(verdict.unresolved.length, 1);
    assert.equal(verdict.unresolved[0].number, 5797);
  });

  it("issue ausente do mapa de comentários (nunca buscada) também vira unresolved, não missing", () => {
    const candidates: CandidateIssue[] = [{ number: 5797, reason: "pulada-sem-comentario" }];
    const verdict = checkCoverage(candidates, new Map());
    assert.equal(verdict.status, "ok");
    assert.equal(verdict.unresolved.length, 1);
  });

  it("múltiplas candidatas: só as sem comentário entram em missing, resultado ordenado por número", () => {
    const candidates: CandidateIssue[] = [
      { number: 5800, reason: "pulada-sem-comentario" },
      { number: 5791, reason: "refs-not-closes-sem-comentario", pr: 5820 },
      { number: 5795, reason: "pulada-sem-comentario" },
    ];
    const commentsByIssue = new Map([
      [5800, []],
      [5791, [{ authorAssociation: "OWNER", body: "overnight comentou aqui" }]],
      [5795, []],
    ]);
    const verdict = checkCoverage(candidates, commentsByIssue);
    assert.equal(verdict.status, "missing");
    assert.deepEqual(
      verdict.missing.map((c) => c.number),
      [5795, 5800],
    );
  });
});

// ─── #5844 — cobertura de LABEL (motivo → label esperada) ──────────────────

describe("requiredLabelForMotivo (#5844)", () => {
  it("mapeia os 3 motivos com label única", () => {
    assert.equal(requiredLabelForMotivo("not-this-week"), "not-this-week");
    assert.equal(requiredLabelForMotivo("bloqueio-externo"), "external-blocker");
    assert.equal(requiredLabelForMotivo("ambigua"), "trade-off-real");
  });

  it("requer-sessao-local não tem label única — deliberadamente fora do mapa", () => {
    assert.equal(requiredLabelForMotivo("requer-sessao-local"), null);
  });

  it("motivo desconhecido/ausente → null, nunca lança", () => {
    assert.equal(requiredLabelForMotivo("sem-resposta"), null);
    assert.equal(requiredLabelForMotivo(undefined), null);
    assert.equal(requiredLabelForMotivo(null), null);
    assert.equal(requiredLabelForMotivo(""), null);
  });
});

describe("deriveLabelCandidates (#5844)", () => {
  it("só issues pulada com motivo mapeado viram candidata de label", () => {
    const issues: PlanIssueLike[] = [
      { number: 5757, status: "pulada", motivo: "not-this-week" },
      { number: 5750, status: "pulada", motivo: "requer-sessao-local" },
      { number: 5749, status: "mergeada", motivo: "not-this-week" },
      { number: 5748, status: "pulada" },
    ];
    const candidates = deriveLabelCandidates(issues);
    assert.deepEqual(
      candidates.map((c) => c.number),
      [5757],
    );
    assert.equal(candidates[0].requiredLabel, "not-this-week");
    assert.equal(candidates[0].motivo, "not-this-week");
  });
});

describe("checkLabelCoverage (#5844) — o cenário que motivou a issue", () => {
  it("comentário presente, label ausente → gate detecta (o achado real de #5757/#5750/#5749/#5748)", () => {
    // Cenário exato da issue: a rodada comentou explicando a classificação
    // not-this-week duas vezes, mas nunca aplicou a label correspondente.
    const candidates: LabelCandidateIssue[] = [{ number: 5757, motivo: "not-this-week", requiredLabel: "not-this-week" }];
    const labelsByIssue = new Map<number, string[]>([[5757, ["bug", "P2"]]]); // sem "not-this-week"
    const verdict = checkLabelCoverage(candidates, labelsByIssue);
    assert.equal(verdict.status, "missing");
    assert.equal(verdict.missing.length, 1);
    assert.equal(verdict.missing[0].number, 5757);
    assert.equal(verdict.missing[0].requiredLabel, "not-this-week");
  });

  it("label presente → ok", () => {
    const candidates: LabelCandidateIssue[] = [{ number: 5757, motivo: "not-this-week", requiredLabel: "not-this-week" }];
    const labelsByIssue = new Map<number, string[]>([[5757, ["not-this-week", "P2"]]]);
    const verdict = checkLabelCoverage(candidates, labelsByIssue);
    assert.equal(verdict.status, "ok");
    assert.deepEqual(verdict.missing, []);
  });

  it("issue ausente do mapa de labels (fetch nunca populou) → tratada como sem labels → missing", () => {
    const candidates: LabelCandidateIssue[] = [{ number: 5757, motivo: "bloqueio-externo", requiredLabel: "external-blocker" }];
    const verdict = checkLabelCoverage(candidates, new Map());
    assert.equal(verdict.status, "missing");
  });

  it("sem candidatas → not-evaluated", () => {
    const verdict = checkLabelCoverage([], new Map());
    assert.equal(verdict.status, "not-evaluated");
    assert.deepEqual(verdict.missing, []);
  });

  it("múltiplas candidatas: só as sem label entram em missing, ordenado por número", () => {
    const candidates: LabelCandidateIssue[] = [
      { number: 5800, motivo: "ambigua", requiredLabel: "trade-off-real" },
      { number: 5791, motivo: "bloqueio-externo", requiredLabel: "external-blocker" },
      { number: 5795, motivo: "not-this-week", requiredLabel: "not-this-week" },
    ];
    const labelsByIssue = new Map<number, string[]>([
      [5800, []],
      [5791, ["external-blocker"]],
      [5795, []],
    ]);
    const verdict = checkLabelCoverage(candidates, labelsByIssue);
    assert.equal(verdict.status, "missing");
    assert.deepEqual(
      verdict.missing.map((c) => c.number),
      [5795, 5800],
    );
  });
});

// #12170 — exclusões prévias não geram comentários/labels de manutenção.
describe("exclusão por track", () => {
  it("40 entradas fora da rodada + 1 pulada real só acusam a real e continuam conhecidas", async () => {
    const { collectKnownIssueNumbers } = await import("../scripts/lib/state-changed-tracker.ts");
    for (const status of ["fora-da-rodada-por-track", "pulada"]) {
      const excluded = Array.from({ length: 40 }, (_, i) => ({
        number: i + 1, status, in_round: false,
        exec_track_painel: ["agendada", "develop", "bloqueada", "fora-de-rodada", "epica"][i % 5],
        motivo: "bloqueio-externo",
      }));
      const issues = [...excluded, { number: 41, status: "pulada", in_round: true,
        exec_track_painel: "bloqueada", motivo: "bloqueio-externo" }];
      const candidates = deriveCandidateIssues(issues, new Map());
      assert.deepEqual(checkCoverage(candidates, new Map([[41, []]])).missing.map(i => i.number), [41]);
      const labels = deriveLabelCandidates(issues);
      assert.deepEqual(checkLabelCoverage(labels, new Map()).missing.map(i => i.number), [41]);
      assert.equal(collectKnownIssueNumbers({ issues }).size, 41);
    }
  });

  it("in_round:false sem track excluído válido não isenta pulada", () => {
    for (const exec_track_painel of [undefined, "overnight", "inventado"]) {
      const issues = [{ number: 1, status: "pulada", in_round: false,
        exec_track_painel, motivo: "bloqueio-externo" }];
      assert.equal(deriveCandidateIssues(issues, new Map()).length, 1);
      assert.equal(deriveLabelCandidates(issues).length, 1);
    }
  });
});

describe("#14684 — issue agendada (marcador aguardando-ate) cobre o motivo not-this-week", () => {
  const now = new Date("2026-12-03T03:00:00Z");
  const futureBody = "<!-- aguardando-ate: 2026-12-10 -->\n\ncorpo da issue";
  const pastBody = "<!-- aguardando-ate: 2026-11-01 -->\n\ncorpo da issue";

  it("isScheduledByWaitUntil: só marcador em linha própria com data futura", () => {
    assert.equal(isScheduledByWaitUntil(futureBody, now), true);
    assert.equal(isScheduledByWaitUntil(pastBody, now), false);
    assert.equal(isScheduledByWaitUntil("cita `<!-- aguardando-ate: 2026-12-10 -->` em prosa", now), false);
    assert.equal(isScheduledByWaitUntil(null, now), false);
  });

  it("cenário real: route-issue --track agendada sem label not-this-week não reprova o gate", () => {
    const issues = [{ number: 14600, status: "pulada", motivo: "not-this-week" }];
    const labels = deriveLabelCandidates(issues);
    assert.equal(labels.length, 1);
    const verdict = checkLabelCoverage(labels, new Map([[14600, ["triada-overnight", "P3"]]]), new Set([14600]));
    assert.equal(verdict.status, "ok");
  });

  it("sem marcador ativo, not-this-week segue exigindo a label", () => {
    const labels = deriveLabelCandidates([{ number: 7, status: "pulada", motivo: "not-this-week" }]);
    assert.equal(checkLabelCoverage(labels, new Map([[7, []]]), new Set()).status, "missing");
    assert.equal(checkLabelCoverage(labels, new Map([[7, []]])).status, "missing");
  });

  it("agendada NÃO cobre outros motivos (bloqueio-externo, ambigua)", () => {
    const labels = deriveLabelCandidates([
      { number: 8, status: "pulada", motivo: "bloqueio-externo" },
      { number: 9, status: "pulada", motivo: "ambigua" },
    ]);
    const verdict = checkLabelCoverage(labels, new Map([[8, []], [9, []]]), new Set([8, 9]));
    assert.deepEqual(verdict.missing.map((c) => c.number), [8, 9]);
  });
});
