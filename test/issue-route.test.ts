/**
 * test/issue-route.test.ts (#5969 Fase 1)
 *
 * Cobre `scripts/lib/issue-route.ts` (mapeamento puro veredito->labels) e
 * `scripts/route-issue.ts` (verbo de I/O — sempre com `GhRunFn` em memoria,
 * NUNCA `gh` real, mesmo padrao de `test/wait-until-sync.test.ts` e
 * `test/alarm-issues.test.ts`).
 *
 * Casos exigidos pela issue:
 *   1. mapeamento veredito->labels: idempotencia (aplicar duas vezes da o
 *      mesmo resultado) e "remove as labels erradas de vereditos anteriores".
 *   2. validacao pos-escrita: falha ruidosa quando classifyExecTrack nao
 *      bate com o --track pedido.
 *   3. #6197 — 5 labels (3a) passam no round-trip; --motivo seleciona label
 *      especifica; 3b preserva label de bloqueio preexistente.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyRouteLabelPlan,
  autoMotivoForTrack,
  diffRouteLabelPlan,
  formatRouteIssueMarker,
  labelsForNewIssue,
  MOTIVO_LABEL,
  parseRouteIssueMarker,
  parseRouteIssueMarkerAtStart,
  planRouteLabels,
  PROVENIENCE_LABELS,
  ROUTABLE_LABELS,
  ROUTE_TRACKS,
  type RouteMotivo,
  type RouteTrack,
} from "../scripts/lib/issue-route.ts";
import { classifyExecTrack, classifyExecTrackWithRule } from "../scripts/lib/issue-exec-track.ts";
import { routeIssue, routeIssueForCreate, type GhRunFn } from "../scripts/route-issue.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import { latestExecutionBlockFor } from "../scripts/lib/issue-decisions.ts";

// ─── planRouteLabels / applyRouteLabelPlan — mapeamento puro ────────────────

describe("planRouteLabels — round-trip contra classifyExecTrack", () => {
  // "agendada" e o unico veredito sem label (o sinal e o marcador
  // aguardando-ate: no CORPO, nao uma label — ver docstring do modulo) entao
  // seu round-trip e testado a parte, abaixo, com o marcador no body.
  for (const track of ROUTE_TRACKS.filter((t) => t !== "agendada")) {
    it(`aplicar o plano de "${track}" a partir de zero labels faz classifyExecTrack devolver "${track}"`, () => {
      const plan = planRouteLabels(track);
      const nextLabels = applyRouteLabelPlan([], plan);
      const resolved = classifyExecTrack({ labels: nextLabels, body: "", state: "OPEN" });
      assert.equal(resolved, track);
    });
  }

  it('"agendada" (sem label, marcador aguardando-ate no body) faz classifyExecTrack devolver "agendada"', () => {
    const plan = planRouteLabels("agendada");
    assert.deepEqual(plan.add, []);
    const nextLabels = applyRouteLabelPlan([], plan);
    const resolved = classifyExecTrack({
      labels: nextLabels,
      body: "<!-- aguardando-ate: 2026-09-01 -->",
      state: "OPEN",
      now: new Date("2026-08-23T00:00:00Z"),
    });
    assert.equal(resolved, "agendada");
  });
});

describe("planRouteLabels — round-trip dos 5 motivos #6197 (3a)", () => {
  // Cada --motivo mapeia a uma label que classifyExecTrack reconhece e
  // devolve o track pedido — garantido pelo round-trip a seguir.
  const cases: Array<[RouteTrack, string]> = [
    // bloqueada
    ["bloqueada", "conta-de-terceiro"],
    ["bloqueada", "beehiiv"],
    ["bloqueada", "kit"],
    ["bloqueada", "execucao"],
    // #6272 — deferimento vago; o round-trip PURO aqui (planRouteLabels +
    // classifyExecTrack sem body/marcador) ainda classifica "bloqueada" —
    // o pareamento com o marcador aguardando-ate: é responsabilidade de
    // routeIssue (I/O), coberto em describe("routeIssue — deferimento vago
    // #6272") mais abaixo, não deste round-trip puro.
    ["bloqueada", "not-this-week"],
    ["bloqueada", "next-month"],
    // epica (#6201 — motivo "epica" pareado com o track próprio, não mais
    // "fora-de-rodada": epic-guarda-chuva ganhou precedência acima de
    // BLOCKED_LABELS, então classifica "epica", não "fora-de-rodada")
    ["epica", "epica"],
    // develop — #11255: fix que escreve em `.claude/` (negado no overnight
    // agendado, `acceptEdits` sem TTY).
    ["develop", "claude-dir"],
    // fora-de-rodada
    ["fora-de-rodada", "sem-direcao"],
    ["fora-de-rodada", "decisao"],
    ["fora-de-rodada", "alarme-estado"],
    // overnight
    ["overnight", "alarme-evento"],
    // #16116 — alarme cujo conserto é código.
    ["overnight", "alarme-acao"],
    // #7493 — trade-off real voltou a ser pergunta de briefing: a label
    // aplica um sinal POSITIVO sem tirar a issue do track overnight.
    ["overnight", "trade-off"],
    // #7694 — complemento de `trade-off`: "triei e NÃO tem pergunta". Mesmo
    // track, sinal positivo diferente.
    ["overnight", "triada"],
  ];

  for (const [track, motivo] of cases) {
    it(`--track ${track} --motivo ${motivo} adiciona ${MOTIVO_LABEL[motivo]} e round-trip bate`, () => {
      const plan = planRouteLabels(track, motivo as RouteMotivo);
      const expectedLabel = MOTIVO_LABEL[motivo];
      assert.deepEqual(plan.add, [expectedLabel]);
      const nextLabels = applyRouteLabelPlan([], plan);
      const resolved = classifyExecTrack({ labels: nextLabels, body: "", state: "OPEN" });
      assert.equal(
        resolved,
        track,
        `--motivo ${motivo} produziu label ${expectedLabel} que classifica como "${resolved}", esperado "${track}"`,
      );
    });
  }

  it("trade-off round-trip: --track overnight --motivo trade-off (#7493)", () => {
    // Regressão do #7493: enquanto `trade-off-real` roteava pra `develop`,
    // este round-trip era impossível — aplicar a label tirava a issue do
    // track pedido. Se alguém devolver a label pro grupo develop de
    // `classifyExecTrack`, este teste falha antes de a rodada perder o
    // briefing de novo.
    const plan = planRouteLabels("overnight", "trade-off");
    assert.deepEqual(plan.add, ["trade-off-real"]);
    const nextLabels = applyRouteLabelPlan([], plan);
    const resolved = classifyExecTrack({ labels: nextLabels, body: "", state: "OPEN" });
    assert.equal(resolved, "overnight");
  });

  it("alarm-evento round-trip: --track overnight --motivo alarme-evento", () => {
    const plan = planRouteLabels("overnight", "alarme-evento");
    assert.deepEqual(plan.add, ["alarm-evento"]);
    const nextLabels = applyRouteLabelPlan([], plan);
    const resolved = classifyExecTrack({ labels: nextLabels, body: "", state: "OPEN" });
    assert.equal(resolved, "overnight");
  });
});

describe("planRouteLabels — remove sinais conflitantes de vereditos anteriores", () => {
  it("rotear pra develop a partir de uma issue bloqueada remove a label de bloqueio", () => {
    const plan = planRouteLabels("develop");
    const current = ["external-blocker", "not-this-week"];
    const next = applyRouteLabelPlan(current, plan);
    assert.deepEqual(new Set(next), new Set(["develop-track"]));
  });

  it("rotear pra overnight limpa as ROUTABLE_LABELS de VEREDITO e preserva as de PROVENIENCIA (#6223)", () => {
    const plan = planRouteLabels("overnight");
    const next = applyRouteLabelPlan([...ROUTABLE_LABELS], plan);
    // #6223: `alarm`/`alarm-evento`/`decisao-registrada` registram DE ONDE a
    // issue veio, nao o veredito atual — outro mecanismo e dono delas
    // (`alarm-issues.ts`, `issue-decisions.ts`). Rotear nunca as apaga.
    assert.deepEqual(new Set(next), new Set(PROVENIENCE_LABELS));
  });

  it("nenhuma PROVENIENCE_LABEL entra no conjunto `remove` de nenhum track (#6223)", () => {
    // Guard direto contra a regressao: e no plano, nao no resultado aplicado,
    // que a remocao indevida nasceria.
    for (const track of ROUTE_TRACKS) {
      const plan = planRouteLabels(track);
      for (const prov of PROVENIENCE_LABELS) {
        assert.ok(
          !plan.remove.includes(prov),
          `track ${track} nao pode remover a label de proveniencia ${prov}`,
        );
      }
    }
  });

  it("rotear pra bloqueada a partir de develop troca develop-track por bloqueio-execucao", () => {
    const plan = planRouteLabels("bloqueada");
    const next = applyRouteLabelPlan(["develop-track", "windows"], plan);
    assert.deepEqual(new Set(next), new Set(["bloqueio-execucao"]));
  });

  it("preserva labels que n\u00e3o pertencem a ROUTABLE_LABELS (ex: tipo/prioridade)", () => {
    const plan = planRouteLabels("develop");
    const next = applyRouteLabelPlan(["enhancement", "P2", "windows"], plan);
    assert.deepEqual(new Set(next), new Set(["enhancement", "P2", "develop-track"]));
  });
});

describe("planRouteLabels -- motivo seleciona label especifica (3b)", () => {
  it("bloqueada --motivo conta-de-terceiro adiciona external-blocker, nao bloqueio-execucao", () => {
    const plan = planRouteLabels("bloqueada", "conta-de-terceiro");
    assert.deepEqual(plan.add, ["external-blocker"]);
    assert.ok(!plan.remove.includes("external-blocker"));
    assert.ok(plan.remove.includes("bloqueio-execucao"));
  });

  it("bloqueada --motivo execucao adiciona bloqueio-execucao", () => {
    const plan = planRouteLabels("bloqueada", "execucao");
    assert.deepEqual(plan.add, ["bloqueio-execucao"]);
  });

  it("--track epica (sem --motivo) adiciona epic-guarda-chuva via TRACK_ADD_LABEL default", () => {
    const plan = planRouteLabels("epica");
    assert.deepEqual(plan.add, ["epic-guarda-chuva"]);
    assert.ok(!plan.remove.includes("epic-guarda-chuva"));
    assert.ok(plan.remove.includes("on-hold"));
  });

  it("fora-de-rodada --motivo epica ainda adiciona epic-guarda-chuva (compat #6201) — mas o round-trip real e' via --track epica, ver describe acima", () => {
    const plan = planRouteLabels("fora-de-rodada", "epica");
    assert.deepEqual(plan.add, ["epic-guarda-chuva"]);
    assert.ok(!plan.remove.includes("epic-guarda-chuva"));
    assert.ok(plan.remove.includes("on-hold"));
  });

  it("motivo invalido lanca erro listando valores validos", () => {
    assert.throws(
      () => planRouteLabels("bloqueada", "nao-existe" as RouteMotivo),
      /motivo desconhecido/,
    );
  });
});

describe("planRouteLabels — idempotencia", () => {
  for (const track of ROUTE_TRACKS) {
    it(`aplicar o plano de "${track}" duas vezes seguidas converge pro mesmo conjunto (${track})`, () => {
      const plan = planRouteLabels(track);
      const once = applyRouteLabelPlan(["windows", "not-this-week", "enhancement"], plan);
      const twice = applyRouteLabelPlan(once, plan);
      assert.deepEqual(new Set(once), new Set(twice));
    });
  }
});

describe("diffRouteLabelPlan — so o que muda de verdade", () => {
  it("labels ja corretas não geram diff nenhum (0 chamadas de gh issue edit)", () => {
    const plan = planRouteLabels("develop");
    const { toAdd, toRemove } = diffRouteLabelPlan(["develop-track", "enhancement"], plan);
    assert.deepEqual(toAdd, []);
    assert.deepEqual(toRemove, []);
  });

  it("calcula toAdd/toRemove ordenados e minimos", () => {
    const plan = planRouteLabels("bloqueada");
    const { toAdd, toRemove } = diffRouteLabelPlan(["windows", "external-blocker"], plan);
    assert.deepEqual(toAdd, ["bloqueio-execucao"]);
    // "bloqueada" sem --motivo usa a label generica (bloqueio-execucao) via
    // TRACK_ADD_LABEL. A preservacao de label especifica (3b) e feita no
    // nivel do verbo routeIssue() (autoMotivoForTrack), nao nessa funcao
    // pura — que sempre usa o default generativo.
    assert.deepEqual(toRemove, ["external-blocker", "windows"]);
  });
});

describe("diffRouteLabelPlan — --motivo muda o diff", () => {
  it("bloqueada --motivo conta-de-terceiro preserva external-blocker no diff (nao remove)", () => {
    const plan = planRouteLabels("bloqueada", "conta-de-terceiro");
    const { toAdd, toRemove } = diffRouteLabelPlan(["external-blocker", "windows"], plan);
    assert.deepEqual(toAdd, []);
    assert.deepEqual(toRemove, ["windows"]);
    assert.ok(!toRemove.includes("external-blocker"));
  });
});

// ─── autoMotivoForTrack — preservacao 3b ────────────────────────────────────

describe("autoMotivoForTrack — #6197 item 3b", () => {
  it("bloqueada + external-blocker presente devolve motivo conta-de-terceiro", () => {
    assert.equal(autoMotivoForTrack("bloqueada", ["external-blocker"]), "conta-de-terceiro");
  });

  it("bloqueada + kit-migration presente devolve motivo kit", () => {
    assert.equal(autoMotivoForTrack("bloqueada", ["kit-migration"]), "kit");
  });

  it("bloqueada + beehiiv presente devolve motivo beehiiv (#15657, era plataforma)", () => {
    assert.equal(autoMotivoForTrack("bloqueada", ["beehiiv"]), "beehiiv");
  });

  it("bloqueada sem label de bloqueio devolve undefined (usa default generico)", () => {
    assert.equal(autoMotivoForTrack("bloqueada", ["enhancement"]), undefined);
  });

  it("credencial-escopo sozinha devolve undefined (sozinha classifica overnight)", () => {
    assert.equal(autoMotivoForTrack("bloqueada", ["credencial-escopo"]), undefined);
    assert.equal(autoMotivoForTrack("bloqueada", ["credencial-escopo", "external-blocker"]), "conta-de-terceiro");
  });

  it("tracks diferentes de bloqueada sempre devolvem undefined", () => {
    assert.equal(autoMotivoForTrack("develop", ["external-blocker"]), undefined);
    assert.equal(autoMotivoForTrack("overnight", ["external-blocker"]), undefined);
    assert.equal(autoMotivoForTrack("fora-de-rodada", ["external-blocker"]), undefined);
  });
});

// ─── routeIssue — I/O via GhRunFn em memoria (sem rede/gh real) ────────────

interface FakeIssueState {
  labels: string[];
  body: string;
  state: string;
  comments: string[];
}

/** Stub de `GhRunFn` que serve `gh issue view --json labels,body,state,comments`
 * a partir de estado em memoria e aplica `gh issue edit --add-label/--remove-label`,
 * `gh issue comment --body` de volta nele. Mesma tecnica de `fakeGh` em
 * `test/wait-until-sync.test.ts`. */
function fakeGh(initial: FakeIssueState): { run: GhRunFn; state: FakeIssueState; calls: string[][] } {
  const state: FakeIssueState = {
    labels: [...initial.labels],
    body: initial.body,
    state: initial.state,
    comments: [...initial.comments],
  };
  const calls: string[][] = [];
  const run: GhRunFn = (args): GhSpawnResult => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "view") {
      // `scripts/lib/wait-until-sync.ts` chama `gh issue view N --json body -q .body`
      // (stdout = corpo cru, nao JSON) — distinto do `--json labels,body,state,comments`
      // que `scripts/route-issue.ts` usa (stdout = JSON completo). O `-q`/`--jq`
      // real sempre anexa 1 "\n" extra (replicado aqui como no fakeGh de
      // test/wait-until-sync.test.ts).
      if (args.includes("-q") && args.includes(".body")) {
        return { status: 0, stdout: `${state.body}\n`, stderr: "" };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          labels: state.labels.map((name) => ({ name })),
          body: state.body,
          state: state.state,
          // o `gh` real sempre devolve `authorAssociation`.
          comments: state.comments.map((body) => ({ body, authorAssociation: "OWNER", createdAt: "2026-08-01T00:00:00Z" })),
        }),
        stderr: "",
      };
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const addIdx = args.indexOf("--add-label");
      if (addIdx !== -1) {
        for (const l of args[addIdx + 1].split(",")) {
          if (!state.labels.includes(l)) state.labels.push(l);
        }
      }
      const removeIdx = args.indexOf("--remove-label");
      if (removeIdx !== -1) {
        const toRemove = new Set(args[removeIdx + 1].split(","));
        state.labels = state.labels.filter((l) => !toRemove.has(l));
      }
      const bodyIdx = args.indexOf("--body");
      if (bodyIdx !== -1) state.body = args[bodyIdx + 1];
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "comment") {
      const bodyIdx = args.indexOf("--body");
      state.comments.push(args[bodyIdx + 1]);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gh args: ${args.join(" ")}`);
  };
  return { run, state, calls };
}

describe("routeIssue — fluxo feliz", () => {
  it("roteia pra develop: aplica label, comenta, valida ok", () => {
    const gh = fakeGh({ labels: ["enhancement"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 42,
      track: "develop",
      reason: "exige a maquina Windows",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.equal(result.validated, true);
    assert.equal(result.resolvedTrack, "develop");
    assert.deepEqual(result.labelsAdded, ["develop-track"]);
    assert.ok(gh.state.labels.includes("develop-track"));
    assert.equal(gh.state.comments.length, 1);
    assert.ok(gh.state.comments[0].includes("<!-- route-issue: track=develop -->"));
  });

  it("roteia pra agendada: exige --until, grava o marcador, valida ok", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 43,
      track: "agendada",
      until: "2026-09-01",
      reason: "aguardando resposta da Beehiiv",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-23T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.markerAction, "inserted");
    assert.match(gh.state.body, /aguardando-ate: 2026-09-01/);
  });

  it("--track agendada sem --until falha antes de qualquer I/O", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({ issue: 44, track: "agendada", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --until/);
    assert.equal(gh.calls.length, 0);
  });

  it("--until com track diferente de agendada falha antes de qualquer I/O", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 45,
      track: "develop",
      until: "2026-09-01",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /aceito com --track agendada/);
    assert.equal(gh.calls.length, 0);
  });

  it("roteando pra develop depois de agendada remove o marcador aguardando-ate", () => {
    const gh = fakeGh({
      labels: [],
      body: "<!-- aguardando-ate: 2026-12-01 -->\n\nAlgum texto.",
      state: "OPEN",
      comments: [],
    });
    const result = routeIssue({
      issue: 46,
      track: "develop",
      reason: "editor destravou ao vivo",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-23T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.markerAction, "removed");
    assert.doesNotMatch(gh.state.body, /aguardando-ate/);
  });

  it("dedup: rodar o mesmo veredito+razao duas vezes nao duplica o comentario", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const opts = {
      issue: 47,
      track: "bloqueada" as RouteTrack,
      reason: "aguardando conta Beehiiv Scale",
      cwd: "/tmp",
      ghRun: gh.run,
    };
    const first = routeIssue(opts);
    const second = routeIssue(opts);
    assert.equal(first.commentAction, "posted");
    assert.equal(second.commentAction, "deduped");
    assert.equal(gh.state.comments.length, 1);
  });

  it("#16204: --motivo dependencia sem --depends-on nem marcador no corpo é recusado sem escrita", () => {
    const opts = { issue: 49, track: "bloqueada" as RouteTrack, motivo: "dependencia" as const, reason: "espera a outra", cwd: "/tmp" };
    const without = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const refused = routeIssue({ ...opts, ghRun: without.run });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /depends-on/);
    assert.ok(!without.calls.some((c) => c[1] === "edit" || c[1] === "comment"));
    const withMarker = fakeGh({ labels: [], body: "<!-- depends-on: #5 -->", state: "OPEN", comments: [] });
    assert.equal(routeIssue({ ...opts, ghRun: withMarker.run }).ok, true);
  });

  it("#16204: rota A, B, A com o mesmo motivo termina com o marcador em A", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const go = (track: RouteTrack, reason: string) =>
      routeIssue({ issue: 48, track, reason, triagedAt: "2026-12-23T11:00:00Z", cwd: "/tmp", ghRun: gh.run, now: new Date("2026-12-23T12:00:00Z") });
    assert.equal(go("overnight", "mecânico").commentAction, "posted");
    const b = go("develop", "precisa do editor");
    assert.equal(b.commentAction, "posted", b.error);
    assert.equal(go("overnight", "mecânico").commentAction, "posted");
    assert.equal(parseRouteIssueMarkerAtStart(gh.state.comments.at(-1) ?? ""), "overnight");
    // Comentário sem marcador no fim da thread não reabre o dedup.
    gh.state.comments.push("nota solta");
    assert.equal(go("overnight", "mecânico").commentAction, "deduped");
  });
});

describe("routeIssue --motivo #6197 item 2", () => {
  it("--track bloqueada --motivo conta-de-terceiro adiciona external-blocker (nao bloqueio-execucao)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 53,
      track: "bloqueada",
      motivo: "conta-de-terceiro",
      reason: "API da Beehiiv responde 403",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.labelsAdded, ["external-blocker"]);
    assert.ok(gh.state.labels.includes("external-blocker"));
    assert.ok(!gh.state.labels.includes("bloqueio-execucao"));
  });

  it("--track agendada --motivo epica agora falha no dry-run pre-escrita, sem tocar a issue (#6201 + #8230)", () => {
    // Antes do #6201, `epic-guarda-chuva` classificava `fora-de-rodada`
    // (checado bem depois de `agendada`), entao esta combinacao produzia
    // "agendada" de verdade. Com `epica` promovida a track proprio e
    // checada logo no topo da precedencia (2o passo, antes de
    // bloqueada/agendada), a label sozinha ja classifica "epica" — um
    // conflito de precedencia detectavel ANTES de qualquer escrita.
    //
    // Ate o #8230, `routeIssue` so detectava isso DEPOIS de ja ter escrito a
    // label + comentario (Passo 4, validacao pos-escrita) — deixando a
    // issue com `epic-guarda-chuva` aplicada e um comentario "Roteado para
    // agendada" que contradizia o track mecanico real (exatamente o
    // "marcador enganoso" que o #8230 corrigiu). Agora o dry-run pre-escrita
    // recusa ANTES de qualquer `gh issue edit`/`gh issue comment`: nenhuma
    // label e adicionada, nenhum comentario e postado. Quem quer "epica com
    // data" usa --track epica direto (sem --until — agendada e o unico
    // track com marcador, ver docstring do modulo).
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 54,
      track: "agendada",
      until: "2026-10-01",
      motivo: "epica",
      reason: "issue e uma epica; sub-issues em andamento",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-23T00:00:00Z"),
    });
    assert.equal(result.ok, false);
    assert.equal(result.validated, false);
    assert.equal(result.resolvedTrack, "epica");
    assert.match(result.error ?? "", /dry-run pré-escrita, #8230/);
    assert.deepEqual(result.labelsAdded, []);
    assert.ok(!gh.state.labels.includes("epic-guarda-chuva"));
    assert.equal(gh.calls.length, 1, "so o fetch inicial (gh issue view) deveria ter rodado");
    assert.equal(gh.state.comments.length, 0);
  });

  it("--track epica (sem --motivo, sem --until) roteia com sucesso", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 59,
      track: "epica",
      reason: "issue e uma epica; sub-issues em andamento",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-23T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.validated, true);
    assert.equal(result.resolvedTrack, "epica");
    assert.deepEqual(result.labelsAdded, ["epic-guarda-chuva"]);
  });

  it("motivo invalido falha antes de qualquer I/O", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 55,
      track: "bloqueada",
      motivo: "nao-existe" as RouteMotivo,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /motivo desconhecido/);
    assert.equal(gh.calls.length, 0);
  });
});

describe("routeIssue — deferimento vago #6272 (not-this-week/next-month grava marcador auto-computado)", () => {
  it("--track bloqueada --motivo not-this-week grava aguardando-ate D+7 e valida como agendada", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 6272,
      track: "bloqueada",
      motivo: "not-this-week",
      reason: "revisar a estrategia de rampa antes de decidir",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-26T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.validated, true);
    // O resolvido pos-escrita e "agendada" (marcador futuro vence deferimento
    // vago na precedencia de classifyExecTrack) — comportamento esperado,
    // nao um bug de validacao (ver comentario em routeIssue, passo 4).
    assert.equal(result.resolvedTrack, "agendada");
    assert.deepEqual(result.labelsAdded, ["not-this-week"]);
    assert.ok(gh.state.labels.includes("not-this-week"));
    assert.match(gh.state.body, /<!-- aguardando-ate: 2026-09-02 -->/);
    assert.ok(gh.state.comments[0].includes("aguardando-ate: 2026-09-02"));
  });

  it("--track bloqueada --motivo next-month grava aguardando-ate D+30", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 6273,
      track: "bloqueada",
      motivo: "next-month",
      reason: "aguardando fechamento do ciclo Clarice atual",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-26T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.validated, true);
    assert.equal(result.resolvedTrack, "agendada");
    assert.deepEqual(result.labelsAdded, ["next-month"]);
    assert.match(gh.state.body, /<!-- aguardando-ate: 2026-09-25 -->/);
  });

  it("marcador auto-computado + label sobrevivem ate a data expirar (round-trip com classifyExecTrack)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    routeIssue({
      issue: 6274,
      track: "bloqueada",
      motivo: "not-this-week",
      reason: "revisar de novo na semana que vem",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-08-26T00:00:00Z"),
    });
    // Enquanto o marcador for futuro, a issue le "agendada" — visivel na
    // fila como deferimento com data, nao mais um bloqueio sem retorno.
    assert.equal(
      classifyExecTrack({ labels: gh.state.labels, body: gh.state.body, state: "OPEN", now: new Date("2026-08-30T00:00:00Z") }),
      "agendada",
    );
    // Expirado o marcador, SE a label not-this-week ainda estiver presente
    // (backlog-reconcile.ts padrao 1, #6198, e quem normalmente a remove
    // antes disso), a issue volta a "bloqueada" — nunca "overnight" so por
    // ter o marcador expirado com o deferimento vago intacto. E exatamente
    // o gap que motivou a reconciliacao diaria remover a label assim que
    // detecta o marcador coexistindo (nao esperar a expiracao) — ver padrao
    // 1 de backlog-reconcile.ts.
    assert.equal(
      classifyExecTrack({ labels: gh.state.labels, body: gh.state.body, state: "OPEN", now: new Date("2026-09-10T00:00:00Z") }),
      "bloqueada",
    );
  });

  it("bloqueada sem motivo de deferimento vago (ex: conta-de-terceiro) nao grava marcador", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 6275,
      track: "bloqueada",
      motivo: "conta-de-terceiro",
      reason: "depende de conta externa",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.equal(result.resolvedTrack, "bloqueada");
    assert.equal(gh.state.body, "");
  });
});

describe("routeIssue #6197 3b — preservacao de label de bloqueio preexistente", () => {
  it("roteia pra bloqueada preservando external-blocker (sem --motivo)", () => {
    const gh = fakeGh({ labels: ["external-blocker"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 56,
      track: "bloqueada",
      reason: "depende de conta externa",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("external-blocker"));
    assert.ok(!gh.state.labels.includes("bloqueio-execucao"));
    assert.deepEqual(result.labelsAdded, []);
    assert.equal(result.validated, true);
  });

  it("roteia pra bloqueada preservando kit-migration", () => {
    const gh = fakeGh({ labels: ["kit-migration"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 57,
      track: "bloqueada",
      reason: "migracao de kit em andamento",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("kit-migration"));
    assert.ok(!gh.state.labels.includes("bloqueio-execucao"));
  });

  it("roteia pra bloqueada sem label especifica adiciona bloqueio-execucao (default)", () => {
    const gh = fakeGh({ labels: ["enhancement"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 58,
      track: "bloqueada",
      reason: "sem label especifica ainda",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("bloqueio-execucao"));
  });
});

describe("routeIssue — validacao pos-escrita falha ruidosamente", () => {
  it("issue CLOSED: o estado nao vence o roteamento — valida pelas labels e marca issueClosed (#10976, revisa #8230)", () => {
    // Ate o #10976, `state: "CLOSED"` vencia qualquer label no dry-run
    // (#8230) e o verbo recusava sem escrever. O estado nao e algo que o
    // roteamento controla; issue fechada agora valida pelas labels.
    const gh = fakeGh({ labels: [], body: "", state: "CLOSED", comments: [] });
    const result = routeIssue({ issue: 48, track: "develop", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.validated, true);
    assert.equal(result.resolvedTrack, "develop");
    assert.equal(result.issueClosed, true);
    assert.ok(gh.state.labels.includes("develop-track"));
  });

  it("regressao #11614: --motivo sem-direcao NUNCA fecha a issue (route-issue nao muda estado)", () => {
    // Overnight 261029: a #11560 apareceu CLOSED com `sem-direcao-acionavel`
    // e `issueClosed: true`, lido como "o route-issue fechou". Quem fechou foi
    // o `Closes #11560` da PR #11597, 24 min antes. O verbo so mexe em
    // labels, marcador e comentario; `issueClosed` reflete o estado ANTERIOR.
    const gh = fakeGh({ labels: ["bug", "P3"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 11560,
      track: "fora-de-rodada",
      motivo: "sem-direcao",
      reason: "sem-direcao-acionavel (#5968)",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.resolvedTrack, "fora-de-rodada");
    assert.equal("issueClosed" in result, false);
    assert.equal(gh.state.state, "OPEN");
    assert.ok(gh.state.labels.includes("sem-direcao-acionavel"));
    const stateChanging = gh.calls.filter(
      (a) => a[0] === "issue" && (a[1] === "close" || a[1] === "reopen" || a.includes("--state")),
    );
    assert.deepEqual(stateChanging, [], "route-issue nao pode fechar nem reabrir issue");
  });

  it("issue OPEN nao carrega issueClosed no resultado (#10976)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({ issue: 52, track: "develop", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, true);
    assert.equal("issueClosed" in result, false);
  });

  it("regressao #10976: issue CLOSED com windows+develop-track roteada pra overnight remove as labels e valida", () => {
    // Cenario real do gate de saida do Develop (#6271): issues #10904/#10915/
    // #10916 ja fechadas, `route-issue --track overnight` devolvia
    // validated:false / fora-de-rodada e nao removia nada.
    const gh = fakeGh({ labels: ["bug", "P3", "windows", "develop-track"], body: "", state: "CLOSED", comments: [] });
    const result = routeIssue({
      issue: 10904,
      track: "overnight",
      reason: "terminada no develop",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.validated, true);
    assert.equal(result.resolvedTrack, "overnight");
    assert.equal(result.issueClosed, true);
    assert.deepEqual([...result.labelsRemoved].sort(), ["develop-track", "windows"]);
    assert.ok(!gh.state.labels.includes("windows"));
    assert.ok(!gh.state.labels.includes("develop-track"));
    assert.ok(gh.state.labels.includes("bug") && gh.state.labels.includes("P3"));
  });

  it("issue CLOSED ainda recusa no dry-run quando uma LABEL de precedencia maior venceria (#10976 nao abre brecha no #8230)", () => {
    const gh = fakeGh({ labels: ["alarm"], body: "", state: "CLOSED", comments: [] });
    const result = routeIssue({ issue: 53, track: "overnight", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, false);
    assert.equal(result.validated, false);
    assert.match(result.error ?? "", /dry-run pré-escrita, #8230/);
    assert.equal(gh.calls.length, 1, "so o fetch inicial (gh issue view) deveria ter rodado");
  });

  it("label 'alarm' sobrevive ao roteamento e o conflito de precedencia falha RUIDOSAMENTE (#6223)", () => {
    // #6223 reverteu o comportamento do #6197 (3a): `alarm` e PROVENIENCIA,
    // nao veredito — `route-issue` nunca a apaga. Consequencia deliberada:
    // `alarm` vence `overnight` na precedencia de `classifyExecTrack`, entao
    // pedir `--track overnight` numa issue de alarme e um conflito real, e a
    // validacao pos-escrita tem que gritar em vez de silenciar apagando a
    // label. Rotear pra `fora-de-rodada` e o caminho correto nesse caso.
    const gh = fakeGh({ labels: ["alarm"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 49,
      track: "overnight",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.validated, false);
    assert.equal(result.resolvedTrack, "fora-de-rodada");
    // a proveniencia continua na issue — e esse o ponto do #6223
    assert.ok(gh.state.labels.includes("alarm"));
  });

  it("'decisao-registrada' sozinha tem o MESMO conflito de precedencia que 'alarm' (#6223)", () => {
    // Simetria: `decisao-registrada` esta no mesmo degrau de precedencia que
    // `alarm` em RESOLVED_BY_PROSE_LABELS. Sem este caso, a unica prova de que
    // o conflito e' da FAMILIA de proveniencia — e nao uma peculiaridade do
    // `alarm` — ficava so no nivel puro do plano, onde `alarm-evento` mascara
    // o efeito (vence a precedencia e devolve `overnight`).
    const gh = fakeGh({ labels: ["decisao-registrada"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 52,
      track: "overnight",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.resolvedTrack, "fora-de-rodada");
    assert.ok(gh.state.labels.includes("decisao-registrada"));
  });

  it("#9229 — 'decisao-registrada' + --motivo triada: dry-run aceita e a issue fica overnight", () => {
    // Briefing do overnight (passo 5): decisão que destrava código. Sem o
    // `--motivo triada` o caso acima (recusa do dry-run #8230) é o sintoma
    // reproduzido em #9217/#4469/#8990.
    const gh = fakeGh({ labels: ["decisao-registrada", "trade-off-real"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 53,
      track: "overnight",
      motivo: "triada",
      reason: "decidido no briefing",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.equal(classifyExecTrack({ labels: gh.state.labels, body: gh.state.body, state: "OPEN" }), "overnight");
    assert.ok(gh.state.labels.includes("decisao-registrada"));
    assert.ok(gh.state.labels.includes("triada-overnight"));
    assert.ok(!gh.state.labels.includes("trade-off-real"));
  });

  it("a mesma issue de alarme roteada pra 'fora-de-rodada' valida ok e mantem a proveniencia (#6223)", () => {
    // #15632: sem --motivo, issue de alarme so engaveta (on-hold) com --force.
    const gh = fakeGh({ labels: ["alarm"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 49,
      track: "fora-de-rodada",
      force: true,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.equal(result.validated, true);
    assert.ok(gh.state.labels.includes("alarm"));
  });
});

describe("routeIssue — falhas de gh (fail-soft explicito, nunca silencioso)", () => {
  it("gh issue view falhando na leitura inicial devolve ok:false sem tentar editar", () => {
    const run: GhRunFn = (args) => {
      if (args[0] === "issue" && args[1] === "view") return { status: 1, stdout: "", stderr: "gh: not authenticated" };
      throw new Error(`nao devia chamar: ${args.join(" ")}`);
    };
    const result = routeIssue({ issue: 50, track: "develop", cwd: "/tmp", ghRun: run });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /not authenticated/);
  });

  it("gh issue comment falhando reporta commentAction 'failed' sem reverter labels ja escritas", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const run: GhRunFn = (args, cwd) => {
      if (args[0] === "issue" && args[1] === "comment") return { status: 1, stdout: "", stderr: "gh: rate limited" };
      return gh.run(args, cwd);
    };
    const result = routeIssue({ issue: 51, track: "develop", cwd: "/tmp", ghRun: run });
    assert.equal(result.ok, false);
    assert.equal(result.commentAction, "failed");
    assert.equal(result.labelsAdded.length, 1);
    assert.ok(gh.state.labels.includes("develop-track"));
  });
});

describe("planRouteLabels — 5 labels #6197 (3a) em ROUTABLE_LABELS", () => {
  const newLabels = ["epic-guarda-chuva", "decisao-registrada", "alarm", "alarm-evento", "sem-direcao-acionavel"];
  for (const label of newLabels) {
    it(`"${label}" esta em ROUTABLE_LABELS`, () => {
      assert.ok(ROUTABLE_LABELS.includes(label), `${label} deveria estar em ROUTABLE_LABELS`);
    });
  }

  it("rotear pra overnight remove as 2 de veredito e preserva as 3 de proveniencia (#6223)", () => {
    const plan = planRouteLabels("overnight");
    const next = applyRouteLabelPlan(newLabels, plan);
    // #16116: `alarm-acao` também é proveniência, mas não faz parte deste lote de 5.
    assert.deepEqual(new Set(next), new Set(PROVENIENCE_LABELS.filter((l) => newLabels.includes(l))));
    // as 2 de veredito puro somem
    assert.ok(!next.includes("epic-guarda-chuva"));
    assert.ok(!next.includes("sem-direcao-acionavel"));
  });

  it("rotear pra develop preserva as 3 de proveniencia e adiciona develop-track (#6223)", () => {
    const plan = planRouteLabels("develop");
    const next = applyRouteLabelPlan(newLabels, plan);
    assert.deepEqual(
      new Set(next),
      new Set([...PROVENIENCE_LABELS.filter((l) => newLabels.includes(l)), "develop-track"]),
    );
  });
});

describe("labelsForNewIssue / routeIssueForCreate — declarar track na criação (#6205)", () => {
  it("labelsForNewIssue é o mesmo .add de planRouteLabels, sem I/O", () => {
    for (const track of ROUTE_TRACKS) {
      assert.deepEqual(labelsForNewIssue(track), planRouteLabels(track).add);
    }
  });

  it("labelsForNewIssue com --motivo aplica a label específica", () => {
    assert.deepEqual(labelsForNewIssue("bloqueada", "conta-de-terceiro"), ["external-blocker"]);
  });

  it("routeIssueForCreate: track sem label especial (overnight) → labels vazio, body intocado", () => {
    const result = routeIssueForCreate({ track: "overnight", body: "corpo original" });
    assert.deepEqual(result, { ok: true, labels: [], body: "corpo original" });
  });

  it("routeIssueForCreate: bloqueada + motivo → external-blocker, body vazio quando omitido", () => {
    const result = routeIssueForCreate({ track: "bloqueada", motivo: "conta-de-terceiro" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.labels, ["external-blocker"]);
    assert.equal(result.body, "");
  });

  it("routeIssueForCreate: agendada sem --until falha (mesmo contrato de routeIssue)", () => {
    const result = routeIssueForCreate({ track: "agendada" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --until/);
  });

  it("routeIssueForCreate: track != agendada COM --until falha", () => {
    const result = routeIssueForCreate({ track: "develop", until: "2026-09-01" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /só é aceito com --track agendada/);
  });

  it("routeIssueForCreate: agendada + --until insere o marcador no topo do corpo", () => {
    const result = routeIssueForCreate({ track: "agendada", until: "2026-09-01", body: "corpo original" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.labels, []);
    assert.equal(result.body, "<!-- aguardando-ate: 2026-09-01 -->\n\ncorpo original");
  });

  it("routeIssueForCreate: agendada sem body → marcador sozinho", () => {
    const result = routeIssueForCreate({ track: "agendada", until: "2026-09-01" });
    assert.equal(result.ok, true);
    assert.equal(result.body, "<!-- aguardando-ate: 2026-09-01 -->\n");
  });

  it("round-trip: labels de routeIssueForCreate produzem o track pedido em classifyExecTrack (não-agendada)", () => {
    for (const track of ROUTE_TRACKS) {
      if (track === "agendada") continue; // agendada depende do marcador no body, coberto abaixo
      const result = routeIssueForCreate({ track });
      assert.equal(result.ok, true);
      const resolved = classifyExecTrack({ labels: result.labels as string[], body: result.body, state: "OPEN" });
      assert.equal(resolved, track, `--for-create --track ${track} produziu labels que classificam "${resolved}"`);
    }
  });

  it("round-trip: agendada com marcador futuro classifica agendada", () => {
    const result = routeIssueForCreate({ track: "agendada", until: "2099-01-01" });
    assert.equal(result.ok, true);
    const resolved = classifyExecTrack({ labels: result.labels as string[], body: result.body, state: "OPEN" });
    assert.equal(resolved, "agendada");
  });
});

// ─── formatRouteIssueMarker / parseRouteIssueMarker (#6283) ────────────────

describe("formatRouteIssueMarker / parseRouteIssueMarker — round-trip", () => {
  it("round-trip para todo ROUTE_TRACKS", () => {
    for (const track of ROUTE_TRACKS) {
      const marker = formatRouteIssueMarker(track);
      assert.equal(parseRouteIssueMarker(marker), track);
      assert.equal(parseRouteIssueMarker(`texto antes\n${marker}\ntexto depois`), track);
    }
  });

  it("buildCommentBody real de routeIssue produz um marcador parseável (regressão de duplicação de literal)", () => {
    // routeIssue (scripts/route-issue.ts) grava o comentário via
    // buildCommentBody, que desde #6283 reusa formatRouteIssueMarker em vez
    // de duplicar o literal `<!-- route-issue: track=X -->` — este teste
    // trava que os dois lados (quem grava, quem lê) continuam falando o
    // mesmo formato.
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    routeIssue({ issue: 1, track: "develop", reason: "teste", cwd: "/tmp", ghRun: gh.run });
    const posted = gh.state.comments[0];
    assert.ok(posted, "esperava um comentário postado");
    assert.equal(parseRouteIssueMarker(posted), "develop");
  });

  it("body sem marcador devolve null", () => {
    assert.equal(parseRouteIssueMarker("comentário comum, sem marcador nenhum"), null);
  });

  it("marcador com track desconhecido (fora de ROUTE_TRACKS) devolve null", () => {
    assert.equal(
      parseRouteIssueMarker("<!-- route-issue: track=track-que-nao-existe -->"),
      null,
    );
  });

  it("marcador sem sufixo de fechamento devolve null (tolerante, não lança)", () => {
    assert.equal(parseRouteIssueMarker("<!-- route-issue: track=develop sem fechar"), null);
  });
});

// ─── parseRouteIssueMarkerAtStart (#6301 finding 2) ─────────────────────────

describe("parseRouteIssueMarkerAtStart — só reconhece o marcador na abertura do corpo", () => {
  it("marcador na abertura (sem nada antes) é reconhecido, igual ao genérico", () => {
    for (const track of ROUTE_TRACKS) {
      const marker = formatRouteIssueMarker(track);
      assert.equal(parseRouteIssueMarkerAtStart(marker), track);
    }
  });

  it("marcador citado no MEIO da prosa (não gravado por buildCommentBody) devolve null", () => {
    const marker = formatRouteIssueMarker("develop");
    assert.equal(parseRouteIssueMarkerAtStart(`texto antes\n${marker}\ntexto depois`), null);
    // O genérico, ao contrário, reconhece em qualquer posição — é a
    // distinção que motiva a variante AtStart existir.
    assert.equal(parseRouteIssueMarker(`texto antes\n${marker}\ntexto depois`), "develop");
  });

  it("espaço em branco antes do marcador é tolerado (ainda conta como abertura)", () => {
    const marker = formatRouteIssueMarker("bloqueada");
    assert.equal(parseRouteIssueMarkerAtStart(`  \n${marker}`), "bloqueada");
  });

  it("buildCommentBody real de routeIssue produz um marcador que AtStart reconhece", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    routeIssue({ issue: 2, track: "develop", reason: "teste", cwd: "/tmp", ghRun: gh.run });
    const posted = gh.state.comments[0];
    assert.ok(posted, "esperava um comentário postado");
    assert.equal(parseRouteIssueMarkerAtStart(posted), "develop");
  });

  it("body sem marcador devolve null", () => {
    assert.equal(parseRouteIssueMarkerAtStart("comentário comum, sem marcador nenhum"), null);
  });

  it("marcador com track desconhecido devolve null, mesmo na abertura", () => {
    assert.equal(
      parseRouteIssueMarkerAtStart("<!-- route-issue: track=track-que-nao-existe -->"),
      null,
    );
  });
});

// ─── #7270 — bloqueada exige reason + embute marcador bloqueio-execucao ────

describe("routeIssue — #7270: --track bloqueada exige --reason e grava condicao", () => {
  it("sem --reason falha antes de qualquer I/O", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({ issue: 7270, track: "bloqueada", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --reason/);
    assert.equal(gh.calls.length, 0);
  });

  it("--reason só espaço em branco falha (mesmo tratamento de ausente)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({ issue: 7271, track: "bloqueada", reason: "   ", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --reason/);
  });

  it("sem --depends-on grava condicao externo com a descricao = reason", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7272,
      track: "bloqueada",
      reason: "conta Beehiiv presa no plano Launch",
      sessao: "overnight",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-09-03T10:00:00Z"),
    });
    assert.equal(result.ok, true);
    const block = latestExecutionBlockFor(gh.state.comments);
    assert.ok(block, "esperava um ExecutionBlock gravado");
    assert.equal(block?.motivo, "conta Beehiiv presa no plano Launch");
    assert.equal(block?.sessao, "overnight");
    assert.deepEqual(block?.condicao, { tipo: "externo", descricao: "conta Beehiiv presa no plano Launch" });
  });

  it("--sessao omitido default para overnight (metadado informativo)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    routeIssue({ issue: 7273, track: "bloqueada", reason: "x", cwd: "/tmp", ghRun: gh.run });
    const block = latestExecutionBlockFor(gh.state.comments);
    assert.equal(block?.sessao, "overnight");
  });

  it("--depends-on sem o marcador depends-on: no corpo falha, nao escreve nada", () => {
    const gh = fakeGh({ labels: [], body: "corpo sem marcador nenhum", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7274,
      track: "bloqueada",
      reason: "aguardando #6798 fechar",
      dependsOn: 6798,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /depends-on 6798 exige o marcador/);
    assert.deepEqual(gh.state.labels, []);
    assert.deepEqual(gh.state.comments, []);
  });

  it("--depends-on com o marcador presente grava condicao depends_on e label dependencia-aberta", () => {
    const gh = fakeGh({
      labels: [],
      body: "<!-- depends-on: #6798 -->\n\nResto do corpo.",
      state: "OPEN",
      comments: [],
    });
    const result = routeIssue({
      issue: 7275,
      track: "bloqueada",
      reason: "aguardando #6798 fechar",
      dependsOn: 6798,
      sessao: "continuo",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("dependencia-aberta"));
    assert.ok(!gh.state.labels.includes("bloqueio-execucao"));
    const block = latestExecutionBlockFor(gh.state.comments);
    assert.deepEqual(block?.condicao, { tipo: "depends_on", issue: 6798 });
    assert.equal(block?.sessao, "continuo");
  });

  it("--depends-on com --track diferente de bloqueada falha antes de qualquer I/O", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7276,
      track: "develop",
      reason: "x",
      dependsOn: 1,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /--depends-on só é aceito com --track bloqueada/);
    assert.equal(gh.calls.length, 0);
  });

  it("--motivo explicito sobrepoe o auto-derivado de --depends-on", () => {
    const gh = fakeGh({
      labels: [],
      body: "<!-- depends-on: #99 -->",
      state: "OPEN",
      comments: [],
    });
    const result = routeIssue({
      issue: 7277,
      track: "bloqueada",
      reason: "x",
      dependsOn: 99,
      motivo: "conta-de-terceiro",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("external-blocker"));
    assert.ok(!gh.state.labels.includes("dependencia-aberta"));
  });
});

// ─── #7288 Parte A — agendada exige reason + recusa padrao de nao-data ─────

describe("routeIssue — #7288: --track agendada exige --reason e recusa padrao nao-data", () => {
  it("sem --reason falha (depois do check de --until, antes de qualquer I/O)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7288,
      track: "agendada",
      until: "2026-09-10",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --reason/);
    assert.equal(gh.calls.length, 0);
  });

  it("#7316 review (pr-test-analyzer) — --force NAO dispensa --reason vazio: continua falhando com a mesma mensagem", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 72881,
      track: "agendada",
      until: "2026-09-10",
      force: true,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --reason/);
    assert.equal(gh.calls.length, 0, "reason vazio deve falhar ANTES de qualquer I/O, mesmo com --force");
  });

  it("#7316 review — --force NAO dispensa --reason so espaco em branco", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 72882,
      track: "agendada",
      until: "2026-09-10",
      reason: "   ",
      force: true,
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exige --reason/);
    assert.equal(gh.calls.length, 0);
  });

  it("razao que cita outra issue (#N) e recusada nomeando depends-on", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7289,
      track: "agendada",
      until: "2026-09-10",
      reason: "segurar até o #6716 fechar",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /depends-on/);
    assert.equal(gh.calls.length, 0);
  });

  it("razao de escopo e recusada nomeando fatiar", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7290,
      track: "agendada",
      until: "2026-09-10",
      reason: "fatia própria, grande demais pra esta rodada",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /gh issue create/);
  });

  it("--force sobrepoe a recusa de padrao (mas nao dispensa --reason)", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7291,
      track: "agendada",
      until: "2026-09-10",
      reason: "segurar até o #6716 fechar — falso positivo, é data real mesmo",
      force: true,
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-09-03T00:00:00Z"),
    });
    assert.equal(result.ok, true);
    assert.match(gh.state.body, /aguardando-ate: 2026-09-10/);
  });

  it("razao que descreve so o evento/data legitima passa sem --force", () => {
    const gh = fakeGh({ labels: [], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7292,
      track: "agendada",
      until: "2026-09-10",
      reason: "aguardando resposta da Beehiiv sobre o plano Scale",
      cwd: "/tmp",
      ghRun: gh.run,
      now: new Date("2026-09-03T00:00:00Z"),
    });
    assert.equal(result.ok, true);
  });
});

// ─── #7316 review (P1) — dependencia-aberta precisa sair do ROUTABLE_LABELS
// como qualquer outra label de bloqueio, senão fica presa em bloqueada pra
// sempre depois de aplicada (o EXATO defeito que esta PR corrige,
// reproduzido dentro da própria correção — achado do code-reviewer). ────

describe("routeIssue — #7316 P1: dependencia-aberta sai do conjunto ROUTABLE_LABELS igual às outras labels de bloqueio", () => {
  it("issue com dependencia-aberta roteada pra develop perde a label (nao fica presa em bloqueada)", () => {
    const gh = fakeGh({
      labels: ["dependencia-aberta"],
      body: "<!-- depends-on: #99 -->",
      state: "OPEN",
      comments: [],
    });
    const result = routeIssue({
      issue: 7300,
      track: "develop",
      reason: "editor destravou ao vivo, nao depende mais de #99",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.equal(result.resolvedTrack, "develop");
    assert.ok(!gh.state.labels.includes("dependencia-aberta"), "dependencia-aberta deveria ter sido removida");
    assert.ok(gh.state.labels.includes("develop-track"));
  });

  it("issue com dependencia-aberta roteada pra overnight perde a label", () => {
    const gh = fakeGh({ labels: ["dependencia-aberta"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({ issue: 7301, track: "overnight", cwd: "/tmp", ghRun: gh.run });
    assert.equal(result.ok, true);
    assert.equal(result.resolvedTrack, "overnight");
    assert.ok(!gh.state.labels.includes("dependencia-aberta"));
  });

  it("roteando pra bloqueada sem --motivo preserva dependencia-aberta (3b), nao substitui por bloqueio-execucao", () => {
    const gh = fakeGh({ labels: ["dependencia-aberta"], body: "", state: "OPEN", comments: [] });
    const result = routeIssue({
      issue: 7302,
      track: "bloqueada",
      reason: "ainda depende de outra issue",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, true);
    assert.ok(gh.state.labels.includes("dependencia-aberta"));
    assert.ok(!gh.state.labels.includes("bloqueio-execucao"));
  });
});

describe("#7694 — triada-overnight é roteável nos dois sentidos", () => {
  it("--motivo triada aplica a label e o round-trip devolve overnight", () => {
    const plan = planRouteLabels("overnight", "triada" as RouteMotivo);
    assert.deepEqual(plan.add, ["triada-overnight"]);
    const resolved = classifyExecTrackWithRule({
      labels: applyRouteLabelPlan([], plan),
      body: "",
      state: "OPEN",
    });
    assert.equal(resolved.track, "overnight");
    assert.equal(resolved.matched, "label:triada-overnight");
  });

  it("issue triada e depois bloqueada PERDE a label — não carrega 'já conferi' obsoleto (#7316)", () => {
    const plan = planRouteLabels("bloqueada", "conta-de-terceiro" as RouteMotivo);
    assert.ok(
      plan.remove.includes("triada-overnight"),
      "triada-overnight precisa estar em ROUTABLE_LABELS pra entrar no conjunto remove",
    );
    const nextLabels = applyRouteLabelPlan(["triada-overnight"], plan);
    assert.equal(nextLabels.includes("triada-overnight"), false);
    assert.equal(classifyExecTrack({ labels: nextLabels, body: "", state: "OPEN" }), "bloqueada");
  });
});
