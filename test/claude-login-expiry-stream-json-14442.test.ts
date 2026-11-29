/**
 * #14442 — o detector do aviso de fim do login (#14435) casava a frase CITADA
 * no stream-json do review diário (o stderr do review carrega o stream inteiro,
 * inclusive `git diff`/`Read` de `claude-login-expiry.ts`, cujo docstring tem a
 * frase com datas). Depois de 02/12/2026 isso virava P1 falso "login vencido".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  handleClaudeSignInStderr,
  isStaleSignInWarning,
  parseSignInEndsWarning,
} from "../scripts/lib/claude-login-expiry.ts";
import { runReview, type NightlyChainDeps } from "../scripts/overnight/run-nightly-chain.ts";

/** Texto exato do aviso do CLI 2.1.332 (issue #14435). */
const REAL_WARNING =
  "Warning: this sign-in ends between 2026-11-29 and 2026-12-02 (in 1 day at the earliest). Renewing it does not move those dates. Run claude auth login before then, or use claude setup-token for unattended jobs.";

/** Docstring de `claude-login-expiry.ts`, como um `Read`/`git diff` o devolve. */
const DOCSTRING = [
  " * `claude -p` curto no `300` (CLI 2.1.332) imprimiu no stderr",
  " *",
  " *   Warning: this sign-in ends between 2026-11-29 and 2026-12-02 (in 1 day at",
  " *   the earliest). Renewing it does not move those dates.",
].join("\n");

/** Evento stream-json (uma linha) com o resultado de uma ferramenta que leu o arquivo. */
const STREAM_JSON_TOOL_RESULT = JSON.stringify({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: DOCSTRING }] },
});
/** Mesmo trecho num evento de texto do assistente, com `\n` reais escapados. */
const STREAM_JSON_ASSISTANT = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: `O aviso é:\n${REAL_WARNING}` }] },
});

const REVIEW_STDERR = [
  JSON.stringify({ type: "system", subtype: "init", session_id: "s" }),
  STREAM_JSON_TOOL_RESULT,
  STREAM_JSON_ASSISTANT,
  JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
].join("\n");

const NOW_AFTER = new Date("2026-12-10T12:00:00Z");
const NOW_BEFORE = new Date("2026-11-28T23:00:00Z");

describe("#14442 parseSignInEndsWarning só aceita o aviso em linha própria", () => {
  it("stream-json com a frase citada NÃO detecta", () => {
    assert.equal(parseSignInEndsWarning(REVIEW_STDERR), null);
    assert.equal(parseSignInEndsWarning(STREAM_JSON_TOOL_RESULT), null);
    assert.equal(parseSignInEndsWarning(STREAM_JSON_ASSISTANT), null);
  });
  it("docstring e linha de diff citando a frase NÃO detectam", () => {
    assert.equal(parseSignInEndsWarning(DOCSTRING), null);
    assert.equal(parseSignInEndsWarning(DOCSTRING.split("\n").map((l) => `+${l}`).join("\n")), null);
    assert.equal(parseSignInEndsWarning(`texto antes ${REAL_WARNING}`), null);
  });
  it("linha real do CLI detecta, sozinha ou no meio do stream-json", () => {
    const expected = { earliest: "2026-11-29", latest: "2026-12-02" };
    assert.deepEqual(parseSignInEndsWarning(REAL_WARNING), expected);
    assert.deepEqual(parseSignInEndsWarning(`${REVIEW_STDERR}\n${REAL_WARNING}\n${STREAM_JSON_TOOL_RESULT}`), expected);
    assert.deepEqual(parseSignInEndsWarning(`  ${REAL_WARNING}\r\n`), expected);
    assert.deepEqual(parseSignInEndsWarning(`\x1b[33m${REAL_WARNING}\x1b[0m`), expected);
  });
  it("datas tiradas da linha do aviso, não de uma citação anterior com outras datas", () => {
    const quoted = JSON.stringify({ text: "this sign-in ends between 2020-01-01 and 2020-01-02" });
    assert.deepEqual(parseSignInEndsWarning(`${quoted}\n${REAL_WARNING}`), { earliest: "2026-11-29", latest: "2026-12-02" });
  });
});

describe("#14442 aviso com data final vencida há mais de 1 dia é ignorado", () => {
  it("isStaleSignInWarning", () => {
    const w = { earliest: "2026-11-29", latest: "2026-12-02" };
    assert.equal(isStaleSignInWarning(w, NOW_AFTER), true);
    assert.equal(isStaleSignInWarning(w, NOW_BEFORE), false);
    // Fim do dia 02/12 + 1 dia = 03/12 23:59:59Z: ainda conta até lá.
    assert.equal(isStaleSignInWarning(w, new Date("2026-12-03T23:00:00Z")), false);
    assert.equal(isStaleSignInWarning(w, new Date("2026-12-04T00:00:01Z")), true);
    assert.equal(isStaleSignInWarning({ earliest: null, latest: null }, NOW_AFTER), false);
  });
  it("handleClaudeSignInStderr não levanta alarme para aviso velho", () => {
    let raised = 0;
    let warned = 0;
    const line = handleClaudeSignInStderr(REAL_WARNING, {
      repoRootAbs: "/nao-usado",
      host: "300",
      now: NOW_AFTER,
      logWarn: () => { warned++; },
      raise: () => { raised++; return { issueNumber: 1, url: "u", action: "created" }; },
    });
    assert.equal(line, null);
    assert.equal(raised, 0);
    assert.equal(warned, 0);
  });
  it("aviso real dentro da janela segue levantando o alarme", () => {
    let raised = 0;
    const line = handleClaudeSignInStderr(`${REVIEW_STDERR}\n${REAL_WARNING}`, {
      repoRootAbs: "/nao-usado",
      host: "300",
      now: NOW_BEFORE,
      logWarn: () => {},
      raise: () => { raised++; return { issueNumber: 77, url: "u", action: "created" }; },
    });
    assert.match(line ?? "", /issue #77/);
    assert.equal(raised, 1);
  });
});

describe("#14442 fase review da cadeia noturna", () => {
  function reviewWith(stderr: string): { raised: number; logged: string[] } {
    const root = mkdtempSync(join(tmpdir(), "nightly-review-14442-"));
    mkdirSync(join(root, "hermes", "scripts"), { recursive: true });
    writeFileSync(join(root, "hermes", "scripts", "opus-daily-diff-review.sh"), "#!/bin/sh\n");
    let raised = 0;
    const logged: string[] = [];
    const deps: NightlyChainDeps = {
      spawn: (() => ({ pid: 1, output: [], stdout: "", stderr, status: 0, signal: null })) as never,
      resolveClaudeBin: () => "/opt/claude",
      hasActiveOvernight: () => false,
      env: {},
      log: (l) => logged.push(l),
      checkClaudeSignInStderr: (_root, _phase, s) =>
        handleClaudeSignInStderr(s, {
          repoRootAbs: root,
          host: "300",
          // Antes do fim da janela citada: só a âncora de linha evita o alarme.
          now: NOW_BEFORE,
          logWarn: () => {},
          raise: () => { raised++; return { issueNumber: 9, url: "u", action: "created" }; },
        }),
    };
    runReview(root, "/opt/claude", deps);
    return { raised, logged };
  }
  it("stream-json do review citando a frase não abre P1 falso", () => {
    const r = reviewWith(REVIEW_STDERR);
    assert.equal(r.raised, 0);
    assert.ok(!r.logged.some((l) => l.includes("sign-in") || l.includes("login claude.ai")));
  });
  it("aviso real no stderr do review segue detectado", () => {
    assert.equal(reviewWith(`${REVIEW_STDERR}\n${REAL_WARNING}`).raised, 1);
  });
});
