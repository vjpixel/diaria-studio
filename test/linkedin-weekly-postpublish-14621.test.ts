/**
 * test/linkedin-weekly-postpublish-14621.test.ts (#14621)
 *
 * Regressão: a task desktop `diaria-ln-semanal-conferencia-26w48` (30/11/2026)
 * morreu no prompt de permissão da primeira chamada
 * `mcp__claude-in-chrome__computer` (abrir o "Editar post"), sem ninguém para
 * aprovar, e o alarme só dizia "resultado ausente". Os casos abaixo travam:
 * (1) o roteiro só usa ferramentas do Chrome da allowlist do projeto, nunca
 * `computer`; (2) a menção é conferida no post publicado, em modo leitura,
 * por um snippet que acha o contêiner do texto DESTE post (a menção de outro
 * post na mesma página não aprova, e a proteção `wrong-field` continua); (3)
 * o e-mail do alarme separa "a task começou e parou" de "a task não começou".
 * Só arquivos temporários.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { auditFeedPostMention, buildPublishedPostSnippet, type FeedMentionTarget } from "../scripts/lib/linkedin-feed-mention-audit.ts";
import {
  FEED_POST_MENTION_REL,
  MentionAuditInputError,
  parseDomJson,
  publishedPostSnippetFor,
  runMentionAudit,
} from "../scripts/weekly-feed-post-mention-audit.ts";
import { feedPostPath } from "../scripts/lib/weekly-feed-post-review.ts";
import { checkLinkedinArticleMentionGate } from "../scripts/lib/linkedin-article-mention-gate.ts";
import {
  POSTPUBLISH_STARTED_REL,
  POSTPUBLISH_TASK_PLAYBOOK,
  buildPostPublishTaskSpec,
} from "../scripts/lib/linkedin-weekly-postpublish.ts";
import { writeStartedMarker } from "../scripts/linkedin-weekly-postpublish-check.ts";
import { diagnoseRun, evaluate, run } from "../scripts/linkedin-weekly-postpublish-alarm.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TARGET: FeedMentionTarget = { name: "diar.ia.br", urn: "urn:li:organization:110742958" };
const SOURCE = "Saiu a edição da semana da newsletter, com o que importou em IA nestes sete dias.\n\nSiga a @diar.ia.br para receber mais.\n";

// ─── DOM falso mínimo para rodar o snippet sem navegador ────────────────────
class El {
  children: El[] = [];
  parent: El | null = null;
  constructor(public tag: string, public attrs: Record<string, string> = {}, public ownText = "") {}
  add(...c: El[]): this { for (const x of c) { x.parent = this; this.children.push(x); } return this; }
  get innerText(): string { return [this.ownText, ...this.children.map((c) => c.innerText)].filter(Boolean).join(" "); }
  get textContent(): string { return this.innerText; }
  get parentElement(): El | null { return this.parent; }
  getAttribute(n: string): string | null { return this.attrs[n] ?? null; }
  descendants(): El[] { return this.children.flatMap((c) => [c, ...c.descendants()]); }
  contains(o: El): boolean { return o === this || this.descendants().includes(o); }
  querySelectorAll(sel: string): El[] {
    if (sel === "a") return this.descendants().filter((e) => e.tag === "a");
    return this.descendants().filter((e) => e.attrs["data-entity-urn"] !== undefined);
  }
}
function runSnippet(snippet: string, body: El): unknown {
  const doc = { querySelectorAll: (sel: string) => (sel === "body *" ? body.descendants() : []) };
  const loc = { href: "https://www.linkedin.com/feed/update/urn:li:activity:1/" };
  return JSON.parse(new Function("document", "location", `return ${snippet}`)(doc, loc));
}
const mentionLink = (href: string) => new El("a", { href }, "diar.ia.br");
/** Página do post com outro post (vertical diário) que também menciona a página de verdade. */
function page(thisPostLink: El | null): El {
  const textBox = new El("span", {}, "Saiu a edição da semana da newsletter, com o que importou em IA nestes sete dias. Siga a");
  if (thisPostLink) textBox.add(thisPostLink);
  else textBox.ownText += " diar.ia.br";
  textBox.add(new El("span", {}, "para receber mais."));
  const other = new El("div").add(new El("span", {}, "Vídeo do dia. Siga a").add(mentionLink("/company/diar.ia.br/")));
  return new El("body").add(new El("main").add(new El("div").add(textBox), other));
}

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
    // #16363: javascript_tool é a exceção consciente (fora da allowlist do projeto), declarada no roteiro.
    for (const t of cited) {
      if (t === "mcp__claude-in-chrome__javascript_tool") continue;
      assert.ok(allowed.has(t), `${t} citada no roteiro mas fora da allowlist (pediria permissão)`);
    }
    assert.match(md, /\*\*fora da allowlist do projeto\*\*/);
  });

  it("confere no permalink com --post-snippet, sem fallback na página de atividade, e marca o início antes do Chrome", () => {
    assert.ok(md.includes("--post-snippet --cycle {CICLO}"));
    assert.match(md, /Sem permalink legível, a menção fica "não conferida"/);
    assert.ok(!/siga na página de atividade/i.test(md));
    const started = md.indexOf("--mark-started");
    const chrome = md.indexOf("ToolSearch");
    assert.ok(started > 0 && started < chrome, "--mark-started precisa vir antes do carregamento do Chrome");
  });

  it("o prompt da task proíbe computer e não manda usar o modo de edição", () => {
    const s = buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w49", publishMonday: "261207", publishTime: "09:30" });
    assert.match(s.prompt, /nunca a ferramenta computer/);
    assert.ok(!/modo de edição/.test(s.prompt));
    assert.match(s.prompt, /--mark-started/);
  });
});

describe("#14621: snippet do post publicado", () => {
  const snippet = buildPublishedPostSnippet(SOURCE, TARGET);
  const judge = (body: El) => auditFeedPostMention({ sourceText: SOURCE, dom: parseDomJson(JSON.stringify(runSnippet(snippet, body))), target: TARGET });

  it("menção real no texto deste post aprova", () => {
    const a = judge(page(mentionLink("https://www.linkedin.com/company/diar.ia.br/")));
    assert.deepEqual([a.ok, a.status], [true, "mention"]);
  });
  it("menção de OUTRO post na página não aprova este (nome sem link neste post)", () => {
    const a = judge(page(null));
    assert.equal(a.ok, false);
    assert.equal(a.status, "unverified");
  });
  it("re-review: post que PERDEU o nome, com menção em outro elemento do card, reprova (missing)", () => {
    const textBox = new El("span", {}, "Saiu a edição da semana da newsletter, com o que importou em IA nestes sete dias. Siga para receber mais.");
    const comments = new El("div").add(
      new El("span", {}, "Comentário: ótima edição, sigam a").add(mentionLink("https://www.linkedin.com/company/diar.ia.br/")),
      new El("span", {}, "Outro comentário longo sobre o tema da semana, com bastante texto para inflar o card inteiro e passar do teto."),
    );
    const card = new El("article").add(new El("div").add(textBox), comments);
    const body = new El("body").add(new El("main").add(card));
    const a = judge(body);
    // #16099: o texto perdeu "a @diar.ia.br" (divergência real): text-differs, com a menção lida no texto = missing.
    assert.equal(a.ok, false);
    assert.equal(a.status, "text-differs");
    assert.equal(a.mentionStatus, "missing");
  });
  it("re-review: só o NOME some (\"Siga a para receber mais.\"), menção em outro elemento do card: segue missing (#16099)", () => {
    const textBox = new El("span", {}, "Saiu a edição da semana da newsletter, com o que importou em IA nestes sete dias. Siga a para receber mais.");
    const comments = new El("div").add(
      new El("span", {}, "Comentário: ótima edição, sigam a").add(mentionLink("https://www.linkedin.com/company/diar.ia.br/")),
      new El("span", {}, "Outro comentário longo sobre o tema da semana, com bastante texto para inflar o card inteiro e passar do teto."),
    );
    const card = new El("article").add(new El("div").add(textBox), comments);
    const a = judge(new El("body").add(new El("main").add(card)));
    assert.equal(a.ok, false);
    assert.equal(a.status, "missing");
  });
  it("texto do post em linhas separadas: sobe até o contêiner que tem o nome", () => {
    const post = new El("div").add(
      new El("span", {}, "Saiu a edição da semana da newsletter, com o que importou em IA nestes sete dias."),
      new El("span", {}, "Siga a").add(mentionLink("https://www.linkedin.com/company/diar.ia.br/"), new El("span", {}, "para receber mais.")),
    );
    const a = judge(new El("body").add(new El("main").add(post)));
    assert.deepEqual([a.ok, a.status], [true, "mention"]);
  });
  it("link para o site neste post reprova", () => {
    const a = judge(page(mentionLink("https://diar.ia.br/")));
    assert.deepEqual([a.ok, a.status], [false, "site-link"]);
  });
  it("página sem o texto deste post devolve erro, que o --dom-json recusa", () => {
    const body = new El("body").add(new El("div", {}, "Vídeo do dia. Siga a").add(mentionLink("/company/diar.ia.br/")));
    const out = runSnippet(snippet, body) as { error?: string };
    assert.equal(out.error, "post nao encontrado na pagina");
    assert.throws(() => parseDomJson(JSON.stringify(out)), MentionAuditInputError);
  });
});

describe("#14621: CLI do --post-snippet", () => {
  it("--post-snippet com --dom-json junto sai 1 sem ler nada", () => {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/weekly-feed-post-mention-audit.ts"), "--post-snippet", "--cycle", "26w49", "--dom-json", "x.json"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Uso:/);
  });
  it("ln-feed-post.txt ausente: MentionAuditInputError", () => {
    const dir = mkdtempSync(join(tmpdir(), "ln-14621-nofeed-"));
    try {
      assert.throws(() => publishedPostSnippetFor(dir, TARGET), MentionAuditInputError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("snippet do ciclo + --dom-json grava resultado que a trava do --record aceita", () => {
    const weeklyRoot = mkdtempSync(join(tmpdir(), "ln-14621-"));
    try {
      const cycleDir = join(weeklyRoot, "26w49");
      mkdirSync(dirname(feedPostPath(cycleDir)), { recursive: true });
      writeFileSync(feedPostPath(cycleDir), SOURCE);
      const dom = runSnippet(publishedPostSnippetFor(cycleDir, TARGET), page(mentionLink("/company/110742958/")));
      const domPath = join(weeklyRoot, "dom-14621.json");
      writeFileSync(domPath, JSON.stringify(dom));
      const audit = runMentionAudit({ cycleDir, domJsonPath: domPath, target: TARGET, now: new Date("2026-12-07T13:00:00Z") });
      assert.equal(audit.status, "mention");
      assert.equal(JSON.parse(readFileSync(join(cycleDir, FEED_POST_MENTION_REL), "utf8")).status, "mention");
      assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261207", weeklyRoot }).ok, true);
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
  it("run() põe a linha do diagnóstico no corpo do e-mail", async () => {
    const root = mkdtempSync(join(tmpdir(), "ln-14621-run-"));
    const cycleDir = join(root, "data/weekly/26w48");
    mkdirSync(join(cycleDir, "_internal"), { recursive: true });
    writeFileSync(join(cycleDir, "_internal/ln-postpublish-expected.json"), JSON.stringify(expected));
    writeStartedMarker(cycleDir, "26w48", "261130", new Date("2026-11-30T12:50:30Z"));
    const bodies: string[] = [];
    const send = async (m: { subject: string; body: string }) => { bodies.push(m.body); return { ok: true }; };
    try {
      assert.equal(await run(root, false, now, send), 0);
      assert.equal(bodies.length, 1);
      assert.match(bodies[0], /Diagnóstico: a task COMEÇOU \(2026-11-30T12:50:30\.000Z\)/);
      assert.match(bodies[0], /Caminho manual na máquina que colou o artigo \(em geral o Neo\)/);
      assert.doesNotMatch(bodies[0], /\b(no|do) Neo\b/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#16090: diagnóstico acionável sem marcador de início", () => {
  const expected = { cycle: "26w51", publishMonday: "261221", publishTime: "09:30", fireAt: "2026-12-21T12:50:00Z" };
  const now = new Date("2026-12-21T17:00:00Z");

  it("sem marcador: diz o atraso e dá o roteiro de conferência na máquina que colou o artigo (app, task, permissão), sem afirmar causa", () => {
    const d = diagnoseRun(expected, null, [null, null], now);
    assert.match(d, /sem marcador de início/);
    assert.match(d, /250 min depois do horário esperado/);
    assert.match(d, /app Claude desktop estava aberto/);
    // #17224: a task pode nascer fora do Neo; ele só aparece como o caso usual.
    assert.match(d, /na máquina que colou o artigo \(em geral o Neo\)/);
    assert.doesNotMatch(d, /\b(no|do) Neo\b/);
    assert.match(d, /diaria-ln-semanal-conferencia-26w51/);
    assert.match(d, /pedido de permissão/);
    assert.match(d, /Causas prováveis/);
    assert.doesNotMatch(d, /COMEÇOU/);
  });
  it("marcador de outra semana é dito como de outra run", () => {
    const d = diagnoseRun(expected, { em: "2026-12-14T12:50:30Z" }, [null, null], now);
    assert.match(d, /2026-12-14T12:50:30Z, anterior à publicação/);
  });
  it("sem `now` (chamada antiga) o texto segue válido, sem o atraso", () => {
    const d = diagnoseRun(expected, null, [null, null]);
    assert.match(d, /sem marcador de início/);
    assert.doesNotMatch(d, /min depois/);
  });
});
