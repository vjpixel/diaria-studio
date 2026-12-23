/**
 * #16399 — com cobertura parcial o alarme substitui a issue anterior sem
 * perder o achado que não pôde ser relido. `gh` falso em memória: `issue
 * list/create/close` no formato que `alarm-issues.ts` consome.
 *
 * O fake respeita `--search`: consulta com mais de 256 caracteres devolve `[]`
 * com exit 0 (reproduzido ao vivo com 340 e 681; limite documentado em
 * https://docs.github.com/en/search-github/getting-started-with-searching-on-github/troubleshooting-search-queries#limitations-on-query-length).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { carryOverUnverifiedFindings, reportRouteMarkerStaleness } from "../scripts/route-marker-staleness-alarm.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";
import type { IssueLookupState } from "../scripts/lib/route-marker-staleness.ts";

interface Alarm {
  number: number;
  body: string;
  state: "OPEN" | "CLOSED";
}

function fakeGh(opts: { listOpenFails?: boolean } = {}) {
  const alarms: Alarm[] = [];
  const closeComments: string[] = [];
  const run: GhRunFn = (args) => {
    const out = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    const flag = (name: string) => args[args.indexOf(name) + 1];
    if (args[0] === "issue" && args[1] === "list") {
      const openOnly = flag("--state") === "open";
      if (openOnly && opts.listOpenFails) return { status: 1, stdout: "", stderr: "HTTP 502" };
      const query = args.includes("--search") ? flag("--search").replace(/ in:body$/, "") : "";
      const terms = query.split(/\s+/).filter(Boolean).map((t) => t.replace(/"/g, ""));
      const rows = alarms
        .filter((a) => query.length <= 256 && terms.every((t) => a.body.includes(t)))
        .filter((a) => !openOnly || a.state === "OPEN")
        .map((a) => ({ ...a, author: { login: "vjpixel", is_bot: false }, url: `https://github.com/o/r/issues/${a.number}` }));
      return out(JSON.stringify(rows));
    }
    if (args[0] === "issue" && args[1] === "create") {
      const number = 100 + alarms.length;
      alarms.push({ number, body: flag("--body"), state: "OPEN" });
      return out(`https://github.com/o/r/issues/${number}\n`);
    }
    if (args[0] === "issue" && args[1] === "close") {
      alarms.find((a) => a.number === Number(args[2]))!.state = "CLOSED";
      closeComments.push(flag("--comment"));
      return out("");
    }
    return { status: 1, stdout: "", stderr: `inesperado: ${args.join(" ")}` };
  };
  return { run, alarms, closeComments, open: () => alarms.filter((a) => a.state === "OPEN") };
}

/** Issue agendada cuja razão cita `#cited` (achado que depende de consulta). */
const agendada = (number: number, cited: number) => ({
  number,
  labels: [],
  body: "<!-- aguardando-ate: 2099-01-01 -->",
  state: "OPEN" as const,
  comments: [`<!-- route-issue: track=agendada -->\n\nRoteado para **agendada** — espera #${cited}`],
  url: `https://github.com/o/r/issues/${number}`,
  title: `issue ${number}`,
});

async function runOnce(
  gh: ReturnType<typeof fakeGh>,
  issues: ReturnType<typeof agendada>[],
  states: Record<number, IssueLookupState>,
) {
  const coverage = { queried: 0, unknown: 0 };
  const cache = new Map<number, IssueLookupState>();
  await reportRouteMarkerStaleness({
    issues,
    coverage,
    now: new Date("2026-12-23T12:00:00Z"),
    cwd: "/tmp",
    ghRun: gh.run,
    notify: {
      emailPolicy: "urgent_only",
      log: () => true,
      sendPush: async () => ({ ok: true }),
    },
    consultor: {
      getIssueState(n) {
        const state = states[n] ?? "OPEN";
        if (!cache.has(n)) {
          cache.set(n, state);
          coverage.queried++;
          if (state === "UNKNOWN") coverage.unknown++;
        }
        return state;
      },
    },
  });
}

describe("#16399 — issue de alarme em cobertura parcial", () => {
  const issues = [agendada(1, 11), agendada(2, 22), agendada(3, 33)];

  it("duas execuções parciais com conjuntos diferentes deixam uma só issue aberta, sem perder achado", async () => {
    const gh = fakeGh();
    await runOnce(gh, issues, { 11: "CLOSED", 33: "UNKNOWN" });
    assert.equal(gh.open().length, 1);

    // 2ª: #11 não pôde ser relido; #22 é achado novo.
    await runOnce(gh, issues, { 11: "UNKNOWN", 22: "CLOSED" });
    assert.equal(gh.alarms.length, 2);
    assert.equal(gh.open().length, 1);
    const body = gh.open()[0].body;
    assert.match(body, /#1 — issue 1/);
    assert.match(body, /cita #11.*herdado da #100\]/);
    assert.match(body, /#2 — issue 2/);
    assert.match(gh.closeComments[0], /#101/);

    // 3ª, ainda sem reler #11: continua lá, sem acumular a nota.
    await runOnce(gh, issues, { 11: "UNKNOWN", 22: "OPEN", 33: "CLOSED" });
    assert.equal(gh.open().length, 1);
    const third = gh.open()[0].body;
    assert.match(third, /#1 — issue 1/);
    assert.equal(third.match(/herdado da #/g)?.length, 1);
    assert.doesNotMatch(third, /#2 — issue 2/);
  });

  it("achado reconferido e resolvido não é herdado", async () => {
    const gh = fakeGh();
    await runOnce(gh, issues, { 11: "CLOSED", 33: "UNKNOWN" });
    await runOnce(gh, issues, { 11: "OPEN", 22: "CLOSED", 33: "UNKNOWN" });
    assert.equal(gh.open().length, 1);
    assert.doesNotMatch(gh.open()[0].body, /#1 — issue 1/);
  });

  it("mesmo conjunto com fingerprint longo não cria segunda issue", async () => {
    const many = Array.from({ length: 12 }, (_, i) => agendada(1000 + i, 11));
    const gh = fakeGh();
    await runOnce(gh, many, { 11: "CLOSED" });
    await runOnce(gh, many, { 11: "CLOSED" });
    assert.ok(gh.alarms[0].body.match(/<!-- alarm-finding: (.*) -->/)![1].length > 256);
    assert.equal(gh.alarms.length, 1);
  });

  it("duplicata de mesmo fingerprint é fechada, sem dizer que o conjunto mudou", async () => {
    const gh = fakeGh();
    await runOnce(gh, issues, { 11: "CLOSED" });
    gh.alarms.push({ ...gh.alarms[0], number: 101 });
    await runOnce(gh, issues, { 11: "CLOSED" });
    assert.equal(gh.open().length, 1);
    assert.equal(gh.closeComments.length, 1);
    assert.match(gh.closeComments[0], /duplicada/);
    assert.doesNotMatch(gh.closeComments[0], /mudou/);
  });

  it("sem conseguir listar as abertas, cobertura parcial não fecha nada", async () => {
    const gh = fakeGh();
    await runOnce(gh, issues, { 11: "CLOSED" });
    const broken = fakeGh({ listOpenFails: true });
    broken.alarms.push(...gh.alarms);
    await runOnce(broken, issues, { 11: "UNKNOWN", 22: "CLOSED" });
    assert.equal(broken.closeComments.length, 0);
    assert.equal(broken.open().length, 2);
  });

  it("carryOver: só categorias que consultam o GitHub, e só de issues não reconferidas", () => {
    const previous = [
      {
        number: 9,
        body: "",
        fingerprint: "1:agendada-motivo-cita-issue-fechada,2:bloqueada-sem-marcador,3:bloqueada-depends-on-fechada",
      },
    ];
    const carried = carryOverUnverifiedFindings(previous, [], new Set([1, 2]));
    assert.deepEqual(
      carried.map((f) => `${f.number}:${f.category}`),
      ["1:agendada-motivo-cita-issue-fechada"],
    );
  });
});
