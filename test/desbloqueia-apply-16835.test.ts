/**
 * test/desbloqueia-apply-16835.test.ts (#16835) — gravação e roteamento em
 * lote do `/diaria-desbloqueia`. `gh` é um GitHub em memória; relógio,
 * registro de sessões e lifecycle injetados. Sem rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyPlan, ghTimeoutMs, main, parsePlan, type ApplyItem, type ApplyOptions } from "../scripts/desbloqueia-apply.ts";
import { GH_SPAWN_TIMEOUT_MS } from "../scripts/lib/shared/gh-run.ts";
import { latestDecisionFor, parseDecisionMarkers } from "../scripts/lib/issue-decisions.ts";
import { formatClaimComment } from "../scripts/lib/github-claim-marker.ts";
import type { ClaimRegistryPort, GhRunFn } from "../scripts/route-issue.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const REPO = "vjpixel/diaria-studio";
const NOW = new Date("2026-12-24T20:00:00Z");

interface Comment {
  body: string;
  createdAt: string;
  authorAssociation: string;
  author: string;
}
interface Issue {
  state: string;
  labels: string[];
  body: string;
  comments: Comment[];
}

const comment = (body: string, createdAt = "2026-12-20T10:00:00Z", authorAssociation = "OWNER"): Comment => ({
  body,
  createdAt,
  authorAssociation,
  author: "editor",
});

function world(issues: Record<number, Partial<Issue>>) {
  const data = new Map<number, Issue>(
    Object.entries(issues).map(([n, i]) => [Number(n), { state: "open", labels: [], body: "corpo", comments: [], ...i }]),
  );
  const writes: string[] = [];
  const hooks: { failEdit?: number; afterComment?: (n: number) => void } = {};
  let tick = 0;
  const ok = (stdout = ""): GhSpawnResult => ({ status: 0, stdout, stderr: "" });
  const ghRun: GhRunFn = (args) => {
    if (args[0] === "api") {
      const path = args.find((a) => a.startsWith("repos/"))!;
      const n = Number(/issues\/(\d+)/.exec(path)![1]);
      const issue = data.get(n)!;
      if (path.includes("/comments")) return ok(issue.comments.map((c) => JSON.stringify(c)).join("\n"));
      return ok(JSON.stringify({ number: n, state: issue.state, body: issue.body, labels: issue.labels }));
    }
    const n = Number(args[2]);
    const issue = data.get(n)!;
    const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
    if (args[1] === "view") {
      return ok(
        JSON.stringify({
          state: issue.state.toUpperCase(),
          body: issue.body,
          labels: issue.labels.map((name) => ({ name })),
          comments: issue.comments,
        }),
      );
    }
    if (args[1] === "edit") {
      if (hooks.failEdit === n) return { status: 1, stdout: "", stderr: "HTTP 502" };
      const remove = (value("--remove-label") ?? "").split(",");
      issue.labels = [...issue.labels.filter((l) => !remove.includes(l)), ...(value("--add-label")?.split(",") ?? [])];
      const body = value("--body");
      if (body !== undefined) issue.body = body;
      writes.push(`edit #${n}`);
      return ok();
    }
    assert.equal(args[1], "comment");
    issue.comments.push(comment(value("--body")!, new Date(NOW.getTime() + ++tick * 1000).toISOString()));
    writes.push(`comment #${n}`);
    hooks.afterComment?.(n);
    return ok();
  };
  return { data, writes, hooks, ghRun };
}

const dir = () => mkdtempSync(join(tmpdir(), "desbloqueia-apply-"));

/** Grava o threadFile como o `--dump-threads` faria, com a thread de agora. */
function dump(w: ReturnType<typeof world>, n: number): string {
  const path = join(dir(), `${n}.json`);
  writeFileSync(path, JSON.stringify({ ref: `${REPO}#${n}`, comments: w.data.get(n)!.comments }));
  return path;
}

const item = (w: ReturnType<typeof world>, n: number, extra: Partial<ApplyItem> = {}): ApplyItem => ({
  ref: `${REPO}#${n}`,
  action: "decisao",
  threadFile: dump(w, n),
  pergunta: "manter o box?",
  resposta: "sim",
  track: "overnight",
  reason: "decisão do editor de 24/12 registrada",
  ...extra,
});

const noRegistry: ClaimRegistryPort = { localTag: "t", holders: () => [], unclaim: () => ({ ok: true, reason: "" }) };

function run(w: ReturnType<typeof world>, itens: ApplyItem[], extra: Partial<ApplyOptions> = {}) {
  return applyPlan({
    plan: { plano: "rodada-1", itens },
    cwd: dir(),
    ghRun: w.ghRun,
    now: () => NOW,
    claimRegistry: noRegistry,
    endedSessions: () => new Map(),
    sessionId: "minha",
    ...extra,
  });
}

const bodies = (w: ReturnType<typeof world>, n: number) => w.data.get(n)!.comments.map((c) => c.body);
const decisions = (w: ReturnType<typeof world>, n: number) => parseDecisionMarkers(bodies(w, n));

describe("#16835 — desbloqueia-apply", () => {
  it("grava a decisão e depois roteia", () => {
    const w = world({ 1: { comments: [comment("contexto")] } });
    const { results } = run(w, [item(w, 1)]);
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.equal(latestDecisionFor(bodies(w, 1))?.resposta, "sim");
    assert.match(bodies(w, 1)[2], /^<!-- route-issue: track=overnight -->\n<!-- route-origem: desbloqueia -->/);
  });

  it("renovação em agendada roteia antes de comentar a decisão", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1, { track: "agendada", until: "2027-01-15", reason: "reavaliar em janeiro" })]);
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.match(bodies(w, 1)[0], /^<!-- route-issue: track=agendada/);
    assert.equal(parseDecisionMarkers([bodies(w, 1)[1]]).length, 1);
  });

  it("adiamento e comentario não roteiam sem track", () => {
    const w = world({ 1: {}, 2: {} });
    run(w, [
      { ref: `${REPO}#1`, action: "adiamento", threadFile: dump(w, 1), acao: "colar a chave" },
      { ref: `${REPO}#2`, action: "comentario", threadFile: dump(w, 2), texto: "Revisado por /diaria-desbloqueia: nada a perguntar." },
    ]);
    assert.deepEqual(w.writes, ["comment #1", "comment #2"]);
    assert.match(bodies(w, 1)[0], /^<!-- acao-adiada: /);
    assert.match(bodies(w, 2)[0], /^Revisado por \/diaria-desbloqueia/);
  });

  it("--dry-run não escreve nada nem registra estado", () => {
    const w = world({ 1: {} });
    const { results, state } = run(w, [item(w, 1)], { dryRun: true });
    assert.equal(results[0].status, "simulado");
    assert.match(results[0].detail, /comentar \(decisao\), depois rotear para overnight/);
    assert.deepEqual(w.writes, []);
    assert.deepEqual(state.itens, {});
  });

  it("retoma só o que falhou, sem comentar duas vezes", () => {
    const w = world({ 1: {}, 2: { labels: ["develop-track"] } });
    const itens = [item(w, 1), item(w, 2)];
    w.hooks.failEdit = 2;
    const first = run(w, itens);
    assert.deepEqual(first.results.map((r) => r.status), ["ok", "falhou"]);
    assert.match(first.results[1].detail, /comentado; roteamento falhou/);

    w.hooks.failEdit = undefined;
    w.writes.length = 0;
    const second = run(w, itens, { state: first.state });
    assert.deepEqual(second.results.map((r) => r.status), ["ja-aplicado", "ok"], second.results[1].detail);
    assert.ok(w.writes.every((x) => x.endsWith("#2")), w.writes.join());
    assert.equal(decisions(w, 2).length, 1);
  });

  it("sem o arquivo de estado, o marcador do plano evita o comentário repetido", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    run(w, itens);
    const again = run(w, itens);
    assert.equal(again.results[0].status, "ok", again.results[0].detail);
    assert.equal(decisions(w, 1).length, 1);
    assert.equal(bodies(w, 1).filter((b) => b.startsWith("<!-- route-issue")).length, 1);
  });

  it("pula issue fechada, reivindicada (GitHub ou registro) e com comentário novo", () => {
    const at = "2026-12-24T19:00:00Z";
    const w = world({ 1: { state: "closed" }, 2: {}, 3: { comments: [comment("lido")] }, 4: {} });
    const itens = [1, 2, 3, 4].map((n) => item(w, n));
    w.data.get(2)!.comments.push(comment(formatClaimComment({ kind: "develop", sessionId: "outra", host: "zen", at }), at));
    // Mesma contagem de comentários, outro comentário.
    w.data.get(3)!.comments = [comment("outro", "2026-12-24T19:30:00Z")];
    const registry: ClaimRegistryPort = {
      ...noRegistry,
      holders: (t) => (t === 4 ? [{ kind: "overnight", sessionId: "outra", machineTag: "300" }] : []),
    };
    const { results } = run(w, itens, { claimRegistry: registry });
    assert.deepEqual(results.map((r) => r.status), ["nao-gravada", "gravada-sem-rota", "nao-gravada", "gravada-sem-rota"]);
    assert.match(results[0].detail, /decisão não gravada: issue fechada/);
    assert.match(results[1].detail, /reivindicada por outra sessão \(develop em zen/);
    assert.match(results[2].detail, /comentário novo/);
    assert.match(results[3].detail, /no registro/);
    assert.deepEqual(results.map((r) => r.decisaoForaDaIssue ?? false), [true, false, true, false]);
    // Só o registro da decisão nas reivindicadas; nenhuma rota.
    assert.deepEqual(w.writes, ["comment #2", "comment #4"]);
  });

  it("claim da própria sessão e comentário de autor sem vínculo não barram", () => {
    const at = "2026-12-24T19:00:00Z";
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    w.data.get(1)!.comments.push(
      comment(formatClaimComment({ kind: "develop", sessionId: "minha", host: "zen", at }), at),
      comment("spam", at, "NONE"),
    );
    assert.equal(run(w, itens).results[0].status, "ok");
  });

  it("comentário que chega depois da decisão impede o roteamento", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    w.hooks.afterComment = () => w.data.get(1)!.comments.push(comment("espera!", "2026-12-24T20:00:30Z"));
    const { results } = run(w, itens);
    assert.equal(results[0].status, "falhou");
    assert.match(results[0].detail, /comentado; não roteada: comentário novo/);
    assert.ok(!bodies(w, 1).some((b) => b.startsWith("<!-- route-issue")));
  });

  it("decisão privada vai para data/ e a issue recebe só o ponteiro", () => {
    const w = world({ 1: {} });
    const root = dir();
    mkdirSync(join(root, "data"));
    const it1 = item(w, 1, { privado: true, pergunta: "qual o valor?", resposta: "TEOR-SIGILOSO", reason: "decisão do editor registrada" });
    const { results } = run(w, [it1], { cwd: root });
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.ok(!bodies(w, 1).join("\n").includes("TEOR-SIGILOSO"));
    assert.ok(!bodies(w, 1).join("\n").includes("qual o valor"));
    const record = join(root, "data", "decisoes-privadas", "vjpixel__diaria-studio__1.md");
    assert.match(readFileSync(record, "utf8"), /TEOR-SIGILOSO/);
    assert.ok(decisions(w, 1)[0].registro_privado);
  });

  it("sem data/, a decisão privada falha sem escrever na issue", () => {
    const w = world({ 1: {} });
    const root = dir();
    const { results } = run(w, [item(w, 1, { privado: true })], { cwd: root });
    assert.equal(results[0].status, "falhou");
    assert.deepEqual(w.writes, []);
    assert.ok(!existsSync(join(root, "data")));
  });

  it("texto público com segredo não é publicado", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1, { resposta: "usar chave-muito-secreta-1234" })], {
      envSecrets: [{ name: "X_KEY", value: "chave-muito-secreta-1234" }],
    });
    assert.equal(results[0].status, "falhou");
    assert.deepEqual(w.writes, []);
  });

  it("conteúdo alterado depois do comentário publicado falha, com ou sem estado", () => {
    for (const comEstado of [true, false]) {
      const w = world({ 1: { labels: ["develop-track"] } });
      const it1 = item(w, 1);
      w.hooks.failEdit = 1;
      const first = run(w, [it1]);
      assert.equal(first.results[0].status, "falhou");
      w.hooks.failEdit = undefined;
      w.writes.length = 0;
      const second = run(w, [{ ...it1, resposta: "não" }], comEstado ? { state: first.state } : {});
      assert.equal(second.results[0].status, "falhou");
      assert.match(second.results[0].detail, /conteúdo mudou.*outro `plano`/);
      assert.deepEqual(w.writes, []);
    }
  });

  it("decisão privada alterada depois de publicada falha, e o hash não vai à issue", () => {
    const w = world({ 1: {} });
    const root = dir();
    mkdirSync(join(root, "data"));
    const it1 = item(w, 1, { privado: true });
    run(w, [it1], { cwd: root });
    assert.ok(!bodies(w, 1)[0].includes("hash="));
    const again = run(w, [{ ...it1, resposta: "não" }], { cwd: root });
    assert.equal(again.results[0].status, "falhou");
    assert.match(again.results[0].detail, /conteúdo mudou/);
    assert.equal(run(w, [it1], { cwd: root }).results[0].status, "ok");
  });

  it("segredo em campo que só vai em base64 no marcador também barra", () => {
    const secret = "chave-muito-secreta-1234";
    const w = world({ 1: {}, 2: {}, 3: {} });
    const { results } = run(
      w,
      [
        item(w, 1, { pergunta: secret, texto: "ok" }),
        item(w, 2, { resposta: secret, texto: "ok" }),
        { ref: `${REPO}#3`, action: "adiamento", threadFile: dump(w, 3), acao: "colar", adiamentoMotivo: secret },
      ],
      { envSecrets: [{ name: "X_KEY", value: secret }] },
    );
    assert.deepEqual(results.map((r) => r.status), ["falhou", "falhou", "falhou"]);
    assert.deepEqual(w.writes, []);
  });

  it("comentado e não roteado segue falhando na retomada", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    w.hooks.afterComment = () => w.data.get(1)!.comments.push(comment("espera!", "2026-12-24T20:00:30Z"));
    const first = run(w, itens);
    w.hooks.afterComment = undefined;
    const second = run(w, itens, { state: first.state });
    assert.equal(second.results[0].status, "falhou");
    assert.match(second.results[0].detail, /não roteada: comentário novo/);
    const third = run(w, [{ ...itens[0], threadFile: dump(w, 1) }], { state: second.state });
    assert.equal(third.results[0].status, "ok", third.results[0].detail);
    assert.equal(decisions(w, 1).length, 1);
  });

  const falhaNoComentarioDaDecisao = (w: ReturnType<typeof world>): GhRunFn => (args, cwd) =>
    args[1] === "comment" && args.some((a) => a.startsWith("<!-- decisao-editor"))
      ? { status: 1, stdout: "", stderr: "HTTP 502" }
      : w.ghRun(args, cwd);

  it("#16968: agendada roteada sem a decisão, barrada na retomada, sai falhou (com ou sem estado)", () => {
    for (const comEstado of [true, false]) {
      const w = world({ 1: {} });
      const itens = [item(w, 1, { track: "agendada", until: "2027-01-15", reason: "reavaliar em janeiro" })];
      const first = run(w, itens, { ghRun: falhaNoComentarioDaDecisao(w) });
      assert.equal(first.results[0].status, "falhou");
      w.data.get(1)!.comments.push(comment("espera!", "2026-12-24T20:00:30Z"));
      w.writes.length = 0;
      const second = run(w, itens, comEstado ? { state: first.state } : {});
      assert.equal(second.results[0].status, "falhou", second.results[0].detail);
      assert.match(second.results[0].detail, /rota já publicada por este plano; decisão não registrada na issue: comentário novo/);
      assert.deepEqual(w.writes, []);
    }
  });

  it("#16968: rota igual de outra rodada não conta como rota deste plano", () => {
    const w = world({ 1: {} });
    run(w, [item(w, 1, { action: "rotear", pergunta: undefined, resposta: undefined })]);
    const itens = [item(w, 1)];
    const lido = { plan: { plano: "rodada-2", itens } };
    w.hooks.afterComment = () => w.data.get(1)!.comments.push(comment("espera!", "2026-12-24T20:00:30Z"));
    run(w, itens, lido);
    w.hooks.afterComment = undefined;
    const again = run(w, itens, lido);
    assert.equal(again.results[0].status, "falhou", again.results[0].detail);
    assert.match(again.results[0].detail, /não roteada: comentário novo/);
  });

  it("#16968: bloqueio visto só na releitura, com a rota já publicada, não diz 'não roteada'", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    run(w, itens);
    let reads = 0;
    const ghRun: GhRunFn = (args, cwd) => {
      // Chega um comentário entre a 1ª leitura da thread e a releitura.
      if (args[0] === "api" && args.some((a) => a.includes("/comments")) && ++reads === 2) {
        w.data.get(1)!.comments.push(comment("espera!", "2026-12-24T20:00:30Z"));
      }
      return w.ghRun(args, cwd);
    };
    const { results } = run(w, itens, { ghRun });
    assert.equal(results[0].status, "pulado", results[0].detail);
    assert.doesNotMatch(results[0].detail, /não roteada/);
  });

  it("claim que não soltou aparece no detalhe", () => {
    const w = world({ 1: {} });
    const at = "2026-12-24T19:00:00Z";
    const itens = [item(w, 1)];
    const registry: ClaimRegistryPort = {
      localTag: "t",
      holders: () => [{ kind: "develop", sessionId: "minha", machineTag: "t" }],
      unclaim: () => ({ ok: false, reason: "lock ocupado" }),
    };
    w.data.get(1)!.comments.push(comment(formatClaimComment({ kind: "develop", sessionId: "minha", host: "zen", at }), at));
    const { results } = run(w, itens, { claimRegistry: registry });
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.match(results[0].detail, /claim não solta \(develop, registry: lock ocupado\)/);
  });

  it("exceção depois de comentar mantém os passos feitos e cita o errorCode", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    let commented = false;
    w.hooks.afterComment = () => {
      commented = true;
    };
    const ghRun: GhRunFn = (args, cwd) => {
      if (commented && args[0] === "api") return { status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
      return w.ghRun(args, cwd);
    };
    const { results } = run(w, itens, { ghRun });
    assert.equal(results[0].status, "falhou");
    assert.match(results[0].detail, /^comentado; falha ao ler a thread: ETIMEDOUT/);
  });

  it("sem data/, a privada em agendada não roteia nem passa no dry-run", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1, { privado: true, track: "agendada", until: "2027-01-15", reason: "reavaliar em janeiro" })];
    for (const dryRun of [true, false]) {
      const { results } = run(w, itens, { dryRun });
      assert.equal(results[0].status, "falhou");
      assert.match(results[0].detail, /data\/ indisponível/);
    }
    assert.deepEqual(w.writes, []);
  });

  it("leitura do gh usa 60 s", () => {
    assert.equal(ghTimeoutMs(["api", "repos/o/r/issues/1"]), 60_000);
    assert.equal(ghTimeoutMs(["issue", "view", "1"]), 60_000);
    assert.equal(ghTimeoutMs(["issue", "comment", "1"]), GH_SPAWN_TIMEOUT_MS);
  });

  const planFile = (itens: ApplyItem[]) => {
    const path = join(dir(), "plano.json");
    writeFileSync(path, JSON.stringify({ plano: "rodada-1", itens }));
    return path;
  };

  it("CLI: .env ilegível sai 2 sem escrever", () => {
    const w = world({ 1: {} });
    const plan = planFile([item(w, 1)]);
    const code = main(["--plan", plan], {
      ghRun: w.ghRun,
      loadSecrets: () => {
        throw new Error("não li .env (EBUSY)");
      },
    });
    assert.equal(code, 2);
    assert.deepEqual(w.writes, []);
    assert.ok(!existsSync(`${plan}.estado.json`));
  });

  it("CLI: comentado sem rotear sai 1, com a raiz do checkout como cwd", () => {
    const w = world({ 1: {} });
    const plan = planFile([item(w, 1)]);
    w.hooks.afterComment = () => w.data.get(1)!.comments.push(comment("espera!", "2099-01-01T00:00:00Z"));
    const cwds = new Set<string>();
    const code = main(["--plan", plan, "--session-id", "minha"], {
      ghRun: (args, cwd) => {
        cwds.add(cwd);
        return w.ghRun(args, cwd);
      },
      claimRegistry: noRegistry,
      endedSessions: () => new Map(),
      loadSecrets: () => [],
    });
    assert.equal(code, 1);
    assert.deepEqual([...cwds], [resolve(import.meta.dirname, "..")]);
  });

  it("#18029 — clearDecisionLabel só passa com overnight ou develop, antes de gravar", () => {
    const base = { ref: `${REPO}#1`, action: "rotear" as const, threadFile: "/t.json", clearDecisionLabel: true };
    const agendada = parsePlan({
      plano: "r1",
      itens: [{ ...base, track: "agendada", reason: "espera data", until: "2027-01-10" }],
    });
    assert.ok("errors" in agendada);
    assert.match(agendada.errors.join("\n"), /--clear-decision-label só é aceito com --track overnight ou develop/);
    for (const track of ["overnight", "develop"] as const) {
      assert.ok("plan" in parsePlan({ plano: "r1", itens: [{ ...base, track }] }), track);
    }
  });

  it("parsePlan recusa tipo errado", () => {
    const base = { ref: `${REPO}#1`, threadFile: "t.json", action: "decisao", pergunta: "p", resposta: "r", track: "overnight" };
    const casos = [["dependsOn", "5"], ["reason", 3], ["texto", ["x"]], ["resposta", 1], ["privado", "sim"]] as const;
    for (const [campo, valor] of casos) {
      const r = parsePlan({ plano: "r1", itens: [{ ...base, [campo]: valor }] });
      assert.ok("errors" in r && r.errors.join().includes(`\`${campo}\``), campo);
    }
  });

  it("parsePlan recusa o plano inteiro antes de qualquer escrita", () => {
    const base = { ref: `${REPO}#1`, threadFile: "t.json" };
    const r = parsePlan({
      plano: "r1",
      itens: [
        { ...base, action: "rotear" },
        { ...base, action: "decisao", pergunta: "p", resposta: "r", motvo: "triada" },
        { ref: `${REPO}#2`, action: "comentario", threadFile: "t", texto: "x", track: "agendada" },
      ],
    });
    assert.ok("errors" in r);
    const all = r.errors.join("\n");
    assert.match(all, /`track` é obrigatório/);
    assert.match(all, /issue repetida/);
    assert.match(all, /motvo/);
    assert.match(all, /agendada exige `reason`/);
    assert.match(all, /`until`/);
    assert.ok("errors" in parsePlan({ itens: [] }));
  });
});

describe("#17055 — gh sem resposta ao comentar", () => {
  const semResposta: GhSpawnResult = { status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
  /** `publica`: o comentário sai antes do timeout. `releitura`: falha a leitura seguinte. */
  function timeoutNoComentario(
    w: ReturnType<typeof world>,
    opts: { publica: boolean; releitura?: "falha"; alvo?: "rota" },
  ): GhRunFn {
    let estourou = false;
    return (args, cwd) => {
      if (estourou && opts.releitura === "falha" && args[0] === "api") return { status: 1, stdout: "", stderr: "HTTP 502" };
      const eRota = args.some((a) => a.startsWith("<!-- route-issue"));
      if (!estourou && args[1] === "comment" && eRota === (opts.alvo === "rota")) {
        estourou = true;
        if (opts.publica) w.ghRun(args, cwd);
        return semResposta;
      }
      return w.ghRun(args, cwd);
    };
  }

  it("comentário publicado apesar do timeout: segue e roteia", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { ghRun: timeoutNoComentario(w, { publica: true }) });
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.match(results[0].detail, /conferido na releitura\), roteado para overnight/);
    assert.equal(decisions(w, 1).length, 1);
  });

  it("comentário ausente na releitura: falhou", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { ghRun: timeoutNoComentario(w, { publica: false }) });
    assert.equal(results[0].status, "falhou");
    assert.match(results[0].detail, /falha ao comentar: ETIMEDOUT/);
    assert.doesNotMatch(results[0].detail, /não conferido/);
    assert.deepEqual(w.writes, []);
  });

  it("releitura também falha: resultado não conferido", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { ghRun: timeoutNoComentario(w, { publica: true, releitura: "falha" }) });
    assert.equal(results[0].status, "falhou");
    assert.match(results[0].detail, /resultado não conferido/);
  });

  it("timeout no comentário de rota já publicado: ok, sem repetir", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { ghRun: timeoutNoComentario(w, { publica: true, alvo: "rota" }) });
    assert.equal(results[0].status, "ok", results[0].detail);
    assert.equal(bodies(w, 1).filter((b) => b.startsWith("<!-- route-issue")).length, 1);
  });
});

describe("#17341 — issue reivindicada por outra sessão", () => {
  const holds: ClaimRegistryPort = {
    ...noRegistry,
    holders: () => [{ kind: "develop", sessionId: "outra", machineTag: "zen" }],
  };
  const rotas = (w: ReturnType<typeof world>, n: number) => bodies(w, n).filter((b) => b.startsWith("<!-- route-issue"));

  it("decisao grava o marcador sem rotear nem mexer em label", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { claimRegistry: holds });
    assert.equal(results[0].status, "gravada-sem-rota", results[0].detail);
    assert.match(results[0].detail, /^comentado; não roteada: reivindicada/);
    assert.equal(latestDecisionFor(bodies(w, 1))?.resposta, "sim");
    assert.deepEqual(w.writes, ["comment #1"]);
  });

  it("adiamento, comentario e rotear seguem pulados, sem escrita", () => {
    const w = world({ 1: {}, 2: {}, 3: {} });
    const { results } = run(
      w,
      [
        { ref: `${REPO}#1`, action: "adiamento", threadFile: dump(w, 1), acao: "colar a chave" },
        { ref: `${REPO}#2`, action: "comentario", threadFile: dump(w, 2), texto: "Revisado por /diaria-desbloqueia" },
        { ref: `${REPO}#3`, action: "rotear", threadFile: dump(w, 3), track: "overnight" },
      ],
      { claimRegistry: holds },
    );
    assert.deepEqual(results.map((r) => r.status), ["pulado", "pulado", "pulado"]);
    assert.ok(results.every((r) => !r.decisaoForaDaIssue));
    assert.deepEqual(w.writes, []);
  });

  it("claim solta: o mesmo plano só roteia, sem comentar de novo", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    const first = run(w, itens, { claimRegistry: holds });
    const again = run(w, itens, { claimRegistry: holds, state: first.state });
    assert.equal(again.results[0].status, "gravada-sem-rota", again.results[0].detail);
    const last = run(w, itens, { state: again.state });
    assert.equal(last.results[0].status, "ok", last.results[0].detail);
    assert.equal(decisions(w, 1).length, 1);
    assert.equal(rotas(w, 1).length, 1);
  });

  it("renovação em agendada também não roteia", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1, { track: "agendada", until: "2027-01-15", reason: "reavaliar" })], {
      claimRegistry: holds,
    });
    assert.equal(results[0].status, "gravada-sem-rota", results[0].detail);
    assert.equal(rotas(w, 1).length, 0);
    assert.equal(decisions(w, 1).length, 1);
  });

  it("claim que chega depois do comentário: gravada sem rota", () => {
    const w = world({ 1: {} });
    let claimed = false;
    w.hooks.afterComment = () => (claimed = true);
    const { results } = run(w, [item(w, 1)], {
      claimRegistry: { ...noRegistry, holders: () => (claimed ? holds.holders(1) : []) },
    });
    assert.equal(results[0].status, "gravada-sem-rota", results[0].detail);
    assert.equal(rotas(w, 1).length, 0);
  });

  it("decisão privada: teor só em data/, issue recebe o ponteiro", () => {
    const w = world({ 1: {} });
    const root = dir();
    mkdirSync(join(root, "data"));
    const { results } = run(w, [item(w, 1, { privado: true, resposta: "TEOR-SIGILOSO" })], { cwd: root, claimRegistry: holds });
    assert.equal(results[0].status, "gravada-sem-rota", results[0].detail);
    assert.ok(!bodies(w, 1).join("\n").includes("TEOR-SIGILOSO"));
    assert.match(readFileSync(join(root, "data", "decisoes-privadas", "vjpixel__diaria-studio__1.md"), "utf8"), /TEOR-SIGILOSO/);
  });

  it("comentário novo na issue reivindicada: não grava e cita o comentário, depois a claim", () => {
    const w = world({ 1: {} });
    const itens = [item(w, 1)];
    w.data.get(1)!.comments.push(comment("mudou tudo", "2026-12-24T19:00:00Z"));
    const { results } = run(w, itens, { claimRegistry: holds });
    assert.equal(results[0].status, "nao-gravada", results[0].detail);
    assert.match(results[0].detail, /^decisão não gravada: comentário novo .*; reivindicada por outra sessão/);
    assert.ok(results[0].decisaoForaDaIssue);
    assert.deepEqual(w.writes, []);
  });

  it("falha ao comentar entra na lista de não gravadas", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], {
      claimRegistry: holds,
      ghRun: (args, cwd) => (args[1] === "comment" ? { status: 1, stdout: "", stderr: "HTTP 502" } : w.ghRun(args, cwd)),
    });
    assert.equal(results[0].status, "falhou");
    assert.ok(results[0].decisaoForaDaIssue);
  });

  it("--dry-run mostra que não vai rotear", () => {
    const w = world({ 1: {} });
    const { results } = run(w, [item(w, 1)], { claimRegistry: holds, dryRun: true });
    assert.match(results[0].detail, /^comentar \(decisao\), sem rotear: reivindicada/);
    assert.deepEqual(w.writes, []);
  });

  it("CLI lista os refs gravados sem rota e não gravados, com exit 0", (t) => {
    const w = world({ 1: {}, 2: { state: "closed" } });
    const plan = join(dir(), "plano.json");
    writeFileSync(plan, JSON.stringify({ plano: "rodada-1", itens: [item(w, 1), item(w, 2)] }));
    const log = t.mock.method(console, "log", () => {});
    const code = main(["--plan", plan, "--session-id", "minha"], {
      ghRun: w.ghRun,
      claimRegistry: holds,
      endedSessions: () => new Map(),
      loadSecrets: () => [],
    });
    const out = log.mock.calls.map((c) => String(c.arguments[0])).join("\n");
    assert.equal(code, 0, out);
    assert.match(out, /decisões gravadas sem roteamento: vjpixel\/diaria-studio#1$/m);
    assert.match(out, /decisões NÃO gravadas na issue \(ou não conferidas\): vjpixel\/diaria-studio#2$/m);
  });
});
