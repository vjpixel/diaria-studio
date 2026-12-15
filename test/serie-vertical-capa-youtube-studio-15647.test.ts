/**
 * test/serie-vertical-capa-youtube-studio-15647.test.ts (#15647)
 *
 * A `/diaria-serie-vertical` partia da premissa "o 1º frame basta" e pulava o
 * Passo B3a (capa vertical pelo Studio web). O feed de Shorts só mostra a capa
 * (`sardefault.jpg`) quando o Short tem miniatura vertical própria, criada só
 * pelo Studio; sem ela, cai num frame automático (`oar*.jpg`). Os 5 verticais
 * da série saíram sem capa no YouTube.
 *
 * Cobre: (1) a skill não carrega mais a premissa e manda a capa pela Miniatura
 * do Studio web, conferida pelo `check-short-feed-cover.ts`; (2) o caminho de
 * confirmação que a skill usa (`short-vertical-cover.ts --edition-dir
 * data/cortes/{slug}`) funciona num registro de corte, inclusive na entrada
 * com `origin: "first_frame"` e sem `vertical_feed`, preservando o `aammdd`
 * do corte.
 *
 * Nada publica nem chama o YouTube: registro em diretório temporário.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as coverMain } from "../scripts/short-vertical-cover.ts";
import { SHORTS_PUBLISHED_FILE, type ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import { CORTE_SPEC_FILE } from "../scripts/lib/diaria/short-corte.ts";
import {
  keepStudioWebVerticalFeed,
  withCoverOriginEntry,
  withFirstFrameCoverOrigin,
  youtubeShortsCoverRecord,
  youtubeShortsVerticalCoverWarning,
} from "../scripts/lib/diaria/short-cover.ts";

const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");
const capa = skill.slice(skill.indexOf("## Capa: o 1º frame de cada versão"), skill.indexOf("## Fora do escopo"));

describe("#15647 SKILL.md da série: capa do YouTube pelo Studio web", () => {
  it("a premissa antiga saiu", () => {
    assert.doesNotMatch(skill, /o 1º frame basta/);
    assert.doesNotMatch(skill, /B3a[^.]*não vale para a série/);
  });

  it("a seção Capa manda a capa pela Miniatura do Studio web e confere o sardefault", () => {
    assert.ok(capa.length > 0, "seção Capa encontrada");
    assert.match(capa, /YouTube: a capa também sobe pelo Studio web \(#15647\)/);
    assert.match(capa, /Passo B3a/);
    assert.match(capa, /Detalhes → Miniatura/);
    assert.match(capa, /sardefault\.jpg/);
    assert.match(capa, /check-short-feed-cover\.ts --id \{id\}/);
    assert.match(capa, /short-vertical-cover\.ts\s+confirm \{AAMMDD\} --id \{id\} --studio-persisted/);
    assert.match(capa, /--edition-dir data\/cortes\/\{slug\}/);
    assert.match(capa, /diaria-capa-yt-\{slug\}/, "task one-shot quando o Short ainda não subiu");
    assert.match(capa, /MCP `scheduled-tasks`/, "a ferramenta da task está nomeada");
    assert.match(capa, /`create_scheduled_task` com\s+`taskId: "diaria-capa-yt-\{slug\}"`, `description:[^`]*`, `fireAt`/);
    assert.match(capa, /```text\n\s*Capa vertical do YouTube Short do corte \{slug\}/, "prompt da task pronto");
    assert.match(capa, /list_scheduled_tasks/, "o registro de quem faz o passo");
  });

  it("a task decide pelo state do status, não pelo exit code (exit 0 também é 'não publicado')", () => {
    assert.doesNotMatch(capa, /Se o passo 1 sair 0/, "exit 0 não significa studio_web");
    assert.match(capa, /Decidir pelo `state` do JSON do stdout, nunca só pelo\s+exit code/);
    assert.match(capa, /exit 0 com `state: "done"`\s+= feito/);
    assert.match(capa, /Decidir pelo campo state do JSON do passo 1,\s+nunca pelo exit code/);
    assert.match(capa, /reason "sem youtube_shorts no\s+registro do vertical" \(o timer ainda não publicou\)/);
    assert.match(capa, /state "pending"\s+com video_id null/);
    assert.match(capa, /taskId diaria-capa-yt-\{slug\}-r\{N\+1\}, description/);
    assert.match(capa, /N=1, taskId sem sufixo/);
    assert.match(capa, /`description: "Capa vertical do\s+YouTube Short do corte \{slug\}, tentativa 1"`/);
  });

  it("Passo 4 aponta para o bloco da capa e Passo 6 relata a capa vertical", () => {
    const p4 = skill.slice(skill.indexOf("## Passo 4"), skill.indexOf("## Passo 5"));
    const p6 = skill.slice(skill.indexOf("## Passo 6"), skill.indexOf("## Capa:"));
    assert.match(p4, /A capa vertical do feed não sai pelo timer/);
    assert.match(p6, /a capa vertical\s+do YouTube/);
  });
});

describe("#15647 registro do Short de corte com capa do 1º frame", () => {
  it("withCoverOriginEntry mantém vertical_feed manual e o aviso do Studio web", () => {
    const cover = youtubeShortsCoverRecord({ attempted: true, ok: true });
    const entry = withCoverOriginEntry(
      { destination: "youtube_shorts", status: "published", id: "Wu6r5oDEzoQ", scheduled_at: null, at: "t", cover: cover! },
      "first_frame",
    );
    assert.equal(entry.cover?.origin, "first_frame");
    assert.equal(entry.cover?.vertical_feed, "manual", "antes do #15647 o vertical_feed saía e o B3a sumia");
    const warning = youtubeShortsVerticalCoverWarning("Wu6r5oDEzoQ", entry.cover);
    assert.ok(warning, "o aviso do Studio web acende para o corte");
    assert.match(warning!, /Studio web/);
    assert.match(warning!, /check-short-feed-cover\.ts --id Wu6r5oDEzoQ/);
  });

  it("o studio_web aplicado no B3a sobrevive à re-execução (--update-scheduled) do corte", () => {
    const prior = { method: "thumbnails_set" as const, ok: true, vertical_feed: "studio_web" as const, origin: "first_frame" as const };
    const next = withFirstFrameCoverOrigin(youtubeShortsCoverRecord({ attempted: true, ok: true }));
    assert.equal(keepStudioWebVerticalFeed(next, prior)?.vertical_feed, "studio_web");
  });
});

describe("#15647 short-vertical-cover.ts no registro de um corte", () => {
  const CORTE_DATE = "261214";
  const VID = "Wu6r5oDEzoQ";
  const NOW = new Date("2026-12-14T16:00:00.000Z");
  let dir: string;
  let out: string[];
  let errs: string[];
  const deps = () => ({ log: (l: string) => out.push(l), err: (l: string) => errs.push(l), now: () => NOW });

  const ytEntry: ShortPublishedEntry = {
    destination: "youtube_shorts",
    status: "published",
    id: VID,
    url: `https://youtube.com/shorts/${VID}`,
    scheduled_at: null,
    at: "2026-12-14T15:05:00.000Z",
    // Registro do corte com capa do 1º frame (#15442): sem vertical_feed.
    cover: { method: "thumbnails_set", ok: true, origin: "first_frame" },
  };
  const fbEntry: ShortPublishedEntry = { destination: "facebook:diaria", status: "scheduled", id: "fb1", scheduled_at: null, at: "2026-12-14T14:00:00.000Z" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serie-capa-15647-"));
    out = [];
    errs = [];
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify({ slug: "ia-em-1-minuto-3", date: CORTE_DATE }));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, SHORTS_PUBLISHED_FILE), JSON.stringify({ aammdd: CORTE_DATE, entries: [ytEntry, fbEntry] }, null, 2));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("antes do timer (sem youtube_shorts): status sai 0 com not-applicable e o reason que o prompt da task cita", async () => {
    writeFileSync(join(dir, SHORTS_PUBLISHED_FILE), JSON.stringify({ aammdd: CORTE_DATE, entries: [fbEntry] }, null, 2));
    assert.equal(await coverMain(["status", CORTE_DATE, "--edition-dir", dir], deps()), 0, "exit 0 mesmo sem a capa: por isso a task lê o state");
    const st = JSON.parse(out.join("\n"));
    assert.equal(st.state, "not-applicable");
    assert.equal(st.reason, "sem youtube_shorts no registro do vertical");
    const cited = /reason "([^"]+)"\s*\(o timer ainda não publicou\)/.exec(capa.replace(/\s+/g, " "));
    assert.equal(cited?.[1], st.reason, "o prompt cita o reason exato do script");
  });

  it("status: pendente com o video_id; confirm: studio_web, resto do registro intacto", async () => {
    assert.equal(await coverMain(["status", CORTE_DATE, "--edition-dir", dir], deps()), 1);
    const st = JSON.parse(out.join("\n"));
    assert.equal(st.state, "pending");
    assert.equal(st.video_id, VID);

    out = [];
    const feedFile = join(dir, "feed-15647.json");
    writeFileSync(feedFile, JSON.stringify({ verdict: "capa", distance: 0.04, threshold: 0.2, image: "sardefault", feed_url: `https://i.ytimg.com/vi/${VID}/sardefault.jpg` }));
    assert.equal(await coverMain(["confirm", CORTE_DATE, "--id", VID, "--studio-persisted", "--feed-check", feedFile, "--edition-dir", dir], deps()), 0, errs.join("\n"));

    const saved = JSON.parse(readFileSync(join(dir, SHORTS_PUBLISHED_FILE), "utf8"));
    assert.equal(saved.aammdd, CORTE_DATE, "o aammdd do corte não muda");
    const yt = saved.entries.find((e: ShortPublishedEntry) => e.destination === "youtube_shorts");
    assert.equal(yt.cover.vertical_feed, "studio_web");
    assert.equal(yt.cover.origin, "first_frame", "a origem da capa fica");
    assert.equal(yt.cover.feed_check.verdict, "capa");
    assert.deepEqual(saved.entries.find((e: ShortPublishedEntry) => e.destination === "facebook:diaria"), fbEntry);

    assert.equal(await coverMain(["status", CORTE_DATE, "--edition-dir", dir], deps()), 0);
  });
});
