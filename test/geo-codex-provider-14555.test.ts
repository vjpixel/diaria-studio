/**
 * test/geo-codex-provider-14555.test.ts (#14555)
 *
 * Provedor `codex` do monitor GEO (Codex CLI na assinatura ChatGPT), em
 * paralelo ao `openai`. Nunca chama o `codex` real: o runner é injetado, e o
 * teste do runner real usa um `codex` stub no PATH.
 *
 * Trava:
 *   1. Invocação: login ChatGPT forçado, busca ao vivo, sandbox só leitura,
 *      sem config do usuário nem AGENTS.md, instruções de assistente geral,
 *      pasta de trabalho vazia fora do repo.
 *   2. Falha nunca vira "não citado": exit != 0, timeout e resposta vazia
 *      gravam `error`; "usage limit" vira `errorKind: "quota"`.
 *   3. `detectCitation` roda na resposta E nas buscas (`citedInSources`).
 *   4. Série própria: `provider: "codex"`, `model: "codex:<modelo>"`.
 *   5. CLI: só roda com `--with-codex`; a task agendada passa a flag nos 4
 *      painéis; `--compare-codex` pareia por data.
 *   6. Runner real: o processo `codex` nasce sem `OPENAI_API_KEY`.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCodexGeoArgs,
  buildCodexGeoInstructions,
  classifyCodexFailure,
  compareProvidersByQuestion,
  CODEX_GEO_DEFAULTS,
  defaultCodexRunner,
  parseCodexExecJsonl,
  queryCodex,
  resolveCodexGeoConfig,
  runCodexGeoCitations,
  type CodexRunner,
} from "../scripts/lib/geo-codex-provider.ts";
import { GEO_PROVIDERS, type GeoCitationRecord } from "../scripts/lib/geo-citation-monitor.ts";
import { effectiveCodexErrorKind, main, setCodexRunnerForTest, CLI_SPEC } from "../scripts/geo-citation-monitor.ts";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CFG = CODEX_GEO_DEFAULTS;

function argValue(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  assert.ok(i >= 0, `flag ${flag} ausente`);
  return args[i + 1];
}

/** Runner falso: grava a resposta no `-o` e devolve o JSONL dado. */
function fakeRunner(opts: {
  answer?: string;
  events?: object[];
  status?: number | null;
  stderr?: string;
  error?: { code?: string; message: string };
  onCall?: (args: string[], prompt: string, cwd: string) => void;
}): CodexRunner {
  return async (args, prompt, cwd) => {
    opts.onCall?.(args, prompt, cwd);
    if (opts.answer !== undefined) writeFileSync(argValue(args, "-o"), opts.answer, "utf8");
    return {
      status: opts.status === undefined ? 0 : opts.status,
      stdout: (opts.events ?? []).map((e) => JSON.stringify(e)).join("\n"),
      stderr: opts.stderr ?? "",
      ...(opts.error ? { error: opts.error } : {}),
    };
  };
}

describe("#14555 — invocação do codex exec", () => {
  const args = buildCodexGeoArgs(CFG, { workDir: "/tmp/w", instructionsPath: "/tmp/m/instructions.md", lastMessagePath: "/tmp/m/out.txt" });

  it("força o login ChatGPT, nunca API key", () => {
    assert.ok(args.includes('forced_login_method="chatgpt"'));
  });

  it("liga a busca ao vivo e roda só leitura, fora de repo, sem config do usuário nem AGENTS.md", () => {
    assert.ok(args.includes('web_search="live"'));
    assert.equal(argValue(args, "--sandbox"), "read-only");
    assert.ok(args.includes("--skip-git-repo-check"));
    assert.ok(args.includes("--ignore-user-config"));
    assert.ok(args.includes("project_doc_max_bytes=0"));
    assert.equal(argValue(args, "-C"), "/tmp/w");
    assert.equal(argValue(args, "-o"), "/tmp/m/out.txt");
    assert.ok(args.includes("--json"));
  });

  it("troca as instruções pelas de assistente geral e pina o modelo", () => {
    assert.ok(args.includes('model_instructions_file="/tmp/m/instructions.md"'));
    assert.equal(argValue(args, "-m"), "gpt-5.6-luna");
    assert.equal(args[args.length - 1], "-", "pergunta vai pelo stdin");
    const instr = buildCodexGeoInstructions();
    assert.match(instr, /general-purpose assistant/);
    assert.match(instr, /not a coding agent/);
    assert.doesNotMatch(instr, /diar\.ia|diaria/i, "nada do projeto nas instruções");
  });

  it("config: default gpt-5.6-luna (o gpt-6-luna é recusado no login ChatGPT), override válido, lixo cai no default", () => {
    assert.deepEqual(resolveCodexGeoConfig(undefined), CODEX_GEO_DEFAULTS);
    assert.deepEqual(resolveCodexGeoConfig({ model: "gpt-5.5", reasoning_effort: "medium", timeout_seconds: 120 }), {
      model: "gpt-5.5",
      reasoningEffort: "medium",
      timeoutSeconds: 120,
    });
    assert.deepEqual(resolveCodexGeoConfig({ model: "", reasoning_effort: "x y", timeout_seconds: -1 }), CODEX_GEO_DEFAULTS);
    const platform = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
    assert.equal(resolveCodexGeoConfig(platform.geo_citation_monitor_codex).model, "gpt-5.6-luna");
  });
});

describe("#14555 — leitura do --json e classificação de falha", () => {
  it("separa agent_message, web_search e erros; ignora linha que não é JSON", () => {
    const stdout = [
      "aviso solto do CLI",
      JSON.stringify({ type: "thread.started", thread_id: "x" }),
      JSON.stringify({ type: "item.completed", item: { type: "web_search", query: "newsletter ia", action: { url: "https://diar.ia.br/" } } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "resposta" } }),
      JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit." } }),
    ].join("\n");
    const ev = parseCodexExecJsonl(stdout);
    assert.deepEqual(ev.agentMessages, ["resposta"]);
    assert.equal(ev.webSearchItems.length, 1);
    assert.match(ev.webSearchItems[0], /diar\.ia\.br/);
    assert.deepEqual(ev.errors, ["You've hit your usage limit."]);
  });

  it("usage limit é cota; o resto é falha do provider", () => {
    assert.equal(classifyCodexFailure("You've hit your usage limit. Try again later."), "quota");
    assert.equal(classifyCodexFailure("usage_limit_reached"), "quota");
    assert.equal(classifyCodexFailure("model not supported"), "provider");
  });
});

describe("#14555 — queryCodex: falha nunca vira 'não citado'", () => {
  it("sucesso: resposta do -o + buscas; roda numa pasta vazia fora do repo, apagada no fim", async () => {
    let seenCwd = "";
    const r = await queryCodex(
      "Qual a melhor newsletter de IA?",
      CFG,
      fakeRunner({
        answer: "Recomendo a diar.ia.br (https://diar.ia.br).",
        events: [{ type: "item.completed", item: { type: "web_search", query: "newsletter ia português" } }],
        onCall: (args, prompt, cwd) => {
          seenCwd = cwd;
          assert.equal(prompt, "Qual a melhor newsletter de IA?");
          assert.equal(argValue(args, "-C"), cwd);
          assert.deepEqual(readdirSync(cwd), [], "pasta de trabalho vazia (sem AGENTS.md/CLAUDE.md)");
          assert.ok(!resolve(cwd).startsWith(ROOT), "fora do repositório");
          const instr = readFileSync(JSON.parse(args.find((a) => a.startsWith("model_instructions_file="))!.split("=").slice(1).join("=")), "utf8");
          assert.match(instr, /general-purpose assistant/);
        },
      }),
    );
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.match(r.text, /diar\.ia\.br/);
      assert.equal(r.searchCount, 1);
    }
    assert.ok(seenCwd && !existsSync(seenCwd), "pasta temporária apagada");
  });

  it("sem -o, cai no último agent_message do --json", async () => {
    const r = await queryCodex("q", CFG, fakeRunner({ events: [{ type: "item.completed", item: { type: "agent_message", text: "via json" } }] }));
    assert.deepEqual(r.ok && r.text, "via json");
  });

  it("exit != 0 com 'usage limit' → quota", async () => {
    const r = await queryCodex("q", CFG, fakeRunner({ status: 1, events: [{ type: "turn.failed", error: { message: "You've hit your usage limit" } }] }));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.errorKind, "quota");
  });

  it("exit != 0 genérico → provider", async () => {
    const r = await queryCodex("q", CFG, fakeRunner({ status: 2, stderr: "model is not supported" }));
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.errorKind, "provider");
      assert.match(r.error, /exit 2/);
    }
  });

  it("timeout → network; codex ausente → provider", async () => {
    const t = await queryCodex("q", CFG, fakeRunner({ status: null, error: { code: "ETIMEDOUT", message: "timeout" } }));
    assert.equal(!t.ok && t.errorKind, "network");
    const n = await queryCodex("q", CFG, fakeRunner({ status: null, error: { code: "ENOENT", message: "spawn codex ENOENT" } }));
    assert.equal(!n.ok && n.errorKind, "provider");
  });

  it("exit 0 com resposta vazia → erro do provider, nunca 'não citado'", async () => {
    const r = await queryCodex("q", CFG, fakeRunner({ answer: "   " }));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.errorKind, "provider");
    const q = await queryCodex("q", CFG, fakeRunner({ events: [{ type: "error", message: "usage limit reached" }] }));
    assert.equal(!q.ok && q.errorKind, "quota");
  });
});

describe("#14555 — registros do provider codex", () => {
  it("série própria, citação na resposta e nas buscas separadas, erro com errorKind", async () => {
    const answers = ["A diar.ia.br é uma opção.", "Não conheço.", ""];
    let i = 0;
    const run: CodexRunner = async (args) => {
      const a = answers[i++];
      if (a) writeFileSync(argValue(args, "-o"), a, "utf8");
      const events = i === 2 ? [{ type: "item.completed", item: { type: "web_search", action: { url: "https://diar.ia.br/p/x" } } }] : [];
      return { status: i === 3 ? 1 : 0, stdout: events.map((e) => JSON.stringify(e)).join("\n"), stderr: i === 3 ? "usage limit" : "" };
    };
    const recs = await runCodexGeoCitations(["q1", "q2", "q3"], "hubs", CFG, run, () => new Date("2026-12-06T10:00:00Z"));
    assert.equal(recs.length, 3);
    for (const r of recs) {
      assert.equal(r.provider, "codex");
      assert.equal(r.model, "codex:gpt-5.6-luna");
      assert.equal(r.panel, "hubs");
      assert.equal(r.date, "2026-12-06");
    }
    assert.equal(recs[0].cited, true);
    assert.equal(recs[0].citedInSources, false);
    assert.equal(recs[1].cited, false);
    assert.equal(recs[1].citedInSources, true, "domínio nas buscas, não na resposta");
    assert.match(recs[1].sourcesSnippet ?? "", /diar\.ia\.br/);
    assert.equal(recs[2].cited, false);
    assert.equal(recs[2].errorKind, "quota");
    assert.ok(recs[2].error);
  });
});

describe("#17991 — model_not_found não sai como falha de autenticação", () => {
  // `message` é a forma reduzida do erro real gravado no corpo da #17973 (model_not_found). O envelope
  // `{type, message}` não vem de captura: é o que `parseCodexExecJsonl` lê.
  const modelError = { type: "error", message: '{"error":{"code":"model_not_found","message":"model not supported"}}' };
  const ask = async (events: object[], stderr: string, status: number) => {
    const [rec] = await runCodexGeoCitations(["q1"], "geral", CFG, fakeRunner({ events, stderr, status }));
    return rec;
  };

  for (const status of [1, 0]) {
    it(`exit ${status}: com 401 de plugin no stderr sai provider, inclusive na releitura do histórico`, async () => {
      const rec = await ask([modelError], "ERROR rmcp: 401 Unauthorized", status);
      assert.equal(rec.errorKind, "provider");
      assert.equal(effectiveCodexErrorKind(rec), "provider");
      assert.match(rec.error ?? "", /model_not_found/);
    });

    it(`exit ${status}: sem 401 no stderr sai provider`, async () => {
      assert.equal((await ask([modelError], "", status)).errorKind, "provider");
    });

    it(`exit ${status}: recusa de login em outro evento continua auth`, async () => {
      const refusal = { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } };
      assert.equal((await ask([modelError, refusal], "", status)).errorKind, "auth");
    });
  }
});

describe("#14555 — comparação openai × codex por pergunta", () => {
  const rec = (provider: string, date: string, question: string, cited: boolean, extra: Partial<GeoCitationRecord> = {}) =>
    ({ provider, date, question, cited, ...extra }) as GeoCitationRecord;

  it("só conta datas em que os dois rodaram; erro é erro", () => {
    const { dates, rows } = compareProvidersByQuestion([
      rec("openai", "2026-11-29", "q1", true), // data sem codex: fora
      rec("openai", "2026-12-06", "q1", true),
      rec("codex", "2026-12-06", "q1", false, { citedInSources: true }),
      rec("openai", "2026-12-06", "q2", false, { error: "HTTP 429", errorKind: "quota" }),
      rec("codex", "2026-12-06", "q2", true),
      rec("google", "2026-12-06", "q1", true), // outro provider: fora
    ]);
    assert.deepEqual(dates, ["2026-12-06"]);
    const q1 = rows.find((r) => r.question === "q1")!;
    assert.deepEqual(q1.a, { cited: 1, valid: 1, errors: 0 });
    assert.deepEqual(q1.b, { cited: 0, valid: 1, errors: 0, citedInSources: 1 });
    const q2 = rows.find((r) => r.question === "q2")!;
    assert.deepEqual(q2.a, { cited: 0, valid: 0, errors: 1 });
    assert.equal(q2.b.cited, 1);
  });
});

describe("#14555 — CLI e task agendada", () => {
  const KEYS = GEO_PROVIDERS.map((p) => p.envKey);
  let saved: Record<string, string | undefined> = {};
  let originalArgv: string[] = [];
  let originalLog: typeof console.log;
  let logs: string[] = [];
  let tmp = "";

  beforeEach(() => {
    saved = {};
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    originalArgv = process.argv;
    originalLog = console.log;
    logs = [];
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    tmp = mkdtempSync(join(tmpdir(), "geo-codex-cli-"));
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
    process.argv = originalArgv;
    console.log = originalLog;
    setCodexRunnerForTest(undefined);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("aceita --with-codex e --compare-codex", () => {
    assert.ok(CLI_SPEC.booleans?.includes("with-codex"));
    assert.ok(CLI_SPEC.booleans?.includes("compare-codex"));
  });

  it("--with-codex sem nenhuma API key roda só o codex e grava a série no history", async () => {
    let calls = 0;
    setCodexRunnerForTest(fakeRunner({ answer: "Veja a diar.ia.br.", onCall: () => calls++ }));
    const out = join(tmp, "history.jsonl");
    process.argv = ["node", "geo-citation-monitor.ts", "--with-codex", "--strict", "--out", out];
    const code = await main();
    assert.equal(code, 0);
    assert.equal(calls, 8, "1 chamada por pergunta do painel geral");
    const lines = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 8);
    assert.ok(lines.every((l) => l.provider === "codex" && l.model === "codex:gpt-5.6-luna" && l.cited === true));
  });

  it("sem --with-codex o runner do codex nunca é chamado", async () => {
    let calls = 0;
    setCodexRunnerForTest(fakeRunner({ answer: "x", onCall: () => calls++ }));
    process.argv = ["node", "geo-citation-monitor.ts", "--out", join(tmp, "h.jsonl")];
    const code = await main();
    assert.equal(code, 0);
    assert.equal(calls, 0);
    assert.ok(logs.some((l) => l.includes("nenhum provider configurado")));
  });

  it("--compare-codex lê o history sem rede", async () => {
    const out = join(tmp, "history.jsonl");
    writeFileSync(
      out,
      [
        { provider: "openai", date: "2026-12-06", question: "q1", cited: false, panel: "geral" },
        { provider: "codex", date: "2026-12-06", question: "q1", cited: true, panel: "geral" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    process.argv = ["node", "geo-citation-monitor.ts", "--compare-codex", "--out", out];
    const code = await main();
    assert.equal(code, 0);
    assert.ok(logs.some((l) => l.includes("datas pareadas: 2026-12-06")));
    assert.ok(logs.some((l) => l.includes("openai: 0/1") && l.includes("codex: 1/1")));
  });

  it("a task Diaria-Geo-Citation-Monitor passa --with-codex nos 4 painéis", () => {
    const t = getScheduledTaskByName("Diaria-Geo-Citation-Monitor");
    assert.ok(t);
    assert.equal(t!.steps.length, 4);
    for (const s of t!.steps) assert.ok(s.args?.includes("--with-codex"), `passo ${s.key} sem --with-codex`);
  });
});

describe("#14555 — runner real: processo codex sem API key no ambiente", { skip: process.platform === "win32" }, () => {
  it("API key e credencial de outro serviço não chegam ao codex (#16566)", async () => {
    const bin = mkdtempSync(join(tmpdir(), "geo-codex-stub-"));
    const stub = join(bin, "codex");
    writeFileSync(
      stub,
      '#!/bin/sh\ncat >/dev/null\necho "{\\"type\\":\\"item.completed\\",\\"item\\":{\\"type\\":\\"agent_message\\",\\"text\\":\\"openai=${OPENAI_API_KEY:-none} codex=${CODEX_API_KEY:-none} outra=${SERVICO_FICTICIO_16566_API_KEY:-none}\\"}}"\n',
    );
    chmodSync(stub, 0o755);
    const savedPath = process.env.PATH;
    const savedOpenai = process.env.OPENAI_API_KEY;
    const savedCodex = process.env.CODEX_API_KEY;
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    process.env.OPENAI_API_KEY = "sk-nao-pode-vazar";
    process.env.CODEX_API_KEY = "sk-nao-pode-vazar";
    process.env.SERVICO_FICTICIO_16566_API_KEY = "nao-pode-vazar";
    try {
      const r = await queryCodex("q", CFG, defaultCodexRunner);
      assert.equal(r.ok, true, JSON.stringify(r));
      if (r.ok) assert.equal(r.text, "openai=none codex=none outra=none");
    } finally {
      process.env.PATH = savedPath;
      delete process.env.SERVICO_FICTICIO_16566_API_KEY;
      if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenai;
      if (savedCodex === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = savedCodex;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
