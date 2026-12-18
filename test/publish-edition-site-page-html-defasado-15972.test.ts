/**
 * #15972: `publish-edition-site-page` (a) recusa publicar quando o
 * `newsletter-final.html` foi renderizado de outra versão do `02-reviewed.md`
 * (carimbo do render, #10258) e (b) trata o "No commits between" do
 * `gh pr create` como "nada mudou", não como falha de push (code 3).
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHtmlRenderedFromCurrentReviewed,
  isNoCommitsBetweenError,
  productionDeps,
  publishEditionSitePage,
  NO_CHANGES_REASON,
  type GhRunner,
  type GitRunner,
  type PublishPageDeps,
} from "../scripts/publish-edition-site-page.ts";
import { writeRenderSourceStamp } from "../scripts/lib/newsletter-html-freshness.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function editionDirWith(reviewed: string, renderedFrom: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "diaria-15972-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), reviewed);
  if (renderedFrom !== null) {
    writeRenderSourceStamp(dir, renderedFrom);
  }
  return dir;
}

const INPUTS = {
  html: "<p>corpo</p>",
  title: "Título da edição",
  postUrl: "https://diar.ia.br/p/titulo-da-edicao",
  publishedAtIso: "2026-12-18T09:00:00Z",
};

function makeDeps(over: Partial<PublishPageDeps> = {}) {
  const escritas: string[] = [];
  const logs: string[] = [];
  let publishes = 0;
  const deps: PublishPageDeps = {
    readEditionInputs: () => INPUTS as never,
    writePage: (slug) => void escritas.push(slug),
    publish: () => {
      publishes++;
      return { pushed: true, prUrl: "https://github.com/vjpixel/diaria-studio/pull/1", prNumber: 1, prCreated: true };
    },
    log: (l) => void logs.push(l),
    ...over,
  };
  return { deps, escritas, logs, publishes: () => publishes };
}

describe("#15972 HTML defasado em relação ao 02-reviewed.md", () => {
  it("carimbo diferente do hash atual: recusa com code 4 e diz o que rodar, sem escrever nem publicar", () => {
    const dir = editionDirWith("nota nova do editor\n", "0".repeat(64));
    const h = makeDeps();
    const r = publishEditionSitePage(dir, h.deps);
    assert.equal(r.code, 4);
    if (r.code === 4) {
      assert.match(r.reason, /defasado/);
      assert.match(r.reason, /render-newsletter-html\.ts/);
      assert.match(r.reason, /substitute-image-urls\.ts/);
    }
    assert.equal(h.escritas.length, 0, "nunca escreve a página velha");
    assert.equal(h.publishes(), 0);
  });

  it("carimbo igual ao hash atual: segue e publica", () => {
    const dir = editionDirWith("texto\n", null);
    writeRenderSourceStamp(dir); // hasheia o 02-reviewed.md atual
    assert.equal(checkHtmlRenderedFromCurrentReviewed(dir), null);
    const h = makeDeps();
    const r = publishEditionSitePage(dir, h.deps);
    assert.equal(r.code, 0);
    assert.equal(h.publishes(), 1);
  });

  it("sem carimbo (render anterior ao #10258): checagem pulada, não bloqueia", () => {
    const dir = editionDirWith("texto\n", null);
    assert.equal(checkHtmlRenderedFromCurrentReviewed(dir), null);
  });
});

describe("#15972 'No commits between' = nada mudou", () => {
  it("isNoCommitsBetweenError reconhece a mensagem do gh (message ou stderr)", () => {
    assert.equal(isNoCommitsBetweenError(new Error("pull request create failed: No commits between master and site-publish/x")), true);
    assert.equal(isNoCommitsBetweenError(Object.assign(new Error("Command failed"), { stderr: "No commits between a and b" })), true);
    assert.equal(isNoCommitsBetweenError(new Error("HTTP 502")), false);
  });

  const git: GitRunner = (args) => {
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "master\n";
    if (args[0] === "rev-parse") return "deadbeef\ndeadbeef\n";
    if (args[0] === "status") return "";
    if (args[0] === "diff") return "";
    return "";
  };
  const lock = () => ({ ok: true, stdout: "", stderr: "" });

  it("productionDeps.publish devolve noChanges (sem lançar, sem tentar mergear)", () => {
    const ghCalls: string[][] = [];
    const gh: GhRunner = (args) => {
      ghCalls.push(args);
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "pr" && args[1] === "create") {
        throw new Error("pull request create failed: GraphQL: No commits between master and site-publish/meu-slug");
      }
      return "";
    };
    const deps = productionDeps("/repo", git, gh, lock, () => {});
    const result = deps.publish("meu-slug");
    assert.equal(result.noChanges, true);
    assert.equal(result.prCreated, false);
    assert.equal(result.prUrl, undefined);
    assert.equal(result.merged, true);
    assert.equal(result.mergeReason, NO_CHANGES_REASON);
    assert.ok(!ghCalls.some((c) => c[0] === "pr" && (c[1] === "view" || c[1] === "merge")));
  });

  it("outro erro do gh pr create continua propagando (code 3 no publishEditionSitePage)", () => {
    const gh: GhRunner = (args) => {
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "pr" && args[1] === "create") throw new Error("HTTP 502");
      return "";
    };
    const deps = productionDeps("/repo", git, gh, lock, () => {});
    assert.throws(() => deps.publish("meu-slug"), /HTTP 502/);
  });

  it("publishEditionSitePage com noChanges: code 0, mensagem própria, não é falha de push", () => {
    const h = makeDeps({
      publish: () => ({ pushed: true, prCreated: false, noChanges: true, merged: true, mergeReason: NO_CHANGES_REASON }),
    });
    const r = publishEditionSitePage("/x", h.deps);
    assert.equal(r.code, 0);
    if (r.code === 0) {
      assert.equal(r.merged, true);
      assert.equal(r.prUrl, undefined);
      assert.match(r.mergeReason ?? "", /nada mudou/);
    }
    assert.ok(h.logs.some((l) => /nada mudou/.test(l)));
    assert.ok(!h.logs.some((l) => /commit\/push falhou/.test(l)));
  });
});
