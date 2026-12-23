/**
 * test/apoios-indisponiveis-alarm-16268.test.ts (#16268)
 *
 * Apoios indisponíveis suspendem a limpeza por inatividade: tem que virar
 * issue de alarme (uma só para as duas tarefas) e fechar quando voltar.
 * `gh` falso, disco em tmp, dados fictícios (example.com).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { motivoPublico, reconciliarAlarmeApoios } from "../scripts/lib/apoios-indisponiveis-alarm.ts";
import type { ApoiadoresAtivos } from "../scripts/lib/apoiador-ativo.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmps: string[] = [];
after(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const OK: ApoiadoresAtivos = { ok: true, emails: new Set(["apoiador@example.com"]) };
const FALHA: ApoiadoresAtivos = { ok: false, reason: "cache de apoios de 2026-12 ausente ou vazio" };
const at = (iso: string) => new Date(iso);

function setup(ghFails = false) {
  const root = mkdtempSync(join(tmpdir(), "apoios-alarme-16268-"));
  tmps.push(root);
  const calls: string[][] = [];
  let open = false;
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (ghFails) return { status: 1, stdout: "", stderr: "gh fora do ar" };
    const [, cmd] = args;
    if (cmd === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (cmd === "view") return { status: 0, stdout: JSON.stringify({ state: open ? "OPEN" : "CLOSED" }), stderr: "" };
    if (cmd === "create" || cmd === "reopen") open = true;
    if (cmd === "close") open = false;
    return { status: 0, stdout: "https://github.com/o/r/issues/77\n", stderr: "" };
  };
  const logs: string[] = [];
  const statePath = join(root, "estado.json");
  const rodar = (a: ApoiadoresAtivos, iso: string) =>
    reconciliarAlarmeApoios(a, { rootDir: root, log: (m) => logs.push(m), now: at(iso), run, statePath });
  const verbos = () => calls.map((c) => c[1]).filter((v) => ["create", "close", "reopen", "comment"].includes(v!));
  return { rodar, calls, verbos, logs, statePath };
}

describe("alarme de apoios indisponíveis (#16268)", () => {
  it("virada do mês: falha que some antes da carência não toca o gh", () => {
    const s = setup();
    s.rodar(FALHA, "2027-01-01T08:30:00Z");
    s.rodar(FALHA, "2027-01-01T12:00:00Z");
    s.rodar(OK, "2027-01-02T08:30:00Z");
    assert.equal(s.calls.length, 0);
  });

  it("falha persistente abre UMA issue, a 2ª tarefa reusa, e fecha quando volta", () => {
    const s = setup();
    s.rodar(FALHA, "2026-12-10T08:30:00Z");
    s.rodar(FALHA, "2026-12-11T08:30:00Z");
    s.rodar(FALHA, "2026-12-11T08:31:00Z"); // a outra tarefa
    assert.deepEqual(s.verbos(), ["create"]);
    const create = s.calls.find((c) => c[1] === "create")!;
    const body = create[create.indexOf("--body") + 1]!;
    assert.match(body, /cache de apoios de 2026-12 ausente/);
    assert.match(body, /sync-apoio-nivel-kit\.ts/);
    assert.match(body, /Desde 2026-12-10T08:30:00/);
    s.rodar(OK, "2026-12-12T08:30:00Z");
    assert.deepEqual(s.verbos(), ["create", "close"]);
    assert.equal(JSON.parse(readFileSync(s.statePath, "utf8")).since, null);
    // Quebrou de novo: carência de novo, depois reabre a mesma.
    s.rodar(FALHA, "2026-12-13T08:30:00Z");
    assert.deepEqual(s.verbos(), ["create", "close"]);
    s.rodar(FALHA, "2026-12-14T08:30:00Z");
    assert.deepEqual(s.verbos(), ["create", "close", "reopen"]);
  });

  it("motivo que muda com a issue aberta comenta uma vez; o mesmo motivo não repete", () => {
    const s = setup();
    const outra: ApoiadoresAtivos = { ok: false, reason: "leitura dos apoios falhou (ENOENT)" };
    s.rodar(FALHA, "2026-12-10T08:30:00Z");
    s.rodar(FALHA, "2026-12-11T08:30:00Z");
    s.rodar(FALHA, "2026-12-11T08:31:00Z");
    assert.deepEqual(s.verbos(), ["create"]);
    s.rodar(outra, "2026-12-12T08:30:00Z");
    assert.deepEqual(s.verbos(), ["create", "comment"]);
    const comment = s.calls.find((c) => c[1] === "comment")!;
    assert.match(comment.join("\n"), /leitura dos apoios falhou/);
    s.rodar(outra, "2026-12-13T08:30:00Z");
    assert.deepEqual(s.verbos(), ["create", "comment"]);
  });

  it("gh fora do ar não lança; a rodada seguinte tenta de novo", () => {
    const s = setup(true);
    s.rodar(FALHA, "2026-12-10T08:30:00Z");
    assert.doesNotThrow(() => s.rodar(FALHA, "2026-12-11T08:30:00Z"));
    assert.ok(s.logs.some((l) => /não aberta/.test(l)));
    const antes = s.calls.length;
    s.rodar(FALHA, "2026-12-12T08:30:00Z");
    assert.ok(s.calls.length > antes);
  });

  it("estado ilegível recomeça a carência sem lançar", () => {
    const s = setup();
    writeFileSync(s.statePath, "{lixo");
    assert.doesNotThrow(() => s.rodar(FALHA, "2026-12-10T08:30:00Z"));
    assert.equal(s.calls.length, 0);
  });

  it("o motivo que vai para a issue não leva trecho de arquivo nem e-mail", () => {
    const vazado = 'leitura dos apoios falhou (Unexpected token in "Fulana", "fulana@example.com" is not valid JSON)';
    assert.doesNotMatch(motivoPublico(vazado), /Fulana|example\.com/);
    assert.doesNotMatch(motivoPublico("erro com fulana@example.com"), /example\.com/);
  });

  it("as duas tarefas chamam o alarme, só com --push", () => {
    for (const file of ["scripts/evaluate-brevo-diaria.ts", "scripts/sync-kit-frio.ts"]) {
      assert.match(readFileSync(resolve(ROOT, file), "utf8"), /if \(push\) reconciliarAlarmeApoios\(/, file);
    }
  });

  it("nenhum script de produção declara que roda sem a proteção", () => {
    const usos = (readdirSync(resolve(ROOT, "scripts"), { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && !f.endsWith("apoiador-ativo.ts"))
      // comparar com o valor é leitura, não declaração.
      .filter((f) => readFileSync(resolve(ROOT, "scripts", f), "utf8").replace(/[!=]== "sem-protecao"/g, "").includes('"sem-protecao"'));
    assert.deepEqual(usos, []);
  });
});
