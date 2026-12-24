/**
 * #16602 — link já publicado nunca é promovido pela cota de exploração nem
 * aprovado como destaque sem escolha do editor. Caso real da edição 261224:
 * o post da Anthropic saiu no RADAR de 261223, a cota o pôs no lugar do item
 * da Muse e o `apply-gate-edits --auto` o aprovou como D1.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { swapRepeatedDestaques } from "../scripts/apply-gate-edits.ts";
import {
  applyExplorationQuota,
  EXPLORATION_CONFIG_DEFAULTS,
} from "../scripts/lib/exploration-quota.ts";

const REPEATED = "https://www.anthropic.com/news/piloting-a-speed-limit";
const NOTE = "já saiu em 2026-12-23 (RADAR)";
const MUSE = "https://muse.example.org/network";
const B = "https://b.example.net/b";
const C = "https://c.example.com/c";
const D = "https://d.example.io/d";

type Art = { url: string; title: string; score: number; [k: string]: unknown };
const art = (url: string, score: number, extra: Record<string, unknown> = {}): Art => ({
  url,
  title: `Item ${url.slice(-12)}`,
  score,
  ...extra,
});
const hl = (a: Art, rank: number) => ({ rank, url: a.url, score: a.score, article: a });
const buckets = (radar: Art[], use_melhor: Art[] = []) => ({ lancamento: [], radar, use_melhor, video: [] });
const repeated = (extra: Record<string, unknown> = {}) => art(REPEATED, 90, { dedup_destaque_only: NOTE, ...extra });

describe("cota de exploração ignora item já publicado (#16602)", () => {
  const highlights = [hl(art(B, 90), 1), hl(art(C, 85), 2), hl(art(MUSE, 80), 3)];
  const opts = {
    config: EXPLORATION_CONFIG_DEFAULTS,
    week: "2026-W52",
    weekUsageBefore: 0,
    affinityOf: (i: { url?: string }) => (i.url?.startsWith("https://www.anthropic.com") ? 0 : 0.5),
  };
  const finalist = (a: Art) => ({ url: a.url, score: a.score, bucket: "radar", article: a });

  it("não promove o link repetido (com o mesmo item sem a marca, promove)", () => {
    const control = applyExplorationQuota(highlights, [finalist(art(REPEATED, 84))], opts);
    assert.equal(control.promotion?.promoted_url, REPEATED);
    const r = applyExplorationQuota(highlights, [finalist(repeated({ score: 84 }))], opts);
    assert.equal(r.promotion, undefined);
    assert.equal(r.highlights[2].url, MUSE);
  });

  it("não marca como exploração o repetido que já veio entre os destaques", () => {
    const picked = [highlights[0], { ...hl(repeated(), 2), exploracao: true }, highlights[2]];
    const r = applyExplorationQuota<ReturnType<typeof hl> & { exploracao?: boolean }>(picked, [], opts);
    assert.equal(r.promotion, undefined);
    assert.equal(r.highlights.some((h) => h.exploracao === true), false);
  });
});

describe("swapRepeatedDestaques (#16602)", () => {
  const rep = repeated();
  const run = (o: {
    urls?: string[];
    keep?: string[];
    highlights?: ReturnType<typeof hl>[];
    runnersUp?: ReturnType<typeof hl>[];
    radar?: Art[];
    useMelhor?: Art[];
  }) => {
    const radar = o.radar ?? [rep, art(B, 85), art(C, 80), art(D, 70)];
    return swapRepeatedDestaques({
      urls: o.urls ?? [REPEATED, B, C],
      keep: o.keep ?? [],
      highlights: o.highlights ?? radar.map((a, i) => hl(a, i + 1)),
      runnersUp: o.runnersUp ?? [],
      buckets: buckets(radar, o.useMelhor),
    });
  };

  it("troca pelo próximo candidato e registra o motivo", () => {
    const r = run({});
    assert.deepEqual(r.urls, [B, C, D]);
    assert.deepEqual(r.swaps, [{ removido: REPEATED, substituto: D, motivo: `link já publicado: ${NOTE}` }]);
  });

  it("reconhece a marca pela URL canônica quando só a cópia do pool a tem", () => {
    const r = run({
      highlights: [hl(art(REPEATED, 90), 1), hl(art(D, 70), 2)],
      radar: [repeated({ url: "https://anthropic.com/news/piloting-a-speed-limit/" }), art(B, 85), art(C, 80), art(D, 70)],
    });
    assert.deepEqual(r.urls, [B, C, D]);
  });

  it("decisão do editor no gate e pedido de destaque no inbox não são revertidos", () => {
    assert.deepEqual(run({ keep: [REPEATED] }).swaps, []);
    const asked = repeated({ editor_destaque_request: "d1" });
    assert.deepEqual(run({ radar: [asked, art(B, 85), art(C, 80), art(D, 70)] }).swaps, []);
  });

  it("usa runners_up e nunca escolhe use_melhor, mesmo fato rebaixado ou outro repetido", () => {
    const tool = art("https://tool.example.org/t", 99);
    const demoted = art("https://e.example.org/e", 75, { same_fact_demoted: "x" });
    const old = art("https://f.example.org/f", 74, { old_publication_flagged: "já publicado na edição 260901" });
    const stale = art("https://g.example.org/g", 73, { stale_repeat_demoted: { days: 40 } });
    const r = run({
      highlights: [hl(rep, 1), hl(art(B, 85), 2), hl(art(C, 80), 3), hl(tool, 4), hl(demoted, 5), hl(old, 6), hl(stale, 7)],
      runnersUp: [hl(art(D, 70), 8)],
      radar: [rep, art(B, 85), art(C, 80), demoted, old, stale, art(D, 70)],
      useMelhor: [tool],
    });
    assert.deepEqual(r.urls, [B, C, D]);
  });

  it("perdeu o único negativo: prefere substituto negativo; sem um, avisa", () => {
    const neg = repeated({ negative_impact: true });
    const other = art("https://n.example.org/n", 60, { negative_impact: true });
    const withNeg = run({ radar: [neg, art(B, 85), art(C, 80), art(D, 70), other] });
    assert.deepEqual(withNeg.urls, [B, C, other.url]);
    assert.deepEqual(withNeg.warnings, []);
    const without = run({ radar: [neg, art(B, 85), art(C, 80), art(D, 70)] });
    assert.deepEqual(without.urls, [B, C, D]);
    assert.match(without.warnings.join(), /impacto negativo/);
  });

  it("não põe um 3º destaque do mesmo domínio", () => {
    const b1 = art("https://b.example.net/1", 85);
    const b2 = art("https://b.example.net/2", 80);
    const b3 = art("https://b.example.net/3", 75);
    const r = run({ urls: [REPEATED, b1.url, b2.url], radar: [rep, b1, b2, b3, art(D, 70)] });
    assert.deepEqual(r.urls, [b1.url, b2.url, D]);
  });

  it("com MD, item que o editor cortou não volta como substituto (#7401)", () => {
    const e = art("https://e.example.org/e", 60);
    const radar = [rep, art(B, 85), art(C, 80), art(D, 70), e];
    const r = swapRepeatedDestaques({
      urls: [REPEATED, B, C],
      keep: [],
      highlights: radar.map((a, i) => hl(a, i + 1)),
      runnersUp: [],
      allowed: [REPEATED, B, C, e.url],
      buckets: buckets(radar),
    });
    assert.deepEqual(r.urls, [B, C, e.url]);
  });

  it("sem substituto válido, o item só sai", () => {
    const r = run({ radar: [rep, art(B, 85), art(C, 80)] });
    assert.deepEqual(r.urls, [B, C]);
    assert.equal(r.swaps[0].substituto, null);
  });
});

describe("CLI apply-gate-edits (#16602)", () => {
  const script = resolve(import.meta.dirname, "..", "scripts", "apply-gate-edits.ts");
  function runCli(
    radar: Art[],
    args: (dir: string) => string[] = () => ["--auto"],
    opts: { cut?: string[]; previous?: string; previousGate?: string } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "gate-16602-"));
    const json = join(dir, "01-categorized.json");
    const out = join(dir, "01-approved.json");
    writeFileSync(
      json,
      JSON.stringify({ highlights: radar.map((a, i) => hl(a, i + 1)), runners_up: [], lancamento: [], radar, use_melhor: [], video: [] }),
    );
    const kept = radar.filter((a) => !opts.cut?.includes(a.url));
    writeFileSync(
      join(dir, "01-categorized.md"),
      `## Destaques\n\n1. [90] X — ${REPEATED} — 2026-12-23\n\n## Radar\n\n${kept.map((a, i) => `${i + 1}. [1] T — ${a.url} — 2026-12-23`).join("\n")}\n`,
    );
    if (opts.previous) writeFileSync(out, opts.previous);
    if (opts.previousGate) {
      writeFileSync(join(dir, ".step-1-gate.json"), opts.previousGate);
      writeFileSync(join(dir, ".step-1-gate.json.stale"), "velho");
    }
    const proc = spawnSync(
      process.execPath,
      ["--import", "tsx", script, "--json", json, "--out", out, "--inbox-md", join(dir, "inbox.md"), ...args(dir)],
      { encoding: "utf8" },
    );
    const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
    const stale = { approved: read("01-approved.json.stale"), gate: read(".step-1-gate.json.stale") };
    const raw = existsSync(out) ? readFileSync(out, "utf8") : null;
    const approved = raw ? JSON.parse(raw) : null;
    const gate = existsSync(join(dir, ".step-1-gate.json"))
      ? JSON.parse(readFileSync(join(dir, ".step-1-gate.json"), "utf8"))
      : null;
    rmSync(dir, { recursive: true, force: true });
    return { proc, raw, approved, gate, stale };
  }
  const pool = [repeated(), art(B, 85), art(C, 80), art(MUSE, 70)];
  const urls = (a: { highlights: Array<{ url: string }> }) => a.highlights.map((h) => h.url);

  it("--auto não aprova o repetido como D1, registra a troca e tira o item do RADAR", () => {
    const { proc, approved, gate } = runCli(pool);
    assert.equal(proc.status, 0, proc.stderr);
    assert.deepEqual(urls(approved), [B, C, MUSE]);
    assert.equal(approved.radar.some((a: Art) => a.url === REPEATED), false);
    assert.equal(gate.trocas_repetidas[0].substituto, MUSE);
    assert.equal(approved.highlights[0].url, B);
    assert.match(proc.stderr, /#16602/);
  });

  it("abaixo de 2 destaques sai com exit 2 sem gravar; arquivos anteriores viram .stale", () => {
    const fresh = runCli([repeated(), art(B, 85)]);
    assert.equal(fresh.proc.status, 2, fresh.proc.stderr);
    assert.equal(fresh.raw, null);
    assert.equal(fresh.gate, null);
    assert.match(fresh.proc.stderr, /ERRO #16602.*--origem agente/);
    const previous = '{"highlights":[]}';
    const previousGate = '{"auto_approved":true}';
    const again = runCli([repeated(), art(B, 85)], undefined, { previous, previousGate });
    assert.equal(again.proc.status, 2, again.proc.stderr);
    assert.equal(again.raw, null);
    assert.equal(again.gate, null);
    assert.deepEqual(again.stale, { approved: previous, gate: previousGate });
    assert.match(again.proc.stderr, /renomeado \(não apagado\).*01-approved\.json\.stale/);
  });

  it("--md --origem agente: item cortado do MD não volta", () => {
    const e = art("https://e.example.org/e", 60);
    const r = runCli([...pool, e], (dir) => ["--md", join(dir, "01-categorized.md"), "--origem", "agente"], { cut: [MUSE] });
    assert.equal(r.proc.status, 0, r.proc.stderr);
    assert.equal(urls(r.approved).includes(MUSE), false);
    assert.equal(urls(r.approved).includes(e.url), true);
  });

  it("--md: a escolha do editor fica; com --origem agente é trocada e não vira gate humano", () => {
    const md = (dir: string) => ["--md", join(dir, "01-categorized.md")];
    const editor = runCli(pool, md);
    assert.equal(urls(editor.approved)[0], REPEATED);
    assert.equal(editor.gate.origem, "editor");
    const agent = runCli(pool, (dir) => [...md(dir), "--origem", "agente"]);
    assert.equal(urls(agent.approved).includes(REPEATED), false);
    assert.equal(agent.gate.origem, "agente");
    assert.equal(agent.gate.auto_approved, true);
  });
});
