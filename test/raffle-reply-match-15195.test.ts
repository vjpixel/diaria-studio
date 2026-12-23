/**
 * test/raffle-reply-match-15195.test.ts (#15195)
 *
 * Regressão: em 261210 (Neo, Windows) o passo 4.3 do §0-replies, escrito como
 * `npx tsx -e "` de várias linhas, saiu exit 0 sem executar nada — o acerto de
 * um leitor no concurso passaria sem número. O fix é (a) um CLI versionado que
 * SEMPRE imprime o veredito e (b) um guard que barra a forma multilinha nos
 * playbooks.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  decideReplyMatch,
  jsonlEntryToMatch,
  resolveIntentionalError,
} from "../scripts/raffle-reply-match.ts";
import { findMultilineTsxEval, MULTILINE_TSX_EVAL_SCAN_DIRS } from "../scripts/lib/multiline-tsx-eval-scan.ts";
import type { RaffleEntry } from "../scripts/lib/raffle-numbers.ts";

const root = resolve(import.meta.dirname, "..");
const ERR = { category: "ortografico", location: "D2", description: "OppenAI no lugar de OpenAI", correct_value: "OpenAI", wrong_value: "OppenAI" };

describe("resolveIntentionalError (#15195)", () => {
  it("--error-file vence o JSON local e o jsonl", () => {
    const r = resolveIntentionalError({ edition: "261209", errorFile: { description: "x" }, localJson: ERR, jsonlEntries: [] });
    assert.equal(r.source, "error_file");
  });
  it("JSON local vence o jsonl", () => {
    const r = resolveIntentionalError({
      edition: "261209",
      errorFile: null,
      localJson: ERR,
      jsonlEntries: [{ edition: "261209", error_type: "data", is_feature: true, correct_value: "1998" }],
    });
    assert.equal(r.source, "local_json");
    assert.equal(r.remoteFallback, false);
  });
  it("só o jsonl: converte a entry da edição certa", () => {
    const r = resolveIntentionalError({
      edition: "261209",
      errorFile: null,
      localJson: null,
      jsonlEntries: [
        { edition: "261208", error_type: "data", is_feature: true, correct_value: "1990" },
        { edition: "261209", error_type: "ortografico", is_feature: true, correct_value: "OpenAI", wrong_value: "OppenAI" },
      ],
    });
    assert.equal(r.source, "jsonl");
    assert.equal(r.error?.correct_value, "OpenAI");
  });
  it("jsonl com no_error: sem erro a casar, sinalizado", () => {
    const r = resolveIntentionalError({
      edition: "261209",
      errorFile: null,
      localJson: null,
      jsonlEntries: [{ edition: "261209", error_type: "none", is_feature: false, no_error: true }],
    });
    assert.equal(r.error, null);
    assert.equal(r.noError, true);
  });
  it("nada declarado: remote_fallback true (passo 4.2b)", () => {
    const r = resolveIntentionalError({ edition: "261209", errorFile: null, localJson: null, jsonlEntries: [] });
    assert.equal(r.source, "none");
    assert.equal(r.remoteFallback, true);
  });
  it("jsonlEntryToMatch prefere reveal a narrative e detail", () => {
    const m = jsonlEntryToMatch({ edition: "1", error_type: "x", is_feature: true, reveal: "R", narrative: "N", detail: "D" });
    assert.equal(m.description, "R");
  });
});

describe("decideReplyMatch (#15195)", () => {
  const resolved = { source: "local_json" as const, error: ERR, remoteFallback: false, noError: false };

  it("acerto aloca número novo e lista os anteriores do mesmo ciclo", () => {
    const registry: RaffleEntry[] = [
      { cycle: "2612", email: "ana@x.com", number: 1, edition: "261203", issued_at: "t" },
      { cycle: "2612", email: "bob@x.com", number: 2, edition: "261203", issued_at: "t" },
    ];
    const { verdict, registry: next } = decideReplyMatch({
      edition: "261209",
      replyBody: "Achei: escreveram OppenAI no segundo destaque.",
      resolved,
      allocate: { email: "Ana@X.com", registry, nowIso: "2026-12-10T00:00:00Z" },
    });
    assert.equal(verdict.hit, true);
    assert.equal(verdict.cycle, "2612");
    assert.deepEqual(verdict.allocation, { number: 3, is_new: true, previous_numbers: [1] });
    assert.equal(next?.length, 3);
  });

  it("reprocessar a mesma edição não realoca nem pede gravação", () => {
    const registry: RaffleEntry[] = [{ cycle: "2612", email: "ana@x.com", number: 4, edition: "261209", issued_at: "t" }];
    const { verdict, registry: next } = decideReplyMatch({
      edition: "261209",
      replyBody: "OppenAI!",
      resolved,
      allocate: { email: "ana@x.com", registry },
    });
    assert.deepEqual(verdict.allocation, { number: 4, is_new: false, previous_numbers: [] });
    assert.equal(next, null);
  });

  it("erro: sem alocação", () => {
    const { verdict, registry } = decideReplyMatch({
      edition: "261209",
      replyBody: "Obrigado pela edição!",
      resolved,
      allocate: { email: "ana@x.com", registry: [] },
    });
    assert.equal(verdict.hit, false);
    assert.equal(verdict.allocation, undefined);
    assert.equal(registry, null);
  });
});

describe("CLI raffle-reply-match.ts (#15195): sempre imprime o veredito", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "raffle-reply-15195-"));
    const ed = join(dir, "261209");
    mkdirSync(join(ed, "_internal"), { recursive: true });
    writeFileSync(join(ed, "_internal", "intentional-error.json"), JSON.stringify(ERR));
    const reply = join(dir, "reply.txt");
    writeFileSync(reply, "Oi!\nO erro é OppenAI, o certo é OpenAI.\n");
    const pass = join(dir, "captured-replies.json");
    writeFileSync(pass, JSON.stringify([{ thread_id: "t1", from: "Leitor <leitor@x.com>" }]));
    return { dir, ed, reply, pass, jsonl: join(dir, "none.jsonl"), registry: join(dir, "raffle-numbers.json") };
  }
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", join(root, "scripts", "raffle-reply-match.ts"), ...args], {
      cwd: root,
      encoding: "utf8",
    });

  it("cenário da issue (261209): acerto aloca, grava e imprime o número", () => {
    const s = setup();
    const r = run(["--edition", "261209", "--edition-dir", s.ed, "--reply-file", s.reply, "--jsonl", s.jsonl, "--allocate", "--in", s.pass, "--thread-id", "t1", "--registry", s.registry]);
    assert.equal(r.status, 0, r.stderr);
    const v = JSON.parse(r.stdout.trim());
    assert.equal(v.hit, true);
    assert.equal(v.cycle, "2612");
    assert.equal(v.allocation.number, 1);
    const saved = JSON.parse(readFileSync(s.registry, "utf8"));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].email, "leitor@x.com");
  });

  it("sem acerto também imprime (saída vazia nunca é veredito)", () => {
    const s = setup();
    writeFileSync(s.reply, "Adorei a edição.");
    const out = execFileSync(process.execPath, ["--import", "tsx", join(root, "scripts", "raffle-reply-match.ts"), "--edition", "261209", "--edition-dir", s.ed, "--reply-file", s.reply, "--jsonl", s.jsonl], { cwd: root, encoding: "utf8" });
    const v = JSON.parse(out.trim());
    assert.equal(v.hit, false);
    assert.equal(v.error_source, "local_json");
  });

  it("registro ilegível: exit 1 e não sobrescreve", () => {
    const s = setup();
    writeFileSync(s.registry, "{ corrompido");
    const r = run(["--edition", "261209", "--edition-dir", s.ed, "--reply-file", s.reply, "--jsonl", s.jsonl, "--allocate", "--in", s.pass, "--thread-id", "t1", "--registry", s.registry]);
    assert.equal(r.status, 1);
    assert.equal(readFileSync(s.registry, "utf8"), "{ corrompido");
  });

  it("argumento inválido: exit 2", () => {
    const r = run(["--edition", "2612"]);
    assert.equal(r.status, 2);
  });
});

describe("findMultilineTsxEval (#15195)", () => {
  it("pega a forma da issue e ignora -e de uma linha", () => {
    const md = [
      'npx tsx -e "',
      "import { cycleFromEdition } from './scripts/lib/raffle-numbers.ts';",
      '"',
      "npx tsx -e \"import { x } from './y.ts'; console.log(x)\"",
      "  npx tsx --eval '  ",
    ].join("\n");
    assert.deepEqual(findMultilineTsxEval(md), [1, 5]);
  });

  it("pega o código que começa na linha do -e e não fecha a aspa", () => {
    const md = [
      `npx tsx -e "import { a } from './a.ts';`,
      `console.log(a)"`,
      `x=$(npx tsx -e "import { b } from './b.ts'; console.log(b)" 2>/dev/null)`,
      `npx tsx -e "console.log(\\"ok\\")"`,
      `npx tsx -e "console.log(\\"aberta)`,
      "use `npx tsx -e` só numa linha",
    ].join("\n");
    assert.deepEqual(findMultilineTsxEval(md), [1, 5]);
  });

  it("em aspa simples a barra não escapa: a aspa depois dela fecha (regressão)", () => {
    assert.deepEqual(findMultilineTsxEval(String.raw`npx tsx -e 'console.log(1)\'`), []);
  });

  it("as formas que o §0-replies e o Stage 4 usavam são pegas (regressão)", () => {
    const replies = ['      npx tsx -e "', "        import { matchesIntentionalError } from './scripts/lib/raffle-numbers.ts';", '      "'].join("\n");
    const stage4 = ['  npx tsx -e "', "    import { buildWhatsappEditionUrl } from './scripts/lib/newsletter-render-html.ts';", '  "'].join("\n");
    assert.deepEqual(findMultilineTsxEval(replies), [1]);
    assert.deepEqual(findMultilineTsxEval(stage4), [1]);
  });
});

describe("playbooks apontam os CLIs versionados (#15195)", () => {
  it("§0-replies passos 4.3/4.4 usam scripts/raffle-reply-match.ts, com --allocate", () => {
    const replies = readFileSync(join(root, ".claude/agents/orchestrator-stage-0-replies.md"), "utf8");
    const step4 = replies.slice(replies.indexOf("\n4. Para **cada** resposta"), replies.indexOf("\n5. **Apresentar no gate**"));
    assert.ok(step4.length > 0, "passo 4 do §0-replies não encontrado");
    assert.ok(step4.includes("npx tsx scripts/raffle-reply-match.ts --edition"), "passo 4.3 sem o CLI");
    assert.ok(step4.includes("--allocate --in"), "passo 4.4 sem o --allocate do CLI");
    assert.doesNotMatch(step4, /allocateRaffleNumber\(loadRaffleRegistry/, "passo 4.4 ainda manda montar a alocação à mão");
  });

  it("Stage 4 §4c.1b/§4c.1c usam o runner stage-4-local-run.ts (#14599), que roda scripts/stage4-d1-previews.ts", () => {
    const s4 = readFileSync(join(root, ".claude/agents/orchestrator-stage-4.md"), "utf8");
    const sec = s4.slice(s4.indexOf("**4c.1b"), s4.indexOf("**4c.2"));
    assert.ok(sec.length > 0, "§4c.1b..§4c.2 não encontrado");
    assert.ok(sec.includes("npx tsx scripts/stage-4-local-run.ts --block d1-previews --edition-dir {EDITION_DIR}"));
    assert.ok(!sec.includes("corpo_d1_json_stringificado"), "§4c.1c ainda interpola o corpo do D1 no código");
    // o comando avulso (fallback) segue apontando o CLI versionado, nunca um `npx tsx -e`
    const fallback = readFileSync(join(root, "context/orchestrator-stage-4-fallback.md"), "utf8");
    assert.ok(fallback.includes("npx tsx scripts/stage4-d1-previews.ts --edition-dir {EDITION_DIR}"));
  });
});

/**
 * Ocorrências ainda em `.claude/` (escrita negada no overnight agendado,
 * #11255): catraca. Nova ocorrência falha; ocorrência corrigida tem de sair
 * daqui (o teste falha se a lista ficar defasada).
 */
const KNOWN_PENDING_15195: Record<string, number> = {};

function listMd(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "worktrees" || name === "node_modules") continue;
    if (statSync(p).isDirectory()) out.push(...listMd(p));
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

describe("playbooks sem `npx tsx -e` multilinha (#15195)", () => {
  it("nenhuma ocorrência fora da catraca, e a catraca não está defasada", () => {
    const found: Record<string, number> = {};
    for (const d of MULTILINE_TSX_EVAL_SCAN_DIRS) {
      for (const f of listMd(join(root, d))) {
        const n = findMultilineTsxEval(readFileSync(f, "utf8")).length;
        if (n > 0) found[relative(root, f).split("\\").join("/")] = n;
      }
    }
    assert.deepEqual(
      found,
      KNOWN_PENDING_15195,
      "Use um script versionado (npx tsx scripts/X.ts) ou -e de UMA linha: no Windows o -e multilinha sai 0 sem executar (#15195).",
    );
  });
});
