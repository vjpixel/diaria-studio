/**
 * test/weekly-feed-post-review-clarice-skipped-15387.test.ts (#15387)
 *
 * Pacote 26w50 (12/12/2026): a Clarice ficou indisponível (#15269) e o editor
 * decidiu seguir sem ela. O `--mark` só aceitava `--clarice-filtered`, então o
 * post de feed ficou sem marcador e o `--check` do Passo 9 recusaria o texto
 * aprovado. `--clarice-skipped --reason` grava o marcador com `clarice: false`
 * e o motivo; o `--check` passa com um AVISO, nunca em silêncio. Só arquivos
 * temporários; a parte de CLI testa só a recusa de argumentos, que sai antes
 * de tocar `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  buildFeedPostReviewMarker,
  checkFeedPostReview,
  feedPostHash,
  feedPostPath,
  feedPostReviewPath,
  isFeedPostSkippedMarker,
} from "../scripts/lib/weekly-feed-post-review.ts";
import { FeedPostGuardError, runFeedPostReview } from "../scripts/weekly-feed-post-review.ts";

const TEXT =
  "Toda semana eu trago aqui as três notícias de IA que os leitores da minha newsletter mais clicaram:\n\n" +
  "O Google paga até 12 salários a quem aceitar sair da empresa.\n\n#InteligenciaArtificial";
const NOW = new Date("2026-12-12T12:00:00Z");
const MOTIVO = "Clarice fora do ar (#15269), editor decidiu seguir sem ela";

function cycleDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "feed-post-15387-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  return dir;
}

function skippedMarker(text: string = TEXT): unknown {
  const built = buildFeedPostReviewMarker({ text, humanizador: true, clariceFiltered: null, clariceSkippedReason: MOTIVO, now: NOW });
  assert.equal(built.ok, true, (built as { reason?: string }).reason);
  return (built as { marker: unknown }).marker;
}

describe("weekly-feed-post-review --clarice-skipped (#15387)", () => {
  it("incidente 26w50: sem Clarice e com motivo, o marcador grava clarice:false e o motivo", () => {
    const m = skippedMarker() as Record<string, unknown>;
    assert.equal(m.clarice, false);
    assert.equal(m.clarice_skipped, true);
    assert.equal(m.clarice_skipped_reason, MOTIVO);
    assert.equal(m.humanizador, true);
    assert.equal(m.hash, feedPostHash(TEXT));
    assert.equal("clarice_sugestoes" in m, false);
    assert.equal(isFeedPostSkippedMarker(m), true);
  });

  it("--check aceita o texto, mas sempre com AVISO que cita o motivo (nunca aprovação silenciosa)", () => {
    const r = checkFeedPostReview(TEXT, skippedMarker());
    assert.equal(r.ok, true);
    const { warnings } = r as { warnings: string[] };
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^AVISO: a Clarice NÃO passou/);
    assert.ok(warnings[0].includes(MOTIVO));
  });

  it("marcador normal (Clarice passou) não gera aviso", () => {
    const r = checkFeedPostReview(TEXT, {
      humanizador: true,
      clarice: true,
      em: NOW.toISOString(),
      hash: feedPostHash(TEXT),
      clarice_sugestoes: 0,
    });
    assert.equal(r.ok, true);
    assert.deepEqual((r as { warnings: string[] }).warnings, []);
  });

  it("motivo vazio ou só espaço é recusado", () => {
    for (const motivo of ["", "   "]) {
      const r = buildFeedPostReviewMarker({ text: TEXT, humanizador: true, clariceFiltered: null, clariceSkippedReason: motivo, now: NOW });
      assert.equal(r.ok, false);
      assert.match((r as { reason: string }).reason, /exige --reason/);
    }
  });

  it("não combina com --clarice-filtered nem com --allow-unapplied", () => {
    const comFiltrado = buildFeedPostReviewMarker({
      text: TEXT,
      humanizador: true,
      clariceFiltered: [],
      clariceSkippedReason: MOTIVO,
      now: NOW,
    });
    assert.match((comFiltrado as { reason: string }).reason, /não combina/);
    const comAllow = buildFeedPostReviewMarker({
      text: TEXT,
      humanizador: true,
      clariceFiltered: null,
      clariceSkippedReason: MOTIVO,
      allowUnapplied: "marca",
      now: NOW,
    });
    assert.match((comAllow as { reason: string }).reason, /não combina/);
  });

  it("humanizador e zero travessão continuam obrigatórios sem a Clarice", () => {
    const semHumanizador = buildFeedPostReviewMarker({
      text: TEXT,
      humanizador: false,
      clariceFiltered: null,
      clariceSkippedReason: MOTIVO,
      now: NOW,
    });
    assert.match((semHumanizador as { reason: string }).reason, /--humanizador/);
    const comTravessao = buildFeedPostReviewMarker({
      text: TEXT.replace("empresa.", "empresa — e só."),
      humanizador: true,
      clariceFiltered: null,
      clariceSkippedReason: MOTIVO,
      now: NOW,
    });
    assert.match((comTravessao as { reason: string }).reason, /travessão/);
  });

  it("edição depois do marcador sem Clarice invalida, como no modo normal", () => {
    const r = checkFeedPostReview(`${TEXT}\n\nParágrafo novo.`, skippedMarker());
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /mudou depois da revisão/);
  });

  it("marcador sem Clarice forjado (motivo vazio, clarice:true sem sugestões) é inválido", () => {
    const base = skippedMarker() as Record<string, unknown>;
    assert.equal(checkFeedPostReview(TEXT, { ...base, clarice_skipped_reason: " " }).ok, false);
    assert.equal(checkFeedPostReview(TEXT, { ...base, clarice: true }).ok, false);
    assert.equal(checkFeedPostReview(TEXT, { ...base, clarice_skipped: false }).ok, false);
  });

  it("mensagem de recusa sem --clarice-filtered aponta o caminho --clarice-skipped", () => {
    const r = buildFeedPostReviewMarker({ text: TEXT, humanizador: true, clariceFiltered: null, now: NOW });
    assert.match((r as { reason: string }).reason, /--clarice-skipped --reason/);
  });

  it("runFeedPostReview: mark sem Clarice grava o marcador e o check loga o AVISO", () => {
    const dir = cycleDir();
    try {
      writeFileSync(feedPostPath(dir), `${TEXT}\n`);
      runFeedPostReview({ cycleDir: dir, mode: "mark", humanizador: true, clariceSkippedReason: MOTIVO, now: NOW, log: () => {} });
      const marker = JSON.parse(readFileSync(feedPostReviewPath(dir), "utf8"));
      assert.equal(marker.clarice, false);
      assert.equal(marker.clarice_skipped_reason, MOTIVO);

      const logs: string[] = [];
      const out = runFeedPostReview({ cycleDir: dir, mode: "check", humanizador: false, now: NOW, log: (m) => logs.push(m) });
      assert.equal(out, `${TEXT}\n`);
      assert.ok(logs.some((l) => /SEM Clarice/.test(l)));
      assert.ok(logs.some((l) => l.startsWith("AVISO:") && l.includes(MOTIVO)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runFeedPostReview: --clarice-skipped com --clarice-filtered é recusado sem gravar marcador", () => {
    const dir = cycleDir();
    try {
      writeFileSync(feedPostPath(dir), TEXT);
      assert.throws(
        () =>
          runFeedPostReview({
            cycleDir: dir,
            mode: "mark",
            humanizador: true,
            clariceFilteredPath: join(dir, "s-filtrado.json"),
            clariceSkippedReason: MOTIVO,
            now: NOW,
            log: () => {},
          }),
        (e: unknown) => e instanceof FeedPostGuardError && /não combina/.test((e as Error).message),
      );
      assert.equal(existsSync(feedPostReviewPath(dir)), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI: argumentos inválidos do modo sem Clarice saem exit 1 antes de tocar data/", () => {
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/weekly-feed-post-review.ts", "--cycle", "26w50", ...args], {
        encoding: "utf8",
      });
    const semMotivo = run(["--mark", "--humanizador", "--clarice-skipped"]);
    assert.equal(semMotivo.status, 1, semMotivo.stderr);
    assert.match(semMotivo.stderr, /exige --reason/);
    const motivoVazio = run(["--mark", "--humanizador", "--clarice-skipped", "--reason="]);
    assert.equal(motivoVazio.status, 1, motivoVazio.stderr);
    const motivoComoValor = run(["--mark", "--humanizador", "--clarice-skipped", "Clarice fora"]);
    assert.equal(motivoComoValor.status, 1, motivoComoValor.stderr);
    assert.match(motivoComoValor.stderr, /não leva valor/);
    const reasonSozinho = run(["--check", "--reason", "x"]);
    assert.equal(reasonSozinho.status, 1, reasonSozinho.stderr);
    assert.match(reasonSozinho.stderr, /só vale junto com --clarice-skipped/);
    const skippedNoCheck = run(["--check", "--clarice-skipped", "--reason", "x"]);
    assert.equal(skippedNoCheck.status, 1, skippedNoCheck.stderr);
  });

  it("guard armado: as skills citam --clarice-skipped e mandam repassar o AVISO do --check", () => {
    const root = join(import.meta.dirname, "..");
    const linkedin = readFileSync(join(root, ".claude/skills/diaria-linkedin-semanal/SKILL.md"), "utf8");
    assert.match(linkedin, /weekly-feed-post-review\.ts --cycle \{cycle\} --mark --humanizador --clarice-skipped --reason/);
    assert.match(linkedin, /AVISO/);
    const pacote = readFileSync(join(root, ".claude/skills/diaria-pacote-semanal/SKILL.md"), "utf8");
    assert.match(pacote, /--clarice-skipped/);
  });
});
