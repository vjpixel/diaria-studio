/**
 * test/desbloqueia-claim-registro-17340.test.ts (#17340) — claim que só existe
 * no registro de sessões entra em `reivindicadas`. `gh` em memória; registro
 * real num diretório temporário.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDesbloqueioScan, type GhRunFn } from "../scripts/desbloqueia-scan.ts";
import { formatClaimComment } from "../scripts/lib/github-claim-marker.ts";
import { claimIssue, registerSession } from "../scripts/lib/session-registry.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const RECENTE = "2026-12-24T11:30:00.000Z";
const VENCIDA = "2026-12-20T11:30:00.000Z";

interface Cenario {
  registro?: { sessionId: string; at: string };
  github?: { sessionId: string; at: string };
  repo?: string;
  dataQuebrado?: boolean;
}

function scan({ registro, github, repo, dataQuebrado }: Cenario) {
  const root = mkdtempSync(join(tmpdir(), "desbloqueia-claim-17340-"));
  try {
    // `data/` como link sem alvo: o caso do Drive fechado.
    if (dataQuebrado) symlinkSync(join(root, "sumiu"), join(root, "data"), "junction");
    else registerSession(root, "develop", "quem-roda", { tag: "zen", startedAt: RECENTE });
    if (registro) {
      registerSession(root, "develop", registro.sessionId, { tag: "300", startedAt: registro.at });
      const target = repo ? { repo, number: 42 } : 42;
      assert.ok(claimIssue(root, "develop", registro.sessionId, target, "300", registro.at), "claim não gravada");
    }
    const comments = github
      ? [{ body: formatClaimComment({ kind: "overnight", host: "neo", ...github }), authorAssociation: "OWNER" }]
      : [];
    const run: GhRunFn = (args) =>
      args[1] === "list"
        ? {
            status: 0,
            stderr: "",
            stdout: JSON.stringify([
              { number: 42, title: "t", labels: [], body: "corpo", state: "OPEN", updatedAt: "2026-12-24T00:00:00Z" },
            ]),
          }
        : { status: 0, stderr: "", stdout: JSON.stringify({ comments }) };
    return runDesbloqueioScan(root, { runGh: withOwnerAuthors(run), sessionId: "minha", now: NOW, repo });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#17340 — claim do registro no desbloqueia-scan", () => {
  it("só no registro: reivindicada, fora da triagem", () => {
    const r = scan({ registro: { sessionId: "outra", at: RECENTE } });
    assert.equal(r.semSinalNaoTriadas.length, 0);
    assert.deepEqual(r.reivindicadas[0].claim, { kind: "develop", sessionId: "outra", host: "300", fonte: "registro" });
  });

  it("só no GitHub: reivindicada", () => {
    const r = scan({ github: { sessionId: "outra", at: RECENTE } });
    assert.equal(r.reivindicadas[0].claim?.host, "neo");
    assert.equal(r.reivindicadas[0].claim?.fonte, undefined);
  });

  it("nas duas: uma entrada só, com o marcador do GitHub (tem o instante)", () => {
    const r = scan({ registro: { sessionId: "outra", at: RECENTE }, github: { sessionId: "outra", at: RECENTE } });
    assert.equal(r.reivindicadas.length, 1);
    assert.equal(r.reivindicadas[0].claim?.at, RECENTE);
  });

  it("vencida no registro: segue na triagem", () => {
    const r = scan({ registro: { sessionId: "outra", at: VENCIDA } });
    assert.equal(r.reivindicadas.length, 0);
    assert.equal(r.semSinalNaoTriadas.length, 1);
  });

  it("claim da própria sessão não esconde a issue", () => {
    const r = scan({ registro: { sessionId: "minha", at: RECENTE }, github: { sessionId: "minha", at: RECENTE } });
    assert.equal(r.reivindicadas.length, 0);
    assert.equal(r.semSinalNaoTriadas.length, 1);
  });

  it("registro ilegível: o relatório avisa e a claim do GitHub ainda conta", (t) => {
    t.mock.method(console, "error", () => {});
    const r = scan({ dataQuebrado: true, github: { sessionId: "outra", at: RECENTE } });
    assert.match(r.registroNaoConferido ?? "", /registro de sessões NÃO VERIFICÁVEL/);
    assert.equal(r.reivindicadas.length, 1);
  });

  it("registro legível: sem o campo", () => {
    assert.equal("registroNaoConferido" in scan({}), false);
  });

  it("outro repo: a claim qualificada do registro conta", () => {
    const r = scan({ registro: { sessionId: "outra", at: RECENTE }, repo: "vjpixel/diaria-design" });
    assert.equal(r.reivindicadas[0].ref, "vjpixel/diaria-design#42");
  });
});
