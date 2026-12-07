/**
 * Lote Stack (ciclo 26w49):
 *   - #14843: item do Use Melhor da diária nunca desce ao Radar da Stack.
 *   - #14851: `publish-circle-stack.ts --swap URL_SAI --with URL_ENTRA` troca um
 *     item da seleção gravada (destaque e Radar), com avisos de abertura e stackNote.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { selectCircleStack } from "../scripts/lib/circle-stack-select.ts";
import type { WeeklyRawCandidate } from "../scripts/lib/weekly-linkedin-parse.ts";
import type { CircleStackItem, CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import { openingMentionsItem, swapCircleStackItem } from "../scripts/lib/circle-stack-swap.ts";
import { circleStackSwapIncoming, parseStoredCircleStackSelection, runCircleStack, type RunCircleStackDeps } from "../scripts/publish-circle-stack.ts";
import { STACK_INTEREST_PROFILE } from "../scripts/lib/circle-stack-select.ts";

const ROOT = resolve(import.meta.dirname, "..");

const cand = (over: Partial<WeeklyRawCandidate>): WeeklyRawCandidate => ({
  editionDate: "261202",
  url: `https://ex.com/${Math.random()}`,
  title: "Título neutro",
  body: "Corpo neutro.",
  why: "",
  kind: "section",
  category: "RADAR",
  section: "radar",
  ...over,
});

describe("selectCircleStack — Use Melhor nunca desce ao Radar (#14843)", () => {
  it("use_melhor sem link do fabricante não aparece no Radar (caso 26w49)", () => {
    const picks = selectCircleStack([
      cand({ kind: "destaque", section: "destaque", title: "Cursor ganha agentes" }),
      cand({
        url: "https://olhardigital.com.br/agente-skill-tarefa",
        section: "use_melhor",
        category: "USE MELHOR",
        title: "Como criar um agente de IA com skill e tarefa agendada",
      }),
      cand({
        url: "https://tecmundo.com.br/agente-chatgpt-carro",
        section: "use_melhor",
        category: "USE MELHOR",
        title: "Preso no trânsito? Veja como usar o agente de IA do ChatGPT para trabalhar de dentro do carro",
      }),
      cand({ url: "https://ex.com/radar-n8n", section: "radar", title: "n8n ganha conector novo" }),
    ]);
    const radar = picks.radar.map((c) => c.title);
    assert.ok(!radar.some((t) => /agente de IA/.test(t)), radar.join(" | "));
    assert.ok(radar.includes("n8n ganha conector novo"), radar.join(" | "));
    assert.equal(picks.useMelhor.length, 0, "sem link do fabricante também não entra no Use melhor");
  });

  it("use_melhor com link do fabricante segue no Use melhor", () => {
    const picks = selectCircleStack([
      cand({ url: "https://support.claude.com/en/articles/1", section: "use_melhor", title: "Claude Code no Cowork" }),
    ]);
    assert.deepEqual(picks.useMelhor.map((c) => c.title), ["Claude Code no Cowork"]);
    assert.equal(picks.radar.length, 0);
  });

  it("mesma URL no Use Melhor de um dia e no Radar de outro fica fora do Radar", () => {
    const url = "https://tecmundo.com.br/n8n-dicas";
    const picks = selectCircleStack([
      cand({ url, section: "use_melhor", title: "Dicas de n8n", editionDate: "261201" }),
      cand({ url, section: "radar", title: "Dicas de n8n e agentes", editionDate: "261203" }),
    ]);
    assert.equal(picks.radar.length, 0, picks.radar.map((c) => c.title).join(" | "));
  });

  it("lançamento sem link do fabricante segue descendo ao Radar (#11004 inalterado)", () => {
    const picks = selectCircleStack([
      cand({ url: "https://canaltech.com.br/ia/gemini-apps", section: "lancamentos", title: "Gemini ganha apps para agentes" }),
    ]);
    assert.deepEqual(picks.radar.map((c) => c.title), ["Gemini ganha apps para agentes"]);
  });
});

const item = (over: Partial<CircleStackItem>): CircleStackItem => ({
  editionDate: "261202",
  url: `https://ex.com/${Math.random()}`,
  title: "Item",
  body: "Corpo.",
  why: "",
  ...over,
});

function baseSelection(over: Partial<CircleStackSelection> = {}): CircleStackSelection {
  return {
    cycle: "26w49",
    contentWindow: ["261201", "261202"],
    destaques: [
      item({ url: "https://ex.com/d1", title: "D1 da semana", destaqueN: 1 }),
      item({ url: "https://ex.com/d2", title: "Seu rosto num nude falso? A UE proibiu os apps", destaqueN: 1 }),
    ],
    lancamentos: [],
    useMelhor: [],
    radar: [
      item({ url: "https://ex.com/r1", title: "Radar um", stackNote: "Nota um." }),
      item({ url: "https://ex.com/r2", title: "Radar dois", stackNote: "Nota dois." }),
    ],
    weeklyEditions: [],
    ...over,
  };
}

describe("swapCircleStackItem (#14851)", () => {
  it("troca de destaque: mesma posição, manual: true, aviso da abertura", () => {
    const sel = baseSelection({ opening: "Nesta semana, a UE e o D1 da semana." });
    const incoming = item({ url: "https://ex.com/claude", title: "Seu Claude sabota tarefas? A Anthropic diz que não", destaqueN: 2 });
    const res = swapCircleStackItem(sel, "https://ex.com/d2", incoming);
    assert.equal(res.section, "destaques");
    assert.equal(res.index, 1);
    assert.deepEqual(
      res.selection.destaques.map((d) => d.title),
      ["D1 da semana", "Seu Claude sabota tarefas? A Anthropic diz que não"],
    );
    assert.equal(res.selection.destaques[1].manual, true);
    assert.ok(res.warnings.some((w) => /abertura/.test(w) && /--manifest/.test(w)), res.warnings.join("\n"));
    assert.ok(!res.warnings.some((w) => /stackNote/.test(w)), "destaque não usa stackNote");
    assert.equal(sel.destaques[1].url, "https://ex.com/d2", "a seleção original não é mutada");
  });

  it("troca de Radar: item novo sem stackNote avisa; abertura que não cita o item não avisa", () => {
    const sel = baseSelection({ opening: "Abertura sobre outra coisa." });
    const res = swapCircleStackItem(sel, "https://ex.com/r1/", item({ url: "https://ex.com/r3", title: "Radar três" }));
    assert.equal(res.section, "radar");
    assert.deepEqual(res.selection.radar.map((r) => r.title), ["Radar três", "Radar dois"]);
    assert.ok(res.warnings.some((w) => /stackNote/.test(w) && /--manifest/.test(w)), res.warnings.join("\n"));
    assert.ok(!res.warnings.some((w) => /abertura/.test(w)), res.warnings.join("\n"));
  });

  it("abertura que cita o item do Radar que saiu avisa", () => {
    const sel = baseSelection({ opening: "Destaque para radar UM nesta semana." });
    const res = swapCircleStackItem(sel, "https://ex.com/r1", item({ url: "https://ex.com/r3", title: "Radar três" }));
    assert.ok(res.warnings.some((w) => /abertura/.test(w)), res.warnings.join("\n"));
    assert.equal(openingMentionsItem("x", { title: "" }), false);
  });

  it("recusa URL que sai ausente, URL que entra já presente ou descartada", () => {
    const sel = baseSelection({ excluded: [{ url: "https://ex.com/fora" }] });
    assert.throws(() => swapCircleStackItem(sel, "https://ex.com/nao-existe", item({ url: "https://ex.com/r3" })), /não está em nenhuma seção/);
    assert.throws(() => swapCircleStackItem(sel, "https://ex.com/r1", item({ url: "https://ex.com/d1" })), /já está na seleção/);
    assert.throws(() => swapCircleStackItem(sel, "https://ex.com/r1", item({ url: "https://ex.com/fora" })), /excluded/);
  });
});

describe("circleStackSwapIncoming (#14851)", () => {
  it("monta o item pelo toItem da seleção, preferindo a versão destaque", () => {
    const url = "https://anthropic.com/news/sabotage";
    const got = circleStackSwapIncoming(
      [
        cand({ url, section: "radar", title: "Versão radar" }),
        cand({ url, kind: "destaque", section: "destaque", destaqueN: 2, title: "Seu Claude sabota tarefas? A Anthropic diz que não" }),
      ],
      url,
      STACK_INTEREST_PROFILE,
    );
    assert.equal(got?.title, "Seu Claude sabota tarefas? A Anthropic diz que não");
    assert.equal(got?.destaqueN, 2);
    assert.equal(got?.titleOriginal, got?.title);
    assert.equal(circleStackSwapIncoming([], url, STACK_INTEREST_PROFILE), null);
  });
});

// ── caminho do main (runCircleStack) ────────────────────────────────────────

const RADAR_IN = "https://ex.com/radar-replit";
const EDITION_MD = [
  "**DESTAQUE 1 | 🚀 LANÇAMENTO**",
  "",
  "**[Cursor lança agentes em segundo plano para programação](https://cursor.com/blog/background-agents)**",
  "",
  "O Cursor passou a rodar agentes de programação em segundo plano.",
  "",
  "Por que isso importa:",
  "",
  "Quem constrói produto ganha um agente que trabalha sozinho.",
  "",
  "---",
  "",
  "**DESTAQUE 2 | 🚀 LANÇAMENTO**",
  "",
  "**[Lovable lança modo de agentes para apps](https://lovable.dev/blog/agent-mode)**",
  "",
  "A Lovable ganhou um modo de agentes para criar apps.",
  "",
  "Por que isso importa:",
  "",
  "Quem cria app sem código ganha um agente.",
  "",
  "---",
  "",
  "**📡 RADAR**",
  "",
  "**[n8n ganha conector de agentes com MCP](https://ex.com/radar-n8n)**",
  "O n8n passou a ter conector de agentes com MCP.",
  "",
  `**[Replit cria protótipo de app com agentes](${RADAR_IN})**`,
  "O Replit passou a criar protótipos de apps com agentes.",
  "",
].join("\n");

function setupRun() {
  const dataRoot = mkdtempSync(join(tmpdir(), "circle-stack-14851-"));
  const dir = join(dataRoot, "data", "editions", "261020");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), EDITION_MD, "utf8");
  const selectionPath = join(dataRoot, "data", "weekly", "26w43", "_internal", "circle-stack-selection.json");
  const deps: RunCircleStackDeps = {
    rootDir: ROOT,
    platformConfig: { circle_stack: { enabled: true } },
    env: {},
    translateCall: () => JSON.stringify({ items: [] }),
    send: async () => {
      throw new Error("não deveria enviar");
    },
    ghRun: () => ({ status: 0, stdout: "[]", stderr: "" }),
    topVideo: async () => null,
  };
  return { selectionPath, deps, base: ["--publish-monday", "261026", "--data-root", dataRoot, "--no-translate"] };
}

async function quiet<T>(fn: () => Promise<T>): Promise<string[]> {
  const warns: string[] = [];
  const [w, l] = [console.warn, console.log];
  console.warn = (...a: unknown[]) => void warns.push(a.join(" "));
  console.log = () => {};
  try {
    await fn();
  } finally {
    console.warn = w;
    console.log = l;
  }
  return warns;
}

describe("runCircleStack --swap/--with (#14851)", () => {
  it("troca o item do Radar na seleção gravada e avisa do stackNote", async () => {
    const t = setupRun();
    // 1ª rodada monta a seleção com só 1 item no Radar (o outro sai por um --swap).
    await quiet(() => runCircleStack(t.base, t.deps));
    const first = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    const out = first.radar.find((r) => r.url !== RADAR_IN);
    assert.ok(out, JSON.stringify(first.radar.map((r) => r.url)));
    // Abre espaço: tira o item que vai entrar, para a troca ser possível.
    first.radar = first.radar.filter((r) => r.url !== RADAR_IN);
    writeFileSync(t.selectionPath, JSON.stringify(first), "utf8");

    const warns = await quiet(() => runCircleStack([...t.base, "--swap", out.url, "--with", RADAR_IN], t.deps));
    const after = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    const swapped = after.radar.find((r) => r.url === RADAR_IN);
    assert.ok(swapped, JSON.stringify(after.radar.map((r) => r.url)));
    assert.equal(swapped.manual, true);
    assert.ok(!after.radar.some((r) => r.url === out.url));
    assert.ok(warns.some((w) => /stackNote/.test(w)), warns.join("\n"));
    // A seleção regravada segue válida para o parser.
    parseStoredCircleStackSelection(readFileSync(t.selectionPath, "utf8"), t.selectionPath, "26w43");
  });

  it("troca de destaque mantém a posição e marca manual", async () => {
    const t = setupRun();
    await quiet(() => runCircleStack(t.base, t.deps));
    const first = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    first.destaques = first.destaques.filter((d) => d.url !== "https://lovable.dev/blog/agent-mode");
    first.radar = first.radar.filter((r) => r.url !== "https://lovable.dev/blog/agent-mode");
    writeFileSync(t.selectionPath, JSON.stringify(first), "utf8");
    const out = first.destaques[0].url;
    await quiet(() => runCircleStack([...t.base, "--swap", out, "--with", "https://lovable.dev/blog/agent-mode"], t.deps));
    const after = JSON.parse(readFileSync(t.selectionPath, "utf8")) as CircleStackSelection;
    assert.equal(after.destaques[0].url, "https://lovable.dev/blog/agent-mode");
    assert.equal(after.destaques[0].manual, true);
    assert.equal(after.destaques[0].destaqueN, 2);
  });

  it("recusa --swap sem --with, com --publish, com --reselect e URL fora da semana", async () => {
    const t = setupRun();
    await quiet(() => runCircleStack(t.base, t.deps));
    await assert.rejects(runCircleStack([...t.base, "--swap", "https://ex.com/radar-n8n"], t.deps), /andam juntos/);
    await assert.rejects(
      runCircleStack([...t.base, "--swap", "https://ex.com/radar-n8n", "--with", RADAR_IN, "--publish"], t.deps),
      /--publish/,
    );
    await assert.rejects(
      runCircleStack([...t.base, "--swap", "https://ex.com/radar-n8n", "--with", RADAR_IN, "--reselect"], t.deps),
      /--reselect/,
    );
    await assert.rejects(
      quiet(() => runCircleStack([...t.base, "--swap", "https://ex.com/radar-n8n", "--with", "https://ex.com/nao-saiu"], t.deps)),
      /não saiu em nenhuma edição/,
    );
  });
});
