/**
 * test/linkedin-weekly-postpublish-14621.test.ts (#14621)
 *
 * Regressão: a task desktop `diaria-ln-semanal-conferencia-26w48` (30/11/2026)
 * morreu no prompt de permissão da primeira chamada
 * `mcp__claude-in-chrome__computer` (abrir o "Editar post"), sem ninguém para
 * aprovar, e o alarme só dizia "resultado ausente". Os casos abaixo travam:
 * (1) o roteiro só usa ferramentas do Chrome da allowlist do projeto, nunca
 * `computer`; (2) a menção é conferida pelo href do post publicado
 * (`--post-href`), em modo leitura; (3) o e-mail do alarme separa "a task
 * começou e parou" de "a task não começou". Só arquivos temporários.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { auditFeedPostMentionFromHref, type FeedMentionTarget } from "../scripts/lib/linkedin-feed-mention-audit.ts";
import { FEED_POST_MENTION_REL, runMentionAuditFromHref } from "../scripts/weekly-feed-post-mention-audit.ts";
import { feedPostPath } from "../scripts/lib/weekly-feed-post-review.ts";
import { checkLinkedinArticleMentionGate } from "../scripts/lib/linkedin-article-mention-gate.ts";
import {
  POSTPUBLISH_STARTED_REL,
  POSTPUBLISH_TASK_PLAYBOOK,
  buildPostPublishTaskSpec,
} from "../scripts/lib/linkedin-weekly-postpublish.ts";
import { writeStartedMarker } from "../scripts/linkedin-weekly-postpublish-check.ts";
import { diagnoseRun, evaluate } from "../scripts/linkedin-weekly-postpublish-alarm.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TARGET: FeedMentionTarget = { name: "diar.ia.br", urn: "urn:li:organization:110742958" };
const SOURCE = "Saiu a edição da semana da newsletter, com o que importou em IA.\n\nSiga a @diar.ia.br para receber mais.\n";

describe("#14621: roteiro sem a ferramenta computer", () => {
  const md = readFileSync(join(ROOT, POSTPUBLISH_TASK_PLAYBOOK), "utf8");
  const settings = JSON.parse(readFileSync(join(ROOT, ".claude/settings.json"), "utf8")) as {
    permissions: { allow: string[] };
  };
  const allowed = new Set(settings.permissions.allow);

  it("nunca carrega nem manda chamar mcp__claude-in-chrome__computer", () => {
    assert.ok(!md.includes("mcp__claude-in-chrome__computer"), "roteiro cita a ferramenta computer pelo nome completo");
    assert.match(md, /Nunca chame `computer`/);
  });

  it("toda ferramenta do Chrome citada no roteiro está na allowlist do projeto", () => {
    const cited = [...new Set(md.match(/mcp__claude-in-chrome__[a-z_]+/g) ?? [])];
    assert.ok(cited.length >= 5, `esperava a lista do ToolSearch no roteiro, achou ${cited.join(", ")}`);
    for (const t of cited) assert.ok(allowed.has(t), `${t} citada no roteiro mas fora da allowlist (pediria permissão)`);
  });

  it("não abre o diálogo Editar post para ler: usa --post-href e marca o início antes do Chrome", () => {
    assert.ok(!/abra o menu "\.\.\." e escolha \*\*Editar post\*\*/.test(md));
    assert.ok(md.includes("--post-href"));
    const started = md.indexOf("--mark-started");
    const chrome = md.indexOf("ToolSearch");
    assert.ok(started > 0 && started < chrome, "--mark-started precisa vir antes do carregamento do Chrome");
  });

  it("o prompt da task proíbe computer e não manda usar o modo de edição", () => {
    const s = buildPostPublishTaskSpec({ cycle: "26w49", publishMonday: "261207", publishTime: "09:30" });
    assert.match(s.prompt, /nunca a ferramenta computer/);
    assert.ok(!/modo de edição/.test(s.prompt));
    assert.match(s.prompt, /--mark-started/);
  });
});

describe("#14621: auditFeedPostMentionFromHref", () => {
  it("href para a página (slug, id, relativo, com query) é menção", () => {
    for (const href of [
      "https://www.linkedin.com/company/diar.ia.br/",
      "https://linkedin.com/company/diar.ia.br",
      "https://www.linkedin.com/company/110742958/",
      "/company/diar.ia.br/",
      "https://www.linkedin.com/company/diar.ia.br/?trk=public_post",
    ]) {
      const a = auditFeedPostMentionFromHref({ href, target: TARGET, sourceText: SOURCE });
      assert.equal(a.status, "mention", href);
      assert.equal(a.ok, true);
    }
  });
  it("link para o site, lnkd.in ou outra empresa reprova com a correção", () => {
    for (const href of ["https://diar.ia.br/", "http://diar.ia.br", "https://lnkd.in/abc", "https://www.linkedin.com/company/outra/"]) {
      const a = auditFeedPostMentionFromHref({ href, target: TARGET, sourceText: SOURCE });
      assert.equal(a.ok, false, href);
      assert.equal(a.status, "site-link", href);
      assert.match(a.message, /Editar post/);
    }
  });
  it("nome sem link reprova como missing", () => {
    const a = auditFeedPostMentionFromHref({ href: null, target: TARGET, sourceText: SOURCE });
    assert.deepEqual([a.ok, a.status], [false, "missing"]);
  });
  it("texto revisado sem @diar.ia.br não pede menção", () => {
    const a = auditFeedPostMentionFromHref({ href: null, target: TARGET, sourceText: "Saiu a edição da semana." });
    assert.deepEqual([a.ok, a.status], [true, "not-needed"]);
  });
});

describe("#14621: --post-href grava o resultado que o --record aceita", () => {
  it("mention pelo href passa a trava do --record sem --mention-visual-ok; none reprova", () => {
    const weeklyRoot = mkdtempSync(join(tmpdir(), "ln-14621-"));
    try {
      const cycleDir = join(weeklyRoot, "26w49");
      mkdirSync(dirname(feedPostPath(cycleDir)), { recursive: true });
      writeFileSync(feedPostPath(cycleDir), SOURCE);
      const now = new Date("2026-12-07T13:00:00Z");
      const ok = runMentionAuditFromHref({ cycleDir, postHref: "https://www.linkedin.com/company/diar.ia.br/", target: TARGET, now });
      assert.equal(ok.status, "mention");
      const saved = JSON.parse(readFileSync(join(cycleDir, FEED_POST_MENTION_REL), "utf8"));
      assert.equal(saved.fonte, "post-href");
      assert.equal(saved.em, now.toISOString());
      assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261207", weeklyRoot }).ok, true);

      const bad = runMentionAuditFromHref({ cycleDir, postHref: "none", target: TARGET, now });
      assert.equal(bad.status, "missing");
      assert.equal(JSON.parse(readFileSync(join(cycleDir, FEED_POST_MENTION_REL), "utf8")).href, null);
      assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261207", weeklyRoot }).ok, false);
    } finally {
      rmSync(weeklyRoot, { recursive: true, force: true });
    }
  });
});

describe("#14621: diagnóstico do alarme", () => {
  const expected = { cycle: "26w48", publishMonday: "261130", publishTime: "09:30", fireAt: "2026-11-30T12:50:00Z" };
  const now = new Date("2026-11-30T17:00:00Z");
  const fresh = { em: "2026-11-30T12:55:00Z", ok: true, status: "mention" };

  it("caso 26w48: começou e morreu antes de qualquer resultado", () => {
    assert.ok(evaluate(expected, [null, null], [], [], now).length > 0);
    const d = diagnoseRun(expected, { em: "2026-11-30T12:50:30Z" }, [null, null]);
    assert.match(d, /COMEÇOU/);
    assert.match(d, /prompt de permissão/);
    assert.match(d, /diaria-ln-semanal-conferencia-26w48/);
  });
  it("sem marcador de início (ou marcador antigo): não rodou ou não replicou", () => {
    for (const started of [null, { em: "2026-11-23T12:50:00Z" }]) {
      const d = diagnoseRun(expected, started, [null, null]);
      assert.match(d, /sem marcador de início/);
      assert.match(d, /não rodou/);
      assert.match(d, /não replicou/);
    }
  });
  it("começou, conferiu a menção e parou antes da âncora", () => {
    assert.match(diagnoseRun(expected, { em: "2026-11-30T12:50:30Z" }, [fresh, null]), /parou antes de gravar a âncora/);
  });
  it("os dois resultados frescos: o problema é outro", () => {
    assert.match(diagnoseRun(expected, null, [fresh, fresh]), /gravou os dois resultados/);
  });
  it("writeStartedMarker grava no caminho que o alarme lê", () => {
    const dir = mkdtempSync(join(tmpdir(), "ln-14621-start-"));
    try {
      const p = writeStartedMarker(dir, "26w49", "261207", new Date("2026-12-07T12:51:00Z"));
      assert.equal(p, resolve(dir, POSTPUBLISH_STARTED_REL));
      assert.ok(existsSync(p));
      assert.equal(JSON.parse(readFileSync(p, "utf8")).em, "2026-12-07T12:51:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
