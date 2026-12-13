/**
 * test/claude-semanal-passes-15428.test.ts (#15428)
 *
 * Carimbos do humanizador e da Clarice no `02-draft.json` do Claude em Dia e
 * a checagem de folga do envio (`claudeSlotCurto`), que era só prosa no
 * SKILL.md do pacote semanal.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeSemanalPassesStatus,
  claudeSemanalSlot,
  claudeSemanalTextSha,
  markClaudeSemanalClarice,
  markClaudeSemanalHumanized,
} from "../scripts/lib/claude-semanal-passes.ts";
import { main } from "../scripts/claude-semanal-passes.ts";
import { resolveClaudeSemanalSendAt } from "../scripts/lib/claude-semanal.ts";

const WEEK = "261213"; // domingo
const T0 = new Date("2026-12-12T15:00:00Z");
const T1 = new Date("2026-12-12T15:20:00Z");

function draft(): Record<string, unknown> {
  return {
    week: WEEK,
    subject: "o que mudou",
    subject_options: ["o que mudou", "novidades"],
    intro: "Intro da semana.",
    sections: [
      {
        id: "novidades",
        items: [{ title: "Título", resumo: "Resumo do item.", como_usar: "Use assim.", url: "https://claude.com/x" }],
      },
    ],
  };
}

describe("carimbos dos passes (#15428)", () => {
  it("rascunho sem carimbo: faltam os dois passes", () => {
    assert.deepEqual(claudeSemanalPassesStatus(draft()), {
      humanizado: false,
      clarice: false,
      texto_mudou: false,
      clarice_indisponivel: null,
      falta: ["humanizador", "clarice"],
    });
  });

  it("humanizador e depois Clarice (que mexe no texto): nada falta", () => {
    const h = markClaudeSemanalHumanized(draft(), T0);
    assert.equal(h.humanizado_at, T0.toISOString());
    assert.deepEqual(claudeSemanalPassesStatus(h).falta, ["clarice"]);
    const corrigido = { ...h, intro: "Intro da semana, corrigida." };
    const c = markClaudeSemanalClarice(corrigido, T1);
    assert.equal(c.clarice_at, T1.toISOString());
    const st = claudeSemanalPassesStatus(c);
    assert.deepEqual(st.falta, []);
    assert.equal(st.texto_mudou, false);
  });

  it("texto que muda depois do carimbo invalida os dois passes (writer regravou copiando os carimbos)", () => {
    const c = markClaudeSemanalClarice(markClaudeSemanalHumanized(draft(), T0), T1);
    const reescrito = { ...c, sections: [{ id: "novidades", items: [{ title: "Outro", resumo: "Novo.", como_usar: "x", url: "https://claude.com/y" }] }] };
    const st = claudeSemanalPassesStatus(reescrito);
    assert.equal(st.texto_mudou, true);
    assert.deepEqual(st.falta, ["humanizador", "clarice"]);
  });

  it("url e selo não contam como mudança de texto", () => {
    const d = draft();
    const comSelo = structuredClone(d) as { sections: { items: Record<string, unknown>[] }[] };
    comSelo.sections[0].items[0].url = "https://claude.com/outra";
    comSelo.sections[0].items[0].plano_gratuito = { valor: "sim", trecho: "Available on the Free plan" };
    assert.equal(claudeSemanalTextSha(d), claudeSemanalTextSha(comSelo));
  });

  it("Clarice antes do humanizador é recusada", () => {
    assert.throws(() => markClaudeSemanalClarice(draft(), T1), /rode `humanized` antes/);
  });

  it("Clarice indisponível fica registrada com o motivo e segue faltando", () => {
    const c = markClaudeSemanalClarice(markClaudeSemanalHumanized(draft(), T0), T1, "MCP e REST fora");
    const st = claudeSemanalPassesStatus(c);
    assert.equal(st.clarice_indisponivel, "MCP e REST fora");
    assert.deepEqual(st.falta, ["clarice"]);
    // A Clarice de verdade depois limpa o registro.
    const ok = markClaudeSemanalClarice(c, T1);
    assert.equal(ok.clarice_indisponivel, undefined);
    assert.equal(claudeSemanalPassesStatus(ok).clarice_indisponivel, null);
  });

  it("humanizador de novo, que mudou o texto, zera a Clarice", () => {
    const c = markClaudeSemanalClarice(markClaudeSemanalHumanized(draft(), T0), T1);
    const h2 = markClaudeSemanalHumanized({ ...c, intro: "Intro da semana, humanizada de novo." }, T1);
    assert.equal(h2.clarice_at, undefined);
    assert.equal(h2.humanizado_at, T1.toISOString());
    assert.deepEqual(claudeSemanalPassesStatus(h2).falta, ["clarice"]);
  });

  it("carimbo humanized repetido na retomada, sem texto novo, não apaga a Clarice (#15532)", () => {
    const h = markClaudeSemanalHumanized(draft(), T0);
    const c = markClaudeSemanalClarice({ ...h, intro: "Intro da semana, corrigida." }, T1);
    const again = markClaudeSemanalHumanized(c, new Date("2026-12-12T16:00:00Z"));
    assert.equal(again.clarice_at, T1.toISOString());
    assert.equal(again.humanizado_at, T0.toISOString());
    assert.deepEqual(claudeSemanalPassesStatus(again).falta, []);
    // Clarice indisponível registrada também sobrevive ao carimbo repetido.
    const ind = markClaudeSemanalClarice(h, T1, "MCP e REST fora");
    const again2 = markClaudeSemanalHumanized(ind, T1);
    assert.deepEqual(again2.clarice_indisponivel, ind.clarice_indisponivel);
    assert.equal(claudeSemanalPassesStatus(again2).clarice_indisponivel, "MCP e REST fora");
  });
});

describe("folga do envio do Claude em Dia (#15428, era prosa: claudeSlotCurto)", () => {
  // Domingo 13/12/2026 08:00 BRT = 11:00Z.
  it("120 min ou mais = ok; menos = curto; horário passado = late", () => {
    assert.equal(claudeSemanalSlot(WEEK, "08:00", new Date("2026-12-13T09:00:00Z")).status, "ok");
    const curto = claudeSemanalSlot(WEEK, "08:00", new Date("2026-12-13T09:01:00Z"));
    assert.equal(curto.status, "curto");
    assert.equal(curto.claudeSlotCurto, true);
    assert.equal(curto.minutesFromNow, 119);
    assert.equal(curto.sendAt, "2026-12-13T11:00:00.000Z");
    const late = claudeSemanalSlot(WEEK, "08:00", new Date("2026-12-13T11:30:00Z"));
    assert.equal(late.status, "late");
    assert.equal(late.claudeSlotCurto, false);
  });

  it("`late` bate com o `late` do publicador na fronteira dos 10 min", () => {
    for (const iso of ["2026-12-13T10:50:00Z", "2026-12-13T10:50:30Z", "2026-12-13T10:49:59Z"]) {
      const now = new Date(iso);
      assert.equal(claudeSemanalSlot(WEEK, "08:00", now).late, resolveClaudeSemanalSendAt(WEEK, "08:00", now).late, iso);
    }
  });
});

describe("CLI claude-semanal-passes (#15428)", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "claude-semanal-passes-"));
    const dir = join(root, "data", "claude-semanal", WEEK, "_internal");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "02-draft.json");
    writeFileSync(path, JSON.stringify(draft()));
    writeFileSync(
      join(root, "platform.config.json"),
      JSON.stringify({ kit_claude_semanal: { audience_tag: "claude-semanal", audience_niveis: ["mantenedor"], send_time_brt: "08:00" } }),
    );
    const outs: string[] = [];
    const errs: string[] = [];
    const deps = { rootDir: root, now: () => T0, out: (s: string) => outs.push(s), err: (s: string) => errs.push(s) };
    return { root, path, outs, errs, deps };
  }

  it("status → humanized → clarice gravam no rascunho e a retomada lê o que falta", () => {
    const t = setup();
    try {
      assert.equal(main(["status", "--week", WEEK], t.deps), 0);
      assert.deepEqual(JSON.parse(t.outs.at(-1)!).falta, ["humanizador", "clarice"]);
      assert.equal(main(["clarice", "--week", WEEK], t.deps), 2, "Clarice antes do humanizador");
      assert.equal(main(["humanized", "--week", WEEK], t.deps), 0);
      assert.equal(JSON.parse(readFileSync(t.path, "utf8")).humanizado_at, T0.toISOString());
      assert.equal(main(["clarice", "--week", WEEK], t.deps), 0);
      assert.equal(main(["status", "--week", WEEK], t.deps), 0);
      assert.deepEqual(JSON.parse(t.outs.at(-1)!).falta, []);
      // O parse do publicador segue aceitando o rascunho carimbado (campos a mais são ignorados).
      const saved = JSON.parse(readFileSync(t.path, "utf8"));
      assert.equal(saved.intro, "Intro da semana.");
      assert.ok(saved.clarice_at);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("slot lê o horário do platform.config.json", () => {
    const t = setup();
    try {
      assert.equal(main(["slot", "--week", WEEK, "--now", "2026-12-13T10:00:00Z"], t.deps), 0);
      const r = JSON.parse(t.outs.at(-1)!);
      assert.equal(r.status, "curto");
      assert.equal(r.minutesFromNow, 60);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("rascunho ausente sai 1; uso errado sai 2; semana trocada sai 2", () => {
    const t = setup();
    try {
      assert.equal(main(["status", "--week", "261220"], t.deps), 1);
      assert.equal(main(["status"], t.deps), 2);
      assert.equal(main(["foo", "--week", WEEK], t.deps), 2);
      assert.equal(main(["status", "--week", "261220", "--path", t.path], t.deps), 2);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });
});
