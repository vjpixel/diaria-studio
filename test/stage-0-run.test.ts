/**
 * test/stage-0-run.test.ts (#5415, incremento 1/3)
 *
 * Cobre `scripts/stage-0-run.ts` — o orquestrador determinístico do Stage 0
 * (Preflight) do orchestrator diar.ia.br. Mesmo padrão de
 * `test/audience-run.test.ts`/`test/clarice-novos-run.test.ts`: `exec`/
 * `execAsync` são fakes injetados (nenhum spawn real, nenhuma rede real,
 * nenhum `data/` real tocado) — os testes verificam RESULTADO (exit code,
 * shape do JSON) e a SEQUÊNCIA/ARGS dos passos que importam.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import {
  runStage0,
  facebookVerifyGate,
  prevSocialStatusNote,
  parseStage0RunArgs,
  editionIsoFromAammdd,
  isoDateOnly,
  subtractDaysIso,
  captureSinceHoursForEdition,
  parseStepJson,
  Stage0Abort,
  type Stage0RunDeps,
  type ExecFn,
  type AsyncExecFn,
  type StepResult,
} from "../scripts/stage-0-run.ts";
import { DEFAULT_WINDOW_DAYS } from "../scripts/lib/research-window.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(stdout = "{}"): StepResult {
  return { code: 0, stdout, stderr: "" };
}
function fail(code = 1, stderr = "erro"): StepResult {
  return { code, stdout: "", stderr };
}

/** Fake exec dispatcher — casa pelo NOME DO ARQUIVO (basename) do script,
 * não pelo path relativo inteiro, pra os testes não quebrarem se o script
 * mudar de subdiretório. Handlers ausentes caem no default (sucesso, `{}`). */
function makeFakeExec(handlers: Record<string, (args: string[]) => StepResult> = {}) {
  const calls: Array<{ script: string; args: string[] }> = [];
  const exec: ExecFn = (script, args) => {
    calls.push({ script, args });
    const base = script.split("/").pop() ?? script;
    const handler = handlers[base];
    return handler ? handler(args) : ok("{}");
  };
  return { exec, calls };
}

function makeFakeExecAsync(handlers: Record<string, (args: string[]) => StepResult> = {}) {
  const calls: Array<{ script: string; args: string[] }> = [];
  const execAsync: AsyncExecFn = async (script, args) => {
    calls.push({ script, args });
    const base = script.split("/").pop() ?? script;
    const handler = handlers[base];
    return handler ? handler(args) : ok("{}");
  };
  return { execAsync, calls };
}

function baseDeps(overrides: Partial<Stage0RunDeps> = {}): Stage0RunDeps {
  const { exec } = makeFakeExec();
  const { execAsync } = makeFakeExecAsync();
  return {
    rootDir: "/fake-root",
    now: () => new Date("2026-04-23T08:00:00Z"),
    exec,
    execAsync,
    existsSync: () => false,
    mkdirSync: () => {},
    writeFile: (p) => {
      throw new Error(`writeFile não mockado: ${p}`);
    },
    readFile: (p) => {
      if (p.endsWith("platform.config.json")) {
        return JSON.stringify({ newsletter_auto_capture: { enabled: false, senders: [], since_hours: 48 } });
      }
      throw new Error(`readFile não mockado: ${p}`);
    },
    ...overrides,
  };
}

/** Um exec "feliz" mínimo que faz `find-current-edition --resolve` devolver
 * um path fixo, e todo o resto responder sucesso genérico — usado como base
 * pros testes de fase `continue` que não precisam customizar quase nada. */
function happyExecHandlers(overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
  return {
    "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260423\n", stderr: "" }),
    "refresh-dedup.ts": () => ok(JSON.stringify({ new_posts: 2, most_recent_date: "2026-04-22" })),
    "check-invariants.ts": () => ok(JSON.stringify({ passed: true, violations: [] })),
    "capture-stage-usage.ts": () => ok(JSON.stringify({ source: "ok" })),
    "find-pending-issue-drafts.ts": () => ok("[]"),
    "find-last-edition-with-fb.ts": () => ({ code: 0, stdout: "data/editions/2604/260422\n", stderr: "" }),
    "find-last-edition-with-kit.ts": () => ({ code: 0, stdout: "", stderr: "" }),
    "check-prev-social-status.ts": () => ok(JSON.stringify({ findings: [], total: 0 })),
    ...overrides,
  };
}

function happyExecAsyncHandlers(overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
  return {
    "merge-local-pending.ts": () => ok(JSON.stringify({ pending_found: 0, editions: [] })),
    "sync-eia-used.ts": () => ok(JSON.stringify({ scanned: 3, added: 0, already_present: 3, skipped_no_meta: 0 })),
    "check-dedup-freshness.ts": () => ok(JSON.stringify({ ok: true, most_recent: "2026-04-22", age_hours: 12 })),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Funções puras — datas
// ---------------------------------------------------------------------------

describe("editionIsoFromAammdd", () => {
  it("converte AAMMDD para YYYY-MM-DD", () => {
    assert.equal(editionIsoFromAammdd("260423"), "2026-04-23");
  });
  it("lança Stage0Abort em formato inválido", () => {
    assert.throws(() => editionIsoFromAammdd("abc"), Stage0Abort);
    assert.throws(() => editionIsoFromAammdd("2604234"), Stage0Abort);
  });
});

describe("isoDateOnly / subtractDaysIso", () => {
  it("isoDateOnly trunca pra data", () => {
    assert.equal(isoDateOnly(new Date("2026-04-23T14:32:00Z")), "2026-04-23");
  });
  it("subtractDaysIso subtrai em UTC", () => {
    assert.equal(subtractDaysIso("2026-04-23", 4), "2026-04-19");
    assert.equal(subtractDaysIso("2026-04-01", 3), "2026-03-29");
  });
});

describe("DEFAULT_WINDOW_DAYS (#16603)", () => {
  it("é 4, sem depender do dia da semana", () => {
    assert.equal(DEFAULT_WINDOW_DAYS, 4);
  });
});

describe("captureSinceHoursForEdition (#9584)", () => {
  it("edição de segunda/terça alarga o since_hours até a janela de pesquisa (4 dias → 96h)", () => {
    assert.equal(captureSinceHoursForEdition("2026-10-05", 4, 48), 96); // seg (edição 261005, caso da issue)
    assert.equal(captureSinceHoursForEdition("2026-10-06", 4, 48), 96); // ter
  });
  it("edição de quarta a sexta mantém o since_hours configurado (48h)", () => {
    assert.equal(captureSinceHoursForEdition("2026-10-07", 3, 48), 48); // qua
    assert.equal(captureSinceHoursForEdition("2026-10-08", 3, 48), 48); // qui
    assert.equal(captureSinceHoursForEdition("2026-10-09", 3, 48), 48); // sex
    // Mesmo que window_days venha 4 (override/fallback), quarta-sexta não alarga.
    assert.equal(captureSinceHoursForEdition("2026-10-07", 4, 48), 48);
  });
  it("nunca encolhe: since_hours configurado maior que a janela continua valendo", () => {
    assert.equal(captureSinceHoursForEdition("2026-10-05", 4, 168), 168);
  });
  it("window_days inválido cai no since_hours configurado", () => {
    assert.equal(captureSinceHoursForEdition("2026-10-05", 0, 48), 48);
    assert.equal(captureSinceHoursForEdition("2026-10-05", Number.NaN, 48), 48);
  });
});

// ---------------------------------------------------------------------------
// parseStepJson
// ---------------------------------------------------------------------------

describe("parseStepJson", () => {
  it("parseia JSON puro", () => {
    assert.deepEqual(parseStepJson('{"a":1}'), { a: 1 });
  });
  it("ignora prefixo antes do primeiro { ou [", () => {
    assert.deepEqual(parseStepJson('log line\n{"a":1}'), { a: 1 });
  });
  it("stdout vazio -> undefined", () => {
    assert.equal(parseStepJson(""), undefined);
  });
  it("JSON inválido -> undefined (nunca lança)", () => {
    assert.equal(parseStepJson("{not json"), undefined);
  });
});

// ---------------------------------------------------------------------------
// parseStage0RunArgs
// ---------------------------------------------------------------------------

describe("parseStage0RunArgs", () => {
  it("phase default é preflight", () => {
    const o = parseStage0RunArgs(["--edition", "260423"]);
    assert.equal(o.phase, "preflight");
    assert.equal(o.edition, "260423");
    assert.equal(o.autoApprove, false);
    assert.equal(o.preGate, false);
  });

  it("--edition ausente -> Stage0Abort", () => {
    assert.throws(() => parseStage0RunArgs([]), Stage0Abort);
  });

  it("--edition mal formado -> Stage0Abort", () => {
    assert.throws(() => parseStage0RunArgs(["--edition", "abc"]), Stage0Abort);
  });

  it("--phase inválido -> Stage0Abort", () => {
    assert.throws(() => parseStage0RunArgs(["--edition", "260423", "--phase", "bogus"]), Stage0Abort);
  });

  it("--phase continue sem --mcp-chrome/--mcp-gmail -> Stage0Abort", () => {
    assert.throws(() => parseStage0RunArgs(["--edition", "260423", "--phase", "continue"]), Stage0Abort);
    assert.throws(
      () => parseStage0RunArgs(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true"]),
      Stage0Abort,
    );
  });

  // REGRESSÃO #11225: a Beehiiv é só arquivo histórico — o ping do MCP dela
  // saiu do Stage 0 e `--mcp-beehiiv` deixou de ser exigido pela fase continue.
  it("--phase continue sem --mcp-beehiiv é válido (Beehiiv opcional, #11225)", () => {
    const o = parseStage0RunArgs(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"]);
    assert.equal(o.mcpChrome, true);
    assert.equal(o.mcpGmail, true);
    assert.equal(o.mcpBeehiiv, undefined);
  });

  it("--phase continue com os 3 --mcp-* -> parseia bools (--mcp-beehiiv segue aceito por compat)", () => {
    const o = parseStage0RunArgs([
      "--edition",
      "260423",
      "--phase",
      "continue",
      "--mcp-chrome",
      "true",
      "--mcp-gmail",
      "false",
      "--mcp-beehiiv",
      "true",
      "--auto-approve",
      "--pre-gate",
      "--window-days",
      "5",
    ]);
    assert.equal(o.mcpChrome, true);
    assert.equal(o.mcpGmail, false);
    assert.equal(o.mcpBeehiiv, true);
    assert.equal(o.autoApprove, true);
    assert.equal(o.preGate, true);
    assert.equal(o.windowDays, 5);
  });

  it("--mcp-chrome com valor inválido -> Stage0Abort", () => {
    assert.throws(
      () => parseStage0RunArgs(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "yes", "--mcp-gmail", "true", "--mcp-beehiiv", "true"]),
      Stage0Abort,
    );
  });

  it("--window-days não-inteiro -> Stage0Abort", () => {
    assert.throws(() => parseStage0RunArgs(["--edition", "260423", "--window-days", "abc"]), Stage0Abort);
    assert.throws(() => parseStage0RunArgs(["--edition", "260423", "--window-days", "0"]), Stage0Abort);
  });
});

// ---------------------------------------------------------------------------
// runStage0 — fase "preflight" (reconnaissance, zero escrita)
// ---------------------------------------------------------------------------

describe("runStage0 --phase preflight", () => {
  it("#16603: sem --window-days numa quinta, a janela é de 4 dias", async () => {
    const { exec } = makeFakeExec({
      "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260424\n", stderr: "" }),
      "check-cloudflare-token.ts": () => ok(),
      "clarice-healthcheck.ts": () => ok(),
      "preflight-external-locks.ts": () => ok(),
    });
    const result = await runStage0(["--edition", "260424", "--now", "2026-04-23T08:00:00Z"], baseDeps({ exec }));
    assert.equal(result.windowDays, 4);
    assert.equal(result.cutoffIso, "2026-04-19");
  });

  it("resolve EDITION_DIR/datas e pede os 2 pings MCP (sem Beehiiv, #11225), sem tocar log-event/mkdir/stage-status/0b-bis", async () => {
    const mkdirCalls: string[] = [];
    const { exec, calls } = makeFakeExec({
      "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260423\n", stderr: "" }),
      "check-cloudflare-token.ts": () => ok(),
      "clarice-healthcheck.ts": () => ok(),
      "preflight-external-locks.ts": () => ok(),
    });
    const deps = baseDeps({ exec, mkdirSync: (p) => mkdirCalls.push(p) });

    const result = await runStage0(["--edition", "260423", "--window-days", "4", "--now", "2026-04-23T08:00:00Z"], deps);

    assert.equal(result.code, 0);
    assert.equal(result.phase, "preflight");
    assert.equal(result.editionDir, "data/editions/2604/260423");
    assert.equal(result.editionIso, "2026-04-23");
    assert.equal(result.anchorIso, "2026-04-23");
    assert.equal(result.cutoffIso, "2026-04-19");
    assert.equal(result.windowDays, 4);
    assert.equal(result.clariceRest, true);
    assert.equal(result.cloudflareTokenOk, true);
    assert.ok(result.needsMcpProbes);
    assert.match(result.needsMcpProbes!.chrome, /tabs_context_mcp/);
    assert.match(result.needsMcpProbes!.gmail, /list_labels/);
    assert.deepEqual(Object.keys(result.needsMcpProbes!).sort(), ["chrome", "gmail"], "Beehiiv não é mais sondada (#11225)");
    assert.deepEqual(result.pendingAgentDispatch, []);
    assert.deepEqual(result.pendingHumanDecision, []);
    assert.ok(result.delegatedSteps.some((s) => s.startsWith("0n")));
    assert.ok(result.delegatedSteps.some((s) => s.startsWith("0-replies")));

    // Zero escrita — mkdir nunca chamado, log-event/stage-status/preflight-state
    // nunca disparados na fase de reconnaissance.
    assert.equal(mkdirCalls.length, 0);
    assert.ok(!calls.some((c) => c.script.includes("log-event")));
    assert.ok(!calls.some((c) => c.script.includes("update-stage-status")));
    assert.ok(!calls.some((c) => c.script.includes("preflight-state")));
    assert.ok(!calls.some((c) => c.script.includes("fetch-newsletter-threads")));
  });

  it("sinaliza clariceRest=false / cloudflareTokenOk=false quando os checks HTTPS falham (fail-soft, nunca aborta)", async () => {
    const { exec } = makeFakeExec({
      "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260423\n", stderr: "" }),
      "check-cloudflare-token.ts": () => fail(1),
      "clarice-healthcheck.ts": () => fail(2),
      "preflight-external-locks.ts": () => fail(1),
      "render-halt-banner.ts": () => ok("banner text"),
    });
    const deps = baseDeps({ exec });
    const result = await runStage0(["--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.clariceRest, false);
    assert.equal(result.cloudflareTokenOk, false);
  });

  it("#17306: pasta real de data/ não liberada só avisa, e o runner nunca aplica", async () => {
    const run = async (code: number) => {
      const { exec, calls } = makeFakeExec(happyExecHandlers({
        "setup-data-permission.ts": () => ({ code, stdout: "", stderr: code ? "X não está liberada" : "" }),
      }));
      // Na fase de sondagem nem roda: o aviso sairia duas vezes.
      await runStage0(["--edition", "260423"], baseDeps({ exec }));
      assert.equal(calls.some((c) => c.script.includes("setup-data-permission")), false);
      const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
      const result = await runStage0(
        ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
        baseDeps({ exec, execAsync, writeFile: () => {} }),
      );
      assert.equal(result.code, 0);
      assert.deepEqual(calls.filter((c) => c.script.includes("setup-data-permission")).map((c) => c.args), [["--check"]]);
      return result.notes.some((n) => n.includes("X não está liberada"));
    };
    assert.equal(await run(1), true);
    assert.equal(await run(0), false);
  });

  it("#17306: sem as regras deny, o aviso fala de credencial legível e não bloqueia", async () => {
    const stderr = "X está liberada, mas faltam no settings do projeto as regras deny Y";
    const { exec } = makeFakeExec(happyExecHandlers({
      "setup-data-permission.ts": () => ({ code: 1, stdout: "", stderr }),
    }));
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      baseDeps({ exec, execAsync, writeFile: () => {} }),
    );
    assert.equal(result.code, 0);
    const note = result.notes.find((n) => n.includes(stderr));
    assert.match(note ?? "", /credenciais de data\/ podem ficar legíveis/);
    assert.doesNotMatch(note ?? "", /pedir aprovação/);
  });

  it("sonda o MCP clarice pelo headersHelper e sinaliza clariceMcp=false com REST saudável (#11312)", async () => {
    const { exec, calls } = makeFakeExec({
      "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260423\n", stderr: "" }),
      "clarice-healthcheck.ts": (args) =>
        args.includes("--mcp")
          ? { code: 2, stdout: JSON.stringify({ ok: false, error: "Erro: a API da Clarice retornou HTTP 401." }), stderr: "" }
          : ok(JSON.stringify({ ok: true })),
    });
    const result = await runStage0(["--edition", "260423"], baseDeps({ exec }));
    assert.equal(result.code, 0, "MCP degradado é warn, nunca aborta");
    assert.equal(result.clariceRest, true);
    assert.equal(result.clariceMcp, false);
    const mcpCall = calls.find((c) => c.script.includes("clarice-healthcheck") && c.args.includes("--mcp"));
    assert.ok(mcpCall, "Stage 0 precisa sondar o MCP, não só o REST");
    assert.ok(mcpCall!.args.includes("--via-headers-helper"), "probe usa a key do headersHelper, como o Claude Code");
    assert.ok(result.notes.some((n) => /MCP clarice falhou.*401/.test(n)));
  });
});

// ---------------------------------------------------------------------------
// runStage0 — fase "continue" (execução real)
// ---------------------------------------------------------------------------

describe("runStage0 --phase continue — caminho feliz", () => {
  it("roda a sequência completa e devolve code 0, sem pendências", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync, calls: asyncCalls } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const argv = [
      "--edition",
      "260423",
      "--phase",
      "continue",
      "--mcp-chrome",
      "true",
      "--mcp-gmail",
      "true",
      "--mcp-beehiiv",
      "true",
    ];
    const result = await runStage0(argv, deps);

    assert.equal(result.code, 0);
    assert.equal(result.phase, "continue");
    assert.equal(result.editionDir, "data/editions/2604/260423");
    assert.deepEqual(result.pendingAgentDispatch, []);
    assert.deepEqual(result.pendingHumanDecision, []);
    assert.equal(result.haltRequired, undefined);

    // preflight-state recebeu os 5 sinais corretos.
    const preflightStateCall = calls.find((c) => c.script.includes("preflight-state"));
    assert.ok(preflightStateCall);
    assert.ok(preflightStateCall!.args.includes("--chrome-mcp"));
    assert.ok(preflightStateCall!.args.includes("true"));
    // #11312: o sinal do MCP clarice também é persistido.
    const mcpIdx = preflightStateCall!.args.indexOf("--clarice-mcp");
    assert.ok(mcpIdx >= 0, "preflight-state precisa receber --clarice-mcp");
    assert.equal(preflightStateCall!.args[mcpIdx + 1], "true");

    // refresh-dedup e maintain-valid-editions-window rodaram.
    assert.ok(calls.some((c) => c.script.includes("refresh-dedup")));
    const maintainCall = calls.find((c) => c.script.includes("maintain-valid-editions-window"));
    assert.ok(maintainCall);
    assert.ok(maintainCall!.args.includes("--current"));
    assert.ok(maintainCall!.args.includes("260423"));

    // batch paralelo rodou os 4 (beehiiv-sync saiu no #14114).
    assert.ok(asyncCalls.some((c) => c.script.includes("merge-local-pending")));
    assert.ok(asyncCalls.some((c) => c.script.includes("sync-eia-used")));
    assert.ok(asyncCalls.some((c) => c.script.includes("check-dedup-freshness")));
    assert.ok(asyncCalls.some((c) => c.script.includes("kit-sync")));

    // 0i, 0z rodaram.
    assert.ok(calls.some((c) => c.script.includes("update-audience")));
    assert.ok(calls.some((c) => c.script.includes("snapshot-audience-profile")));
    // #11733: o snapshot do 0i vira PR logo depois de gerado.
    const updateIdx = calls.findIndex((c) => c.script.includes("update-audience"));
    const commitIdx = calls.findIndex((c) => c.script.includes("commit-audience-snapshot"));
    assert.ok(commitIdx > updateIdx && updateIdx >= 0, "commit-audience-snapshot roda depois de update-audience");
    assert.ok(calls.some((c) => c.script.includes("check-invariants")));
    const statusDoneCall = calls.find(
      (c) => c.script.includes("update-stage-status") && c.args.includes("done"),
    );
    assert.ok(statusDoneCall);
  });

  it("ping real da Clarice (#14029): roda --real-chunk só na fase continue e grava --clarice-real-probe", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "clarice-healthcheck.ts": (args) =>
          args.includes("--real-chunk") ? { code: 2, stdout: JSON.stringify({ ok: false, error: "timeout" }), stderr: "" } : ok(),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      deps,
    );
    const realCalls = calls.filter((c) => c.script.includes("clarice-healthcheck") && c.args.includes("--real-chunk"));
    assert.equal(realCalls.length, 1, "ping real roda uma vez na fase continue");
    const stateCall = calls.find((c) => c.script.includes("preflight-state"));
    const idx = stateCall!.args.indexOf("--clarice-real-probe");
    assert.ok(idx >= 0, "preflight-state recebe --clarice-real-probe");
    assert.equal(stateCall!.args[idx + 1], "false");
  });

  it("ping real da Clarice (#14084): exit 1 (não executou) grava null, não false, com aviso próprio", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "clarice-healthcheck.ts": (args) => (args.includes("--real-chunk") ? fail(1) : ok()),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      baseDeps({ exec, execAsync }),
    );
    const stateCall = calls.find((c) => c.script.includes("preflight-state"));
    assert.equal(stateCall!.args[stateCall!.args.indexOf("--clarice-real-probe") + 1], "null");
    assert.ok(result.notes.some((n) => /ping real da Clarice não executou/.test(n)));
  });

  it("ping real da Clarice (#14029): fase preflight não paga os 60 s do ping real", async () => {
    const { exec, calls } = makeFakeExec({
      "find-current-edition.ts": () => ({ code: 0, stdout: "data/editions/2604/260423\n", stderr: "" }),
      "check-cloudflare-token.ts": () => ok(),
      "clarice-healthcheck.ts": () => ok(),
      "preflight-external-locks.ts": () => ok(),
    });
    await runStage0(["--edition", "260423", "--now", "2026-04-23T08:00:00Z"], baseDeps({ exec }));
    assert.equal(calls.filter((c) => c.args.includes("--real-chunk")).length, 0);
  });

  it("ping real da Clarice (#14029): ping mínimo falho grava false sem chamar o ping real", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({ "clarice-healthcheck.ts": (args) => (args.includes("--mcp") ? ok() : fail(2)) }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      baseDeps({ exec, execAsync }),
    );
    assert.equal(calls.filter((c) => c.args.includes("--real-chunk")).length, 0);
    const stateCall = calls.find((c) => c.script.includes("preflight-state"));
    assert.equal(stateCall!.args[stateCall!.args.indexOf("--clarice-real-probe") + 1], "false");
  });

  it("sem --mcp-beehiiv: roda até o fim e não grava --beehiiv-mcp no preflight-state (#11225)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    const preflightStateCall = calls.find((c) => c.script.includes("preflight-state"));
    assert.ok(preflightStateCall);
    assert.ok(!preflightStateCall!.args.includes("--beehiiv-mcp"), "sinal ausente fica null no disco, nunca 'undefined'");
    assert.ok(!preflightStateCall!.args.includes("undefined"));
  });

  it("HALT (code 2) quando maintain-valid-editions-window falha — nunca bypassa mesmo com --auto-approve", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "maintain-valid-editions-window.ts": () => fail(2, "read_failed"),
        "render-halt-banner.ts": () => ok("=== PIPELINE PAROU ==="),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true", "--auto-approve"],
      deps,
    );

    assert.equal(result.code, 2);
    assert.ok(result.haltRequired);
    assert.match(result.haltRequired!.reason, /read_failed/);

    // Nunca chegou no batch paralelo nem em 0z — parou no halt.
    assert.ok(!calls.some((c) => c.script.includes("check-invariants")));
  });

  it("erro duro (code 1) quando refresh-dedup falha — nunca prossegue com dedup stale", async () => {
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "refresh-dedup.ts": () => fail(1, "beehiiv api down"),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 1);
    assert.ok(result.notes.some((n) => /refresh-dedup/.test(n)));
  });

  it("erro duro (code 1) quando check-invariants --stage 0 reprova (exit 1)", async () => {
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "check-invariants.ts": () => ({ code: 1, stdout: JSON.stringify({ passed: false, violations: [{ rule: "x" }] }), stderr: "" }),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 1);
    // Stage 0 nunca foi marcado done.
  });

  it("0h (#14114) — beehiiv-sync não roda mais no Stage 0 (Beehiiv é arquivo histórico desde o #11225)", async () => {
    const { exec, calls: execCalls } = makeFakeExec(happyExecHandlers());
    const { execAsync, calls: asyncCalls } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(!asyncCalls.some((c) => c.script.includes("beehiiv-sync")), "beehiiv-sync fora do lote paralelo do 0h");
    assert.ok(!execCalls.some((c) => c.script.includes("beehiiv-sync")), "beehiiv-sync também não roda sequencial");
    // O resto do 0h segue: kit-sync no lote e build-link-ctr depois.
    assert.ok(asyncCalls.some((c) => c.script.includes("kit-sync")));
    assert.ok(execCalls.some((c) => c.script.includes("build-link-ctr")));
    assert.ok(!result.pendingAgentDispatch.some((d) => d.agent === "beehiiv-clicks-enricher"));
  });

  it("0h.1-kit (#7570) — kit-sync roda no batch paralelo do 0h e é fail-soft (falha não aborta Stage 0)", async () => {
    const { exec } = makeFakeExec(happyExecHandlers());
    const { execAsync, calls: asyncCalls } = makeFakeExecAsync(
      happyExecAsyncHandlers({
        "kit-sync.ts": () => fail(1, "KIT_API_KEY não definida"),
      }),
    );
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(asyncCalls.some((c) => c.script.includes("kit-sync")));
  });

  it("0h.1-kit (#7570) — kit-sync bem-sucedido reporta broadcasts_fetched no relatório", async () => {
    const { exec } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(
      happyExecAsyncHandlers({
        "kit-sync.ts": () => ok(JSON.stringify({ mode: "incremental", broadcasts_fetched: 3, broadcasts_skipped: 16, broadcasts_total: 19, dry_run: false })),
      }),
    );
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(result.notes.some((n) => n.includes("kit-sync") && n.includes("3")));
  });

  it("0g — dedup freshness stale vira pendingHumanDecision, não aborta o Stage 0", async () => {
    const { exec } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(
      happyExecAsyncHandlers({
        "check-dedup-freshness.ts": () => ({ code: 1, stdout: JSON.stringify({ ok: false, most_recent: "2026-04-18", age_hours: 96 }), stderr: "" }),
      }),
    );
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.equal(result.pendingHumanDecision.length, 1);
    assert.equal(result.pendingHumanDecision[0].step, "0g");
  });

  it("0j — issues-draft pendentes viram pendingHumanDecision, nunca dispatcham auto-reporter sozinho", async () => {
    const drafts = [{ edition: "260422", draft_path: "x", signal_count: 3, has_report: false }];
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "find-pending-issue-drafts.ts": () => ok(JSON.stringify(drafts)),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.equal(result.pendingHumanDecision.length, 1);
    assert.equal(result.pendingHumanDecision[0].step, "0j");
    assert.match(result.pendingHumanDecision[0].detail, /260422/);
  });

  // #11896: virada de mês com raffle.sorteio_do_mes velho travava o Stage 3
  // da 261103 no meio da edição. O 0p antecipa a pergunta para o Stage 0.
  it("0p — 1ª edição do mês com sorteio_do_mes velho vira pendingHumanDecision (#11896)", async () => {
    const calls: Array<{ script: string; args: string[] }> = [];
    const handlers = happyExecHandlers({
      "check-raffle-month.ts": (args) => {
        calls.push({ script: "check-raffle-month.ts", args });
        return ok(JSON.stringify({ kind: "current-month-stale", configuredMes: "2026-10", editionMes: "2026-11", message: "msg-current" }));
      },
    });
    const { exec } = makeFakeExec(handlers);
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "261103", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      deps,
    );

    assert.equal(result.code, 0, "nunca aborta o Stage 0");
    assert.deepEqual(calls[0]?.args, ["--edition", "261103"]);
    const decision = result.pendingHumanDecision.find((d) => d.step === "0p");
    assert.ok(decision, "esperava pendingHumanDecision 0p");
    assert.equal(decision.detail, "msg-current");
    assert.match(decision.prompt ?? "", /2026-11/);
  });

  it("0p — últimos dias do mês sem o mês seguinte configurado vira nota, sem decisão pendente (#11896)", async () => {
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "check-raffle-month.ts": () =>
          ok(JSON.stringify({ kind: "upcoming-month-stale", configuredMes: "2026-10", editionMes: "2026-10", nextMes: "2026-11", daysUntilNextMonth: 2, message: "msg-upcoming" })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "261030", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.equal(result.pendingHumanDecision.filter((d) => d.step === "0p").length, 0);
    assert.ok(result.notes.some((n) => n.includes("0p") && n.includes("msg-upcoming")));
  });

  it("0p — check-raffle-month falhando é fail-soft (#11896)", async () => {
    const { exec } = makeFakeExec(happyExecHandlers({ "check-raffle-month.ts": () => fail(2, "boom") }));
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });

    const result = await runStage0(
      ["--edition", "261103", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.equal(result.pendingHumanDecision.filter((d) => d.step === "0p").length, 0);
  });

  it("0k — verify-twitter-posts roda sempre (sem gate por env), independente de BUFFER_ACCESS_TOKEN (#6152)", async () => {
    // #6152: o gate por `hasEnv("BUFFER_ACCESS_TOKEN")` foi removido —
    // verify-twitter-posts.ts agora carrega o próprio `.env` e decide
    // sozinho. stage-0-run.ts sempre chama o passo quando há edição anterior
    // com FB (prevDir resolvido); o script decidir "sem token" vira uma nota
    // fail-soft via softStep (coberto no teste seguinte), nunca um `if` mudo.
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    const twitterCall = calls.find((c) => c.script.includes("verify-twitter-posts"));
    assert.ok(twitterCall);
    assert.ok(twitterCall!.args.includes("--edition-dir"));
  });

  it("0k — verify-twitter-posts falhando (ex: sem BUFFER_ACCESS_TOKEN) gera NOTA no relatório, nunca skip mudo (#6152)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "verify-twitter-posts.ts": () => fail(1, "BUFFER_ACCESS_TOKEN ausente no .env — ver .env.example."),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0, "falha fail-soft nunca aborta o Stage 0");
    assert.ok(calls.some((c) => c.script.includes("verify-twitter-posts")), "o passo foi de fato chamado, não pulado");
    assert.ok(
      result.notes.some((n) => n.includes("verify-twitter-posts") && n.includes("falhou")),
      `esperava nota de falha do verify-twitter-posts em result.notes, recebeu: ${JSON.stringify(result.notes)}`,
    );
  });

  it("0k — verify-tiktok-posts roda com --edition-dir {prev}/, a mesma edição do verify-twitter (#14859)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    const tiktokCall = calls.find((c) => c.script.includes("verify-tiktok-posts"));
    const twitterCall = calls.find((c) => c.script.includes("verify-twitter-posts"));
    assert.ok(tiktokCall, "verify-tiktok-posts não foi chamado no 0k");
    const i = tiktokCall!.args.indexOf("--edition-dir");
    assert.ok(i >= 0);
    const dir = tiktokCall!.args[i + 1];
    assert.ok(dir.endsWith("/"), `--edition-dir sem barra final: ${dir}`);
    assert.equal(dir, twitterCall!.args[twitterCall!.args.indexOf("--edition-dir") + 1]);
  });

  it("0k — verify-tiktok-posts falhando (ex: Buffer inacessível) gera NOTA no relatório, nunca aborta (#14859)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "verify-tiktok-posts.ts": () => fail(2, "verify-tiktok-posts: Buffer inacessível (HTTP 401) — token expirado?"),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0, "falha fail-soft nunca aborta o Stage 0");
    assert.ok(calls.some((c) => c.script.includes("verify-tiktok-posts")), "o passo foi de fato chamado, não pulado");
    assert.ok(
      result.notes.some((n) => n.includes("verify-tiktok-posts") && n.includes("falhou")),
      `esperava nota de falha do verify-tiktok-posts em result.notes, recebeu: ${JSON.stringify(result.notes)}`,
    );
  });

  const CONTINUE_ARGV = ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"];

  it("0k — reconcile-social-permalinks roda depois do worker-dispatch e antes do 0l (#13009)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      baseDeps({ exec, execAsync }),
    );
    const idx = (name: string) => calls.findIndex((c) => c.script.includes(name));
    const reconcile = idx("reconcile-social-permalinks");
    assert.ok(reconcile >= 0, "o passo é chamado");
    assert.ok(calls[reconcile].args.includes("--edition-dir"));
    // Posts das 15:00/19:00 da edição anterior ainda não venceram quando o Stage 0 roda.
    assert.equal(calls[reconcile].args[calls[reconcile].args.indexOf("--lookback-days") + 1], "3");
    // Resíduo do #13009: semanal, divulgação mensal e anual também.
    assert.ok(calls[reconcile].args.includes("--extra-stores"));
    assert.ok(idx("verify-social-worker-dispatch") < reconcile);
    assert.ok(reconcile < idx("check-prev-social-status"));
    const videos = idx("reconcile-published-videos");
    assert.ok(videos >= 0 && videos < idx("check-prev-social-status"));
    assert.equal(calls[videos].args[calls[videos].args.indexOf("--lookback-days") + 1], "3");
  });

  it("0l — sem findings não há nota, mesmo com posts examinados (#13008: antes contava `total`)", async () => {
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "check-prev-social-status.ts": () => ok(JSON.stringify({ findings: [], terminalByDesign: 0, total: 19 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      baseDeps({ exec, execAsync }),
    );
    assert.ok(!result.notes.some((n) => /0l|finding\(s\) de status social/.test(n)), JSON.stringify(result.notes));
  });

  it("0l — finding vira nota nomeando canal/destaque e motivo (#13008)", async () => {
    const findings = [{ platform: "instagram", destaque: "um", status: "send_unknown", scheduled_at: "2026-04-22T13:00:00-03:00", reason: "absent-from-feed" }];
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "check-prev-social-status.ts": () => ok(JSON.stringify({ findings, terminalByDesign: 0, total: 19 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      baseDeps({ exec, execAsync }),
    );
    const note = result.notes.find((n) => n.startsWith("⚠️  0l"));
    assert.ok(note, JSON.stringify(result.notes));
    assert.match(note!, /1 post\(s\).*instagram\/um \(agendado e ausente do feed da conta\)/);
    assert.match(note!, /260422/);
  });

  it("0l — #14982: passa --weekly-root data/weekly e o carrossel semanal adiado vira nota", async () => {
    const weekly = [{ saturday: "261212", platform: "tiktok", destaque: "weekly-highlights", due_at: "2026-12-12T19:00:00-03:00", reason: "deferred-pending-rerun" }];
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "check-prev-social-status.ts": () => ok(JSON.stringify({ findings: [], terminalByDesign: 0, total: 3, weekly_findings: weekly })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const result = await runStage0(CONTINUE_ARGV, baseDeps({ exec, execAsync }));
    const call = calls.find((c) => c.script.includes("check-prev-social-status"));
    assert.ok(call);
    assert.equal(call!.args[call!.args.indexOf("--weekly-root") + 1], resolve("/fake-root", "data", "weekly"));
    const note = result.notes.find((n) => n.includes("carrossel semanal"));
    assert.ok(note, JSON.stringify(result.notes));
    assert.match(note!, /^⚠️ {2}0l — carrossel semanal: 1 post\(s\).*--saturday 261212 --mode highlights/);
  });

  it("prevSocialStatusNote: JSON ausente ou sem findings = null", () => {
    assert.equal(prevSocialStatusNote(undefined, "x"), null);
    assert.equal(prevSocialStatusNote({ total: 12 }, "x"), null);
  });


  it("0k — verify-facebook-posts roda com credencial só no env, sem data/.fb-credentials.json (#10505)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    // existsSync sempre false (baseDeps): o arquivo legado não existe.
    const deps = baseDeps({ exec, execAsync, env: { FACEBOOK_PAGE_ID: "123", FACEBOOK_PAGE_ACCESS_TOKEN: "tok" } });
    await runStage0(CONTINUE_ARGV, deps);
    const fbCall = calls.find((c) => c.script.includes("verify-facebook-posts"));
    assert.ok(fbCall, "antes do fix o passo era pulado em silêncio sem o arquivo legado");
    assert.ok(fbCall!.args.includes("--edition-dir"));
    // #13009: os posts das 15:00/19:00 da edição anterior ainda estão
    // agendados quando o Stage 0 roda — sem lookback ficavam `scheduled`.
    assert.equal(fbCall!.args[fbCall!.args.indexOf("--lookback-days") + 1], "3");
    assert.ok(fbCall!.args.includes("--extra-stores"));
  });

  it("0k — sem credencial nenhuma, verify-facebook-posts é pulado com NOTA, nunca em silêncio (#10505)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync, env: {} });
    const result = await runStage0(CONTINUE_ARGV, deps);
    assert.equal(result.code, 0);
    assert.ok(!calls.some((c) => c.script.includes("verify-facebook-posts")));
    assert.ok(
      result.notes.some((n) => n.includes("verify-facebook-posts pulado") && n.includes("FACEBOOK_PAGE_ACCESS_TOKEN")),
      JSON.stringify(result.notes),
    );
  });

  it("0k — facebookVerifyGate: arquivo legado vale só pra diaria; página não-default com env completo destrava (#10505)", () => {
    const cfg = {
      publishing: {
        social: {
          facebook: {
            pages: [
              { slug: "diaria", enabled: true, page_id_env: "FACEBOOK_PAGE_ID", token_env: "FACEBOOK_PAGE_ACCESS_TOKEN" },
              { slug: "memelab", enabled: false, page_id_env: "FB_MEMELAB_ID", token_env: "FB_MEMELAB_TOKEN" },
            ],
          },
        },
      },
    };
    const files: Record<string, string> = {};
    const deps = (env: Record<string, string>) =>
      baseDeps({
        env,
        existsSync: (p) => p in files,
        readFile: (p) => {
          if (p.endsWith("platform.config.json")) return JSON.stringify(cfg);
          if (p in files) return files[p];
          throw new Error(`unmocked readFile: ${p}`);
        },
      });
    assert.equal(facebookVerifyGate(deps({})).run, false);
    assert.equal(facebookVerifyGate(deps({ FB_MEMELAB_ID: "1", FB_MEMELAB_TOKEN: "t" })).run, true, "página desligada ainda verifica post já existente");
    files[resolve("/fake-root", "data", ".fb-credentials.json")] = JSON.stringify({ page_id: "1", page_access_token: "t" });
    assert.equal(facebookVerifyGate(deps({})).run, true, "arquivo legado (diaria) segue destravando");
  });

  it("0o — sem edição anterior com canal Kit, pula a medição com nota fail-soft, nunca 'ok' silencioso (#7021)", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0);
    assert.ok(!calls.some((c) => c.script.includes("kit-provider-split")), "sem edição Kit anterior, kit-provider-split nunca deveria rodar");
    assert.ok(
      result.notes.some((n) => n.includes("0o") && n.includes("nenhuma edição anterior com canal Kit")),
      `esperava nota de skip do 0m, recebeu: ${JSON.stringify(result.notes)}`,
    );
  });

  it("0o — mede entrega por provedor e reporta o broadcast, sem propor onda (#7402)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "find-last-edition-with-kit.ts": () => ({ code: 0, stdout: "data/editions/2604/260422\n", stderr: "" }),
        "kit-provider-split.ts": () => ok(JSON.stringify({ broadcastId: 555 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const written: string[] = [];
    const deps = baseDeps({ exec, execAsync, writeFile: (path: string) => { written.push(path); } });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(
      result.notes.some((n) => n.includes("0o") && n.includes("entrega por provedor medida") && n.includes("555")),
      `esperava a nota da medição citando o broadcast, recebeu: ${JSON.stringify(result.notes)}`,
    );

    // #7402 — a proposta de onda (antiga 0o.2) saiu do Stage 0: a coorte do
    // aquecimento Gmail (os 311 recusados no 1º envio em massa, #6504) esgotou
    // na migração em bloco do #7386, e sem coorte a rampa só proporia size 0,
    // todo dia. Estas duas asserções são o guard contra reintroduzir o passo
    // por engano — a MEDIÇÃO acima fica, ela nunca dependeu da rampa.
    assert.ok(
      !calls.some((c) => c.script.includes("kit-gmail-warmup-ramp")),
      "kit-gmail-warmup-ramp não deve mais ser chamado pelo Stage 0",
    );
    assert.ok(
      !written.some((path) => path.includes("kit-gmail-ramp-proposal")),
      "kit-gmail-ramp-proposal.json não deve mais ser persistido",
    );
  });

  it("0o — path com barra invertida (hardening defensivo, não a fonte atual) resolve --edition sem o path inteiro (#7483)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "find-last-edition-with-kit.ts": () => ({ code: 0, stdout: "C:\\x\\data\\editions\\2609\\260904\n", stderr: "" }),
        "kit-provider-split.ts": () => ok(JSON.stringify({ broadcastId: 777 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260905", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    const splitCall = calls.find((c) => c.script.includes("kit-provider-split"));
    assert.ok(splitCall, "kit-provider-split.ts deveria ter sido chamado");
    const editionIdx = splitCall!.args.indexOf("--edition");
    assert.ok(editionIdx !== -1, "chamada a kit-provider-split.ts deveria conter --edition");
    assert.equal(
      splitCall!.args[editionIdx + 1],
      "260904",
      `--edition deveria ser só o nome da edição, não o path Windows inteiro — recebeu: ${JSON.stringify(splitCall!.args)}`,
    );
    assert.ok(
      result.notes.some((n) => n.includes("0o") && n.includes("entrega por provedor medida") && n.includes("260904")),
      `esperava a nota da medição citando a edição 260904, recebeu: ${JSON.stringify(result.notes)}`,
    );
  });

  it("0o — kit-provider-split sem broadcastId válido: fail-soft, NUNCA vira 'ok' sem dado (#633/#7021)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "find-last-edition-with-kit.ts": () => ({ code: 0, stdout: "data/editions/2604/260422\n", stderr: "" }),
        "kit-provider-split.ts": () => fail(1, "broadcast ainda sem stats — muito recente."),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0, "falha fail-soft nunca aborta o Stage 0");
    assert.ok(!calls.some((c) => c.script.includes("kit-gmail-warmup-ramp")), "sem broadcastId, a rampa nunca deveria ser consultada");
    assert.ok(
      result.notes.some((n) => n.includes("0o") && n.includes("não mediu entrega")),
      `esperava nota de falha de medição, recebeu: ${JSON.stringify(result.notes)}`,
    );
  });

  it("delegatedSteps sempre lista 0n e 0-replies, mesmo no caminho feliz", async () => {
    const { exec } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({ exec, execAsync });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.ok(result.delegatedSteps.some((s) => s.startsWith("0n")));
    assert.ok(result.delegatedSteps.some((s) => s.startsWith("0-replies")));
  });

  it("0b-bis roda fetch-newsletter-threads quando newsletter_auto_capture está habilitado, e detecta o guard #1756 (threads_found>0 mas arquivo vazio)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 3, threads_written: 0, skipped_no_body: 3 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => false, // captured-newsletters.json nunca existe -> guard dispara
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: { enabled: true, senders: ["a@example.com", "b@example.com"], since_hours: 48 },
          });
        }
        throw new Error(`unmocked readFile: ${p}`);
      },
    });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(calls.some((c) => c.script.includes("fetch-newsletter-threads")));
    assert.ok(calls.some((c) => c.script.includes("fetch-newsletter-threads") && c.args.includes("--discover")), "#12188 descobre remetentes novos");
    assert.ok(calls.some((c) => c.script.includes("audit-newsletter-intake")), "#12188 audita após captura");
    // Guard #1756: threads_found>0 + arquivo ausente -> warn loud via log-event.
    assert.ok(logEventCalls.some((args) => args.includes("warn") && args.some((a) => a.includes("threads_found"))));
  });

  it("#7662 item 1 — since_hours_by_sender dispara UMA chamada extra de fetch-newsletter-threads, isolada, com a janela do override", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 1, threads_written: 1, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({
      exec,
      execAsync,
      existsSync: () => true, // captured-newsletters.json presente -> #1756 guard não dispara
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["email@newsletter.7min.ai", "b@example.com"],
              since_hours: 48,
              since_hours_by_sender: { "email@newsletter.7min.ai": 168 },
            },
          });
        }
        return "[]"; // captured-newsletters.json body (não usado por este teste)
      },
    });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCalls.length, 2, "1 chamada pros senders default + 1 isolada pro sender com override");

    const defaultCall = fetchCalls.find((c) => c.args.includes("48"));
    const overrideCall = fetchCalls.find((c) => c.args.includes("168"));
    assert.ok(defaultCall, "chamada com since-hours default (48) existe");
    assert.ok(overrideCall, "chamada com since-hours do override (168) existe");
    assert.ok(defaultCall!.args[defaultCall!.args.indexOf("--senders") + 1].includes("b@example.com"));
    assert.equal(overrideCall!.args[overrideCall!.args.indexOf("--senders") + 1], "email@newsletter.7min.ai");
  });

  it("#9584 — edição de segunda (261005, captura no domingo) busca os senders default com 96h, override por sender preservado", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 1, threads_written: 1, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({
      exec,
      execAsync,
      existsSync: () => true,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["email@newsletter.7min.ai", "dan@tldrnewsletter.com"],
              since_hours: 48,
              since_hours_by_sender: { "email@newsletter.7min.ai": 168 },
            },
          });
        }
        return "[]";
      },
    });

    const result = await runStage0(
      ["--edition", "261005", "--phase", "continue", "--now", "2026-10-04T21:00:00Z", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    const hoursOf = (c: { args: string[] }) => c.args[c.args.indexOf("--since-hours") + 1];
    const sendersOf = (c: { args: string[] }) => c.args[c.args.indexOf("--senders") + 1];
    const defaultCall = fetchCalls.find((c) => sendersOf(c).includes("dan@tldrnewsletter.com"));
    const overrideCall = fetchCalls.find((c) => sendersOf(c) === "email@newsletter.7min.ai");
    assert.equal(hoursOf(defaultCall!), "96", "segunda: janela de 4 dias → 96h, não o 48h fixo");
    assert.equal(hoursOf(overrideCall!), "168", "override por sender segue valendo");
  });

  it("#9584 — edição de quinta mantém since_hours 48h (comportamento inalterado)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 1, threads_written: 1, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({
      exec,
      execAsync,
      existsSync: () => true,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["dan@tldrnewsletter.com"], since_hours: 48 } });
        }
        return "[]";
      },
    });

    const result = await runStage0(
      ["--edition", "261008", "--phase", "continue", "--now", "2026-10-07T21:00:00Z", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].args[fetchCalls[0].args.indexOf("--since-hours") + 1], "48");
  });

  it("#7662 — since_hours_by_sender com sender ausente de senders[] gera warn via log-event, nunca falha em silêncio", async () => {
    const { exec, calls } = makeFakeExec(happyExecHandlers());
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => true,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["b@example.com"],
              since_hours: 48,
              since_hours_by_sender: { "email@newsletter.7min.ai": 168 }, // não está em senders[]
            },
          });
        }
        return "[]";
      },
    });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(
      logEventCalls.some((args) => args.includes("warn") && args.some((a) => a.includes("since_hours_by_sender"))),
      "warning explícito, não silêncio — allowlist/override sem efeito precisa aparecer no log",
    );
    // Sem override efetivo (sender ausente de senders[]), só a chamada default deve rodar.
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCalls.length, 1);
  });

  it("#7871 — multi-grupo (since_hours_by_sender): summary AGREGA os grupos bem-sucedidos, falha parcial não vira sucesso total silencioso", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": (args) => {
          // Grupo default (48h) sucede; grupo do override (168h) falha.
          if (args.includes("48")) return ok(JSON.stringify({ threads_found: 5, threads_written: 5, skipped_no_body: 0 }));
          return fail(1, "gmail rate limit");
        },
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => true, // captured-newsletters.json presente -> #1756 guard não dispara
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["email@newsletter.7min.ai", "b@example.com"],
              since_hours: 48,
              since_hours_by_sender: { "email@newsletter.7min.ai": 168 },
            },
          });
        }
        return "[]";
      },
    });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0, "falha PARCIAL de 1 grupo nunca aborta o Stage 0 (fail-soft)");
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCalls.length, 2, "os 2 grupos rodam, mesmo um deles falhando");

    // O grupo que falhou é logado INDIVIDUALMENTE — nunca em silêncio.
    const failWarn = logEventCalls.find(
      (args) => args.includes("warn") && args.some((a) => a.includes("fetch-newsletter-threads falhou pro grupo")),
    );
    assert.ok(failWarn, `esperava warn nomeando o grupo que falhou, recebeu: ${JSON.stringify(logEventCalls)}`);

    // O summary "0b-bis: newsletters capturadas" reflete a SOMA dos grupos
    // bem-sucedidos (só o default, 5 threads) — nunca zerado/sobrescrito
    // pelo grupo que falhou depois dele no array.
    const successLog = logEventCalls.find((args) => args.includes("info") && args.some((a) => a.includes("newsletters capturadas")));
    assert.ok(successLog, "esperava log de sucesso agregado mesmo com falha parcial");
    const detailsIdx = successLog!.indexOf("--details");
    assert.ok(detailsIdx !== -1);
    const details = JSON.parse(successLog![detailsIdx + 1]) as { threads_found?: number; groups_ok?: number; groups_failed?: number };
    assert.equal(details.threads_found, 5, "soma dos grupos OK — sem perder o resultado do grupo default por causa do grupo do override falhar depois");
    assert.equal(details.groups_ok, 1);
    assert.equal(details.groups_failed, 1);

    // Falha parcial não bloqueia o passo seguinte (capture-newsletter-urls.ts
    // roda mesmo assim, sobre o que foi capturado pelos grupos OK).
    assert.ok(calls.some((c) => c.script.includes("capture-newsletter-urls")));
  });

  // #12452: cada fetch-newsletter-threads.ts grava o sentinel #2878 ao falhar
  // e o APAGA ao ter sucesso, todos no mesmo `_internal/`. O fake abaixo
  // reproduz esse efeito colateral num FS em memória, pra o teste medir o
  // estado FINAL do sentinel depois de todos os grupos.
  function sentinelScenario(groupOutcome: (args: string[]) => "ok" | "fail", initialSentinel = false) {
    const sentinelPath = resolve("/fake-root", "data/editions/2604/260423", "_internal", ".capture-newsletter-failed.json");
    const files = new Map<string, string>();
    if (initialSentinel) files.set(sentinelPath, JSON.stringify({ failed: true, error: "run anterior", at: "2026-04-22T08:00:00Z" }));
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": (args) => {
          if (groupOutcome(args) === "ok") {
            files.delete(sentinelPath); // clearCaptureFailedSentinel
            return ok(JSON.stringify({ threads_found: 2, threads_written: 2, skipped_no_body: 0 }));
          }
          files.set(sentinelPath, JSON.stringify({ failed: true, error: "invalid_client", at: "2026-04-23T08:00:00Z" })); // writeCaptureFailedSentinel
          return fail(1, "[fetch-newsletter-threads] Fatal: invalid_client");
        },
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const deps = baseDeps({
      exec,
      execAsync,
      existsSync: () => true,
      writeFile: (p, c) => {
        files.set(p, c);
      },
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["b@example.com", "email@newsletter.7min.ai"],
              since_hours: 48,
              since_hours_by_sender: { "email@newsletter.7min.ai": 168 },
            },
          });
        }
        return files.get(p) ?? "[]";
      },
    });
    return { deps, files, sentinelPath };
  }

  const continueArgs = ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"];

  it("#12452 — grupo 1 falha e grupo 2 dá certo: o sentinel de falha continua presente no fim", async () => {
    // Grupo default (48h) roda primeiro e falha; o do override (168h) roda
    // depois, dá certo e apaga o sentinel — o Stage 0 tem que regravá-lo.
    const { deps, files, sentinelPath } = sentinelScenario((args) => (args.includes("48") ? "fail" : "ok"));
    const result = await runStage0(continueArgs, deps);
    assert.equal(result.code, 0, "falha parcial segue fail-soft");
    const raw = files.get(sentinelPath);
    assert.ok(raw, "sentinel ausente: o grupo bem-sucedido apagou a marca da falha do grupo anterior");
    const sentinel = JSON.parse(raw!) as { failed: boolean; error: string; at: string };
    assert.equal(sentinel.failed, true);
    assert.match(sentinel.error, /b@example\.com/, "o erro nomeia o grupo que falhou");
    assert.match(sentinel.error, /invalid_client/);
    assert.equal(sentinel.at, "2026-04-23T08:00:00.000Z");
  });

  it("#12452 — grupo 1 dá certo e grupo 2 falha: o sentinel fica presente", async () => {
    const { deps, files, sentinelPath } = sentinelScenario((args) => (args.includes("48") ? "ok" : "fail"));
    await runStage0(continueArgs, deps);
    assert.ok(files.get(sentinelPath));
    assert.match(files.get(sentinelPath)!, /email@newsletter\.7min\.ai/);
  });

  it("#12452 — todos os grupos dão certo: o sentinel stale de uma run anterior sai removido", async () => {
    const { deps, files, sentinelPath } = sentinelScenario(() => "ok", true);
    await runStage0(continueArgs, deps);
    assert.equal(files.has(sentinelPath), false, "com todos os grupos OK o Stage 0 não pode regravar o sentinel");
  });

  it("#12188 item 4 — todos os grupos de remetente falham e a descoberta funciona: captura NÃO é dada como ok", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": (args) =>
          args.includes("--discover") ? ok(JSON.stringify({ threads_found: 9, threads_written: 4, skipped_no_body: 0 })) : fail(1, "invalid_client"),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => false,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["a@example.com"], since_hours: 48 } });
        }
        throw new Error(`unmocked readFile: ${p}`);
      },
    });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0);
    const discover = calls.find((c) => c.script.includes("fetch-newsletter-threads") && c.args.includes("--discover"));
    assert.ok(discover, "descoberta roda");
    assert.ok(discover!.args[discover!.args.indexOf("--out") + 1].endsWith("discovered-newsletters.json"), "descoberta grava em arquivo próprio, nunca no captured-newsletters.json");
    assert.ok(!calls.some((c) => c.script.includes("capture-newsletter-urls")), "sem grupo ok, não extrai links");
    assert.ok(!logEventCalls.some((a) => a.some((x) => x.includes("newsletters capturadas"))), "falha total nunca vira 'capturadas'");
    const skipped = logEventCalls.find((a) => a.some((x) => x.includes("0b-bis skipped")));
    assert.ok(skipped, "falha total registrada");
    const details = JSON.parse(skipped![skipped!.indexOf("--details") + 1]) as { discovery?: { ok?: boolean; threads_found?: number } };
    assert.equal(details.discovery?.ok, true, "resumo inclui a descoberta");
    assert.equal(details.discovery?.threads_found, 9);
  });

  it("#12188 item 4 — falha da descoberta vira warn próprio sem derrubar a captura", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": (args) =>
          args.includes("--discover") ? fail(1, "boom") : ok(JSON.stringify({ threads_found: 2, threads_written: 2, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => false,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["a@example.com"], since_hours: 48 } });
        }
        throw new Error(`unmocked readFile: ${p}`);
      },
    });
    await runStage0(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"], deps);
    assert.ok(logEventCalls.some((a) => a.includes("warn") && a.some((x) => x.includes("descoberta de newsletters falhou"))));
    assert.ok(calls.some((c) => c.script.includes("capture-newsletter-urls")), "captura por remetente segue");
  });

  it("#12188 item 5 — seed/newsletter-senders.json inválido: erro no log, config aplicado inteiro (since_hours) e senders do config seguem", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 0, threads_written: 0, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: (p) => p.endsWith("newsletter-senders.json"),
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["a@example.com"], since_hours: 72 } });
        }
        if (p.endsWith("newsletter-senders.json")) return "{ not json";
        throw new Error(`unmocked readFile: ${p}`);
      },
    });
    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    assert.equal(result.code, 0);
    const err = logEventCalls.find((a) => a.includes("error") && a.some((x) => x.includes("newsletter-senders.json inválido")));
    assert.ok(err, `esperava error nomeando o registro, recebeu: ${JSON.stringify(logEventCalls)}`);
    assert.ok(!logEventCalls.some((a) => a.some((x) => x.includes("platform.config.json ilegível"))), "registro inválido não é reportado como config ilegível");
    const fetchCalls = calls.filter((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].args[fetchCalls[0].args.indexOf("--senders") + 1], "a@example.com");
    assert.ok(fetchCalls[0].args.includes("72"), "since_hours do config aplicado mesmo com o registro inválido");
  });

  it("#12188 re-review item 2 — seed/newsletter-senders.json AUSENTE também vira error, com fallback para os senders do config", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 0, threads_written: 0, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => false,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["a@example.com"], since_hours: 48 } });
        }
        throw new Error(`unmocked readFile: ${p}`);
      },
    });
    await runStage0(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"], deps);
    assert.ok(
      logEventCalls.some((a) => a.includes("error") && a.some((x) => x.includes("newsletter-senders.json arquivo ausente"))),
      `esperava error do registro ausente, recebeu: ${JSON.stringify(logEventCalls)}`,
    );
    const fetchCall = calls.find((c) => c.script.includes("fetch-newsletter-threads") && !c.args.includes("--discover"));
    assert.equal(fetchCall?.args[fetchCall.args.indexOf("--senders") + 1], "a@example.com", "captura segue com os senders do config");
  });

  it("#12188 re-review P3 — falha da descoberta não é informational e carrega exit/stderr", async () => {
    const { exec } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": (args) =>
          args.includes("--discover") ? fail(3, "quota exceeded") : ok(JSON.stringify({ threads_found: 0, threads_written: 0, skipped_no_body: 0 })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => false,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["a@example.com"], since_hours: 48 } });
        }
        throw new Error(`unmocked readFile: ${p}`);
      },
    });
    await runStage0(["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"], deps);
    const warn = logEventCalls.find((a) => a.some((x) => x.includes("descoberta de newsletters falhou")));
    assert.ok(warn);
    assert.ok(!warn!.includes("--informational"));
    const details = JSON.parse(warn![warn!.indexOf("--details") + 1]) as { exit: number; stderr: string };
    assert.equal(details.exit, 3);
    assert.match(details.stderr, /quota exceeded/);
  });

  it("#7871 — config_warnings/always_consider_exemptions de capture-newsletter-urls.ts propagam pro log estruturado (não ficam presos em stderr)", async () => {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 2, threads_written: 2, skipped_no_body: 0 })),
        "capture-newsletter-urls.ts": () =>
          ok(
            JSON.stringify({
              processed: 1,
              skipped_already: 0,
              articles_produced: 2,
              urls_extracted: 2,
              urls_filtered: 0,
              always_consider_exemptions: [{ url: "https://newsletter.7min.ai/edition-99", sender: "Newsletter <email@newsletter.7min.ai>", rule: "sender-own" }],
              config_warnings: ['always_consider_senders inclui "x@example.com" que não está em senders[]'],
            }),
          ),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => true,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({
            newsletter_auto_capture: {
              enabled: true,
              senders: ["email@newsletter.7min.ai"],
              since_hours: 48,
              always_consider_senders: ["email@newsletter.7min.ai"],
            },
          });
        }
        return "[]";
      },
    });

    const result = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );

    assert.equal(result.code, 0);
    assert.ok(calls.some((c) => c.script.includes("capture-newsletter-urls")));

    const warnLog = logEventCalls.find((args) => args.includes("warn") && args.some((a) => a.includes("config_warnings")));
    assert.ok(warnLog, `esperava log-event warn com config_warnings, recebeu: ${JSON.stringify(logEventCalls)}`);
    const warnDetailsIdx = warnLog!.indexOf("--details");
    const warnDetails = JSON.parse(warnLog![warnDetailsIdx + 1]) as { config_warnings: string[] };
    assert.ok(warnDetails.config_warnings.some((w) => w.includes("x@example.com")));

    const exemptionsLog = logEventCalls.find((args) => args.includes("info") && args.some((a) => a.includes("always_consider isentou")));
    assert.ok(exemptionsLog, `esperava log-event info com always_consider_exemptions, recebeu: ${JSON.stringify(logEventCalls)}`);
    const exDetailsIdx = exemptionsLog!.indexOf("--details");
    const exDetails = JSON.parse(exemptionsLog![exDetailsIdx + 1]) as { count: number };
    assert.equal(exDetails.count, 1);
  });

  // #9368: caso 260921 — 11 threads capturadas, captured-newsletter-articles.json `[]`.
  async function run0bBis(articlesContent: string) {
    const { exec, calls } = makeFakeExec(
      happyExecHandlers({
        "fetch-newsletter-threads.ts": () => ok(JSON.stringify({ threads_found: 2, threads_written: 2, skipped_no_body: 0 })),
        "capture-newsletter-urls.ts": () => ok(JSON.stringify({ processed: 2, skipped_already: 2, articles_produced: 0, urls_extracted: 0, urls_filtered: 0, always_consider_exemptions: [], config_warnings: [] })),
      }),
    );
    const { execAsync } = makeFakeExecAsync(happyExecAsyncHandlers());
    const logEventCalls: string[][] = [];
    const deps = baseDeps({
      exec: (script, args) => {
        if (script.includes("log-event")) logEventCalls.push(args);
        return exec(script, args);
      },
      execAsync,
      existsSync: () => true,
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: true, senders: ["email@newsletter.7min.ai"], since_hours: 48 } });
        }
        if (p.endsWith("captured-newsletters.json")) return JSON.stringify([{ thread_id: "a" }, { thread_id: "b" }]);
        if (p.endsWith("captured-newsletter-articles.json")) return articlesContent;
        return "[]";
      },
    });
    const result = await runStage0(
      ["--edition", "260921", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true", "--mcp-beehiiv", "true"],
      deps,
    );
    return { result, calls, logEventCalls };
  }

  it("#9368 — threads capturadas > 0 e 0 artigos gravados vira error no run-log (nunca warning silencioso)", async () => {
    const { result, calls, logEventCalls } = await run0bBis("[]");
    assert.equal(result.code, 0, "guard não aborta o Stage 0");
    const captureCall = calls.find((c) => c.script.includes("capture-newsletter-urls"));
    assert.ok(captureCall);
    const edIdx = captureCall!.args.indexOf("--edition");
    assert.ok(edIdx !== -1 && captureCall!.args[edIdx + 1] === "260921", "cursor por edição: --edition repassado");
    const errLog = logEventCalls.find((args) => args.includes("error") && args.some((a) => a.includes("0 artigos gravados")));
    assert.ok(errLog, `esperava log-event error, recebeu: ${JSON.stringify(logEventCalls)}`);
    const details = JSON.parse(errLog![errLog!.indexOf("--details") + 1]) as { threads: number; articles: number };
    assert.equal(details.threads, 2);
    assert.equal(details.articles, 0);
  });

  it("#9368 — com artigos gravados o guard não dispara", async () => {
    const { logEventCalls } = await run0bBis(JSON.stringify([{ url: "https://x.ai/news" }]));
    assert.ok(!logEventCalls.some((args) => args.some((a) => a.includes("0 artigos gravados"))));
  });
});
