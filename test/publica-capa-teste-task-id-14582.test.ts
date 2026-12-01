/**
 * test/publica-capa-teste-task-id-14582.test.ts (#14582, item 2)
 *
 * O A3b do `/diaria-publica` espera a geração em background das capas Van
 * Gogh antes do `plan`. A sessão tem DUAS tarefas `capa/horizontal`: a do A2
 * (já encerrada) e a regeneração em background. Lendo só a fase, o `end` da
 * primeira deixava o `plan` rodar no meio da geração. A regeneração agora
 * roda com `--task-id capa-teste-13192`, e o A3b espera a última linha dessa
 * tarefa. Este teste prova, com o CLI real e deps injetadas, que o wrapper
 * grava a `task_id` pedida e que a leitura prescrita no reference separa as
 * duas tarefas.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLICA_PHASES_FILE, buildPhaseEvent, deriveTasks, parsePhaseEvents } from "../scripts/lib/diaria/publica-phases.ts";
import { currentHost } from "../scripts/lib/diaria/video-publish-authorization.ts";
import { main as phaseMain, type PhaseCliDeps } from "../scripts/publica-phase.ts";

const ED = "261201";
const TASK = "capa-teste-13192";
const T0 = new Date("2026-12-01T20:00:00.000Z");

/** A leitura que o reference prescreve: a última linha com a task_id. */
function lastEventOfTask(dir: string): string | null {
  const path = join(dir, PUBLICA_PHASES_FILE);
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.includes(`"task_id":"${TASK}"`));
  return lines.length ? (JSON.parse(lines[lines.length - 1]) as { event: string }).event : null;
}

describe("#14582: o A3b espera a tarefa capa-teste-13192, não a capa do A2", () => {
  let dir: string;
  let errs: string[];
  let clock: Date;
  const deps = (): PhaseCliDeps => ({
    log: () => {},
    err: (l) => errs.push(l),
    now: () => clock,
    env: { CLAUDE_CODE_SESSION_ID: "S1" },
    host: currentHost(),
    pid: 4242,
    isPidAlive: () => true,
    runLog: () => {},
    videoGate: () => ({ status: "video-without-link", blocking: true, warning: "sem link do vídeo" }),
    spawnCommand: async () => ({ code: 0, signal: null }),
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "publica-14582-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    errs = [];
    clock = T0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("o `end` da capa do A2 não conta como fim da regeneração em background", async () => {
    // A2: capa/horizontal pelo wrapper, sem --task-id (fica pid-N), encerrada.
    assert.equal(await phaseMain(["run", ED, "--phase", "capa", "--part", "horizontal", "--edition-dir", dir, "--", "echo", "a2"], deps()), 0);
    // Regeneração em background, ainda rodando (start sem fim).
    clock = new Date(T0.getTime() + 60_000);
    assert.equal(
      await phaseMain(["start", ED, "--phase", "capa", "--part", "horizontal", "--background", "--task-id", TASK, "--edition-dir", dir], deps()),
      0,
      errs.join("\n"),
    );
    const raw = readFileSync(join(dir, PUBLICA_PHASES_FILE), "utf8");
    assert.match(raw, /"phase":"capa"[^\n]*"event":"end"|"event":"end"[^\n]*"phase":"capa"/, "há um end da fase capa (o do A2)");
    assert.equal(lastEventOfTask(dir), "start", "a tarefa do A3b ainda não terminou");

    clock = new Date(T0.getTime() + 120_000);
    assert.equal(await phaseMain(["end", ED, "--phase", "capa", "--part", "horizontal", "--task-id", TASK, "--edition-dir", dir], deps()), 0);
    assert.equal(lastEventOfTask(dir), "end");
  });

  it("`run --task-id capa-teste-13192` grava a task_id no início e no fim", async () => {
    assert.equal(
      await phaseMain(["run", ED, "--phase", "capa", "--part", "horizontal", "--background", "--task-id", TASK, "--edition-dir", dir, "--", "echo", "vg"], deps()),
      0,
    );
    const lines = readFileSync(join(dir, PUBLICA_PHASES_FILE), "utf8").split("\n").filter((l) => l.includes(`"task_id":"${TASK}"`));
    assert.deepEqual(lines.map((l) => (JSON.parse(l) as { event: string }).event).filter((e) => e !== "spawned"), ["start", "end"]);
  });

  it("review PR #14592: tarefa capa-teste-13192 sem fim e com PID morto aparece como orphaned", async () => {
    // O wrapper grava start (com pid) e o filho morre antes do fim: simulado
    // com um spawn que nunca volta não serve no teste, então o start do `run`
    // é reproduzido pelo evento que ele gravaria.
    const ev = buildPhaseEvent({
      edition: ED, phase: "capa", part: "horizontal", event: "start", at: T0, attempt: 1,
      sessionId: "S1", taskId: TASK, background: true, pid: 999_999, host: currentHost(),
    });
    const events = parsePhaseEvents(JSON.stringify(ev) + "\n").events;
    const t = deriveTasks(events, { isPidAlive: () => false, host: currentHost() }).find((x) => x.task_id === TASK);
    assert.equal(t?.status, "orphaned");
    // A leitura da última linha sozinha nunca termina: por isso a prosa manda olhar o report/join.
    assert.equal(ev.event, "start");
  });

  it("SKILL.md e reference prescrevem a task_id fixa e a espera por ela", () => {
    const skill = readFileSync(".claude/skills/diaria-publica/SKILL.md", "utf8");
    const ref = readFileSync(".claude/skills/diaria-publica/reference/capa-teste-van-gogh.md", "utf8");
    assert.match(ref, /--phase capa --part horizontal --background --task-id capa-teste-13192/);
    assert.match(ref, /"task_id":"capa-teste-13192"/);
    assert.match(ref, /O `end` da `capa\/horizontal` do A2/);
    // Review PR #14592: órfã encerra a espera como failed.
    assert.match(ref, /como `orphaned`\) também encerra a espera, como falha/);
    assert.match(ref, /--status failed --reason "geração das variantes órfã"/);
    assert.match(skill, /tarefa `orphaned` no `report`\/`join` encerra a espera como `failed`/);
    const a3b = skill.slice(skill.indexOf("### Passo A3b"), skill.indexOf("### Passo A5"));
    assert.match(a3b, /--task-id capa-teste-13192/);
    assert.doesNotMatch(a3b, /esperar o `end`\/`error` da fase `capa`/);
  });
});
