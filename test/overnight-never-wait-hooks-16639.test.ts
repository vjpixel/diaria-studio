/**
 * #16639 / #16629 — a rodada overnight autônoma nunca espera o editor: pedido
 * de permissão é negado (PermissionRequest) e pergunta em texto devolve o turno
 * uma vez (Stop). Marker sempre em pasta temporária, passada por parâmetro.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeSessionPath, startSession } from "../scripts/overnight-session-marker.ts";
import { localMachineTag, shouldBlockAskUserQuestion } from "../.claude/hooks/lib/overnight-autonomous-session.mjs";
import { alternativeFor, decide as decidePermission } from "../.claude/hooks/deny-permission-overnight-autonomous.mjs";
import {
  decide as decideStop,
  editorWroteThisTurn,
  findEditorRequest,
} from "../.claude/hooks/block-text-question-overnight-autonomous.mjs";

const SID = "sessao-da-rodada";
const NOW = Date.parse("2026-12-23T12:00:00Z");
const temps: string[] = [];

function tempRepo(marker?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "never-wait-16639-"));
  temps.push(dir);
  mkdirSync(join(dir, "data", "overnight"), { recursive: true });
  if (marker) {
    writeFileSync(
      join(dir, "data", "overnight", `.active-session-${localMachineTag()}.${marker.session_id ?? "x"}.json`),
      JSON.stringify(marker),
    );
  }
  return dir;
}

const marker = (extra: Record<string, unknown> = {}) => ({
  session_id: SID,
  phase: "autonomous",
  started_at: "2026-12-23T11:00:00Z",
  ...extra,
});

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const forcePush = {
  session_id: SID,
  tool_name: "Bash",
  tool_input: { command: "git push --force-with-lease origin overnight/fix-1-x" },
};

describe("PermissionRequest na fase autônoma (#16639)", () => {
  it("nega com a alternativa do push forçado", () => {
    const out = decidePermission(forcePush, { repoRoot: tempRepo(marker()), now: NOW });
    assert.equal(out?.hookSpecificOutput.decision.behavior, "deny");
    assert.match(out!.hookSpecificOutput.decision.message, /não é rebaseado.*push normal.*trem atualiza/);
  });

  it("nega ferramenta de conector e checagem do harness com 'devolve a unidade'", () => {
    const repoRoot = tempRepo(marker());
    for (const tool_name of ["mcp__claude_ai_Gmail__trash_thread", "Edit"]) {
      const out = decidePermission({ session_id: SID, tool_name }, { repoRoot, now: NOW });
      assert.equal(out!.hookSpecificOutput.decision.behavior, "deny");
      assert.match(out!.hookSpecificOutput.decision.message, /devolve a unidade com o motivo/);
    }
  });

  for (const [name, m] of [
    ["sem marker", undefined],
    ["marker de outra sessão", marker({ session_id: "outra" })],
    ["marker sem session_id", marker({ session_id: undefined })],
    ["briefing", marker({ phase: "briefing" })],
    ["vencido", marker({ started_at: "2026-12-10T00:00:00Z" })],
  ] as const) {
    it(`${name}: comportamento atual`, () => {
      assert.equal(decidePermission(forcePush, { repoRoot: tempRepo(m), now: NOW }), null);
    });
  }

  it("alternativas por tipo de push; comando comum não ganha nenhuma", () => {
    const alt = (command: string) => alternativeFor("Bash", { command });
    assert.match(alt("git push -f origin x")!, /Push forçado/);
    assert.match(alt("git push origin +x")!, /Push forçado/);
    assert.match(alt("git push origin HEAD:master")!, /master/);
    assert.match(alt("git push --no-verify origin x")!, /no-verify/);
    assert.equal(alt("rm -f arquivo"), null);
  });
});

describe("idade do marker (#16639)", () => {
  const HOUR = 60 * 60 * 1000;
  const aged = (hours: number, extra: Record<string, unknown> = {}) =>
    marker({ started_at: new Date(NOW - hours * HOUR).toISOString(), ...extra });

  for (const [name, m, active] of [
    ["próprio com 27h", aged(27), true],
    ["próprio com mais de 7 dias", aged(7 * 24 + 1), false],
    ["de outra sessão com 27h", aged(27, { session_id: "outra" }), false],
    ["anônimo com 27h", aged(27, { session_id: undefined }), false],
  ] as const) {
    it(`${name}: ${active ? "os três hooks agem" : "nenhum age"}`, () => {
      const repoRoot = tempRepo(m);
      assert.equal(shouldBlockAskUserQuestion(m, NOW, SID), active);
      assert.equal(decidePermission(forcePush, { repoRoot, now: NOW }) !== null, active);
      const stop = { session_id: SID, last_assistant_message: "Posso seguir?" };
      assert.equal(decideStop(stop, { repoRoot, now: NOW }) !== null, active);
    });
  }

  it("--start de outra rodada preserva o marker de 27h e poda o de mais de 7 dias", () => {
    const root = tempRepo();
    startSession(root, new Date(NOW - 8 * 24 * HOUR).toISOString(), "morta");
    startSession(root, new Date(NOW - 27 * HOUR).toISOString(), "longa");
    startSession(root, new Date(NOW).toISOString(), "nova");
    assert.equal(existsSync(activeSessionPath(root, undefined, "longa")), true);
    assert.equal(existsSync(activeSessionPath(root, undefined, "morta")), false);
  });

  it("a negativa diz como encerrar o marker de rodada acabada", () => {
    const out = decidePermission(forcePush, { repoRoot: tempRepo(marker()), now: NOW });
    assert.equal(out!.hookSpecificOutput.decision.behavior, "deny");
    assert.match(out!.hookSpecificOutput.decision.message, /--end` \(nunca com a rodada em curso\)/);
  });

  it("subagente (agent_id) não recebe a instrução de encerrar o marker", () => {
    const out = decidePermission({ ...forcePush, agent_id: "a1" }, { repoRoot: tempRepo(marker()), now: NOW });
    assert.equal(out!.hookSpecificOutput.decision.behavior, "deny");
    assert.doesNotMatch(out!.hookSpecificOutput.decision.message, /--end|overnight-session-marker/);
  });
});

/** Mensagens da tabela da #16629, como saíram na rodada 261222c. */
const DEVOLVIDAS = [
  "**Uma decisão sua ficou em aberto na #16296, sem pressa:** o desconto de quem apoia vale também para outros produtos, como o Delegue ao Claude, ou só para o Conteúdo Autêntico?",
  "O que ela não cobre está anotado na #16371, com **uma pergunta para você sobre o GTM**: além do Meta Pixel, alguma tag lê o e-mail do cadastro? Se não, dá para trocá-lo por um código embaralhado.",
  "2. **Aviso aos leitores:** a política promete avisar mudanças relevantes na newsletter. Você decide se esta conta.",
  "1. **Beehiiv:** o contato é apagado de vez, sem volta. Mantém?",
  "3. **Exportações do Stripe e o log local:** o comando remove as linhas da pessoa. Pode?",
  "A página do evento vencido merece checagem: o botão ainda vende?",
  'Se concordar, responda "mascara o log". Sem resposta, fica só o aviso.',
  "Se a aprovação não foi sua, me avise e eu desfaço.",
  "As duas primeiras já estão em andamento aqui; se preferir outra ordem, basta dizer que eu paro.",
  "Se preferir que ele apague, me avise.",
  "#16384: o contato é apagado de vez. Mantém?",
  'Se preferir antes, feche o Studio no Neo e me diga "pode mergear o sharp".',
  "Me avisa se quiser outra ordem.",
  "Se preferir outra ordem, me diz.",
  "Qualquer coisa, me fala.",
  "Aguardo seu retorno.",
  "Fico no aguardo.",
  "Deixo a escolha com você.",
];

const PASSAM = [
  'A correção do "É IA?" (#16369 e #16370) está pronta.',
  "site, cursos e É IA? respondem 200 com a proteção nova.",
  'Abri a issue "O botão ainda vende?" (#16555).',
  "## Por que aconteceu?\nTratei o caso como exceção.",
  "Comando usado: `git log --grep 'me avise?'`",
  "```\nPosso seguir?\n```\nSaída registrada.",
  "> Posso seguir?\nRegistrei a resposta na issue.",
  "Sigo com o padrão conservador; a premissa está na #16384.",
  "Pendências suas, no relatório: #16555 (botão do evento).",
  "Pedi ao revisor que confirme isso; essa sessão me avisa o horário.",
];

describe("pergunta em texto (#16629)", () => {
  it("acha as mensagens da tabela", () => {
    for (const message of DEVOLVIDAS) assert.ok(findEditorRequest(message), message);
  });

  it("ignora É IA?, título, citação, código e informação", () => {
    for (const message of PASSAM) assert.equal(findEditorRequest(message), null, message);
  });

  const notification = {
    type: "user",
    origin: { kind: "task-notification" },
    message: { content: "<task-notification>" },
  };
  const human = (content: string) => ({ type: "user", origin: { kind: "human" }, message: { content } });
  const turnEnd = { type: "system", subtype: "turn_duration" };

  function payload(entries: unknown[], extra: Record<string, unknown> = {}) {
    const path = join(tempRepo(), "t.jsonl");
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n"));
    return {
      session_id: SID,
      stop_hook_active: false,
      last_assistant_message: DEVOLVIDAS[0],
      transcript_path: path,
      ...extra,
    };
  }

  it("devolve o turno aberto por notificação, só uma vez", () => {
    const repoRoot = tempRepo(marker());
    const out = decideStop(payload([human("antigo"), turnEnd, notification]), { repoRoot, now: NOW });
    assert.equal(out?.decision, "block");
    assert.match(out!.reason, /Reescreva como informação/);
    assert.equal(decideStop(payload([notification], { stop_hook_active: true }), { repoRoot, now: NOW }), null);
  });

  it("resposta ao editor passa; fora da fase autônoma desta sessão também", () => {
    const entries = [turnEnd, human("por que me perguntou?")];
    assert.equal(decideStop(payload(entries), { repoRoot: tempRepo(marker()), now: NOW }), null);
    for (const m of [undefined, marker({ phase: "briefing" }), marker({ session_id: "outra" })]) {
      assert.equal(decideStop(payload([notification]), { repoRoot: tempRepo(m), now: NOW }), null);
    }
  });

  it("distingue editor de notificação no transcript", () => {
    const queued = (kind: string) => ({
      type: "attachment",
      attachment: { type: "queued_command", origin: { kind }, prompt: "texto" },
    });
    assert.equal(editorWroteThisTurn([notification, queued("human")]), true);
    assert.equal(editorWroteThisTurn([human("oi"), queued("task-notification")]), true);
    assert.equal(editorWroteThisTurn([human("oi"), turnEnd, queued("peer")]), false);
    assert.equal(editorWroteThisTurn([human("<command-message>diaria-overnight</command-message>")]), false);
    assert.equal(editorWroteThisTurn([{ type: "user", message: { content: [{ type: "tool_result" }] } }]), false);
  });
});

