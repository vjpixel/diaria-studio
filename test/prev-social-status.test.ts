/**
 * test/prev-social-status.test.ts (#5756)
 *
 * O check 0l do Stage 0 acusava ~12 "posts sociais atrasados" em TODA edição,
 * indefinidamente, sobre um estado correto. Estes testes travam a distinção
 * que faltava: `scheduled` vencido só é informação em canal que REPORTA
 * status.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzePrevSocial,
  formatPrevSocialSummary,
  FIRE_AND_FORGET_PLATFORMS,
  parseDeferredLeadDueAt,
  parseDeferredLeadRunAfter,
} from "../scripts/lib/prev-social-status.ts";

const NOW = new Date("2026-08-20T20:00:00-03:00");
const PAST = "2026-08-20T10:00:00-03:00";
const FUTURE = "2026-08-21T10:00:00-03:00";

/**
 * Réplica fiel da forma real de uma edição: 3 destaques × 5 canais, PÓS
 * reconciliação (#5766 — `verify-social-worker-dispatch.ts` reconcilia
 * LinkedIn/Instagram/Threads contra o Worker; #6152 — `verify-twitter-posts.ts`
 * reconcilia Twitter via API GraphQL do Buffer. Ambos rodam antes deste check
 * 0l, então numa edição saudável os 4 chegam aqui já `published`; só
 * Facebook (parâmetro `fbStatus`) varia nos testes abaixo).
 */
function realisticEdition(fbStatus = "published") {
  const posts = [];
  for (const d of ["d1", "d2", "d3"]) {
    posts.push({ platform: "facebook", destaque: d, status: fbStatus, scheduled_at: PAST });
    for (const p of ["linkedin", "instagram", "threads", "twitter"]) {
      posts.push({ platform: p, destaque: d, status: "published", scheduled_at: PAST });
    }
  }
  return posts;
}

describe("prev-social-status — o falso alarme diário (#5756)", () => {
  it("edição inteiramente saudável não gera achado nenhum", () => {
    const r = analyzePrevSocial(realisticEdition(), NOW);

    // Antes do #5756 este mesmo input produzia "12 posts sociais com
    // status=scheduled e scheduled_at já passado" — todo dia, para sempre.
    // Pós-#6152 o Twitter ganhou reconciliador próprio
    // (`verify-twitter-posts.ts`); o único canal terminal por desenho é o
    // TikTok (#14859), ausente desta edição — todos chegam aqui `published`.
    assert.deepEqual(r.findings, []);
    assert.equal(r.terminalByDesign, 0);
    assert.equal(r.total, 15);
  });

  it("#6152 — Twitter não é mais exceção; #14859 — só canal sem reconciliador (TikTok; Short do #16582) é terminal por desenho", () => {
    assert.deepEqual([...FIRE_AND_FORGET_PLATFORMS], ["tiktok", "youtube"]);
  });

  it("REGRESSÃO #14859: carrossel do TikTok vencido em 'scheduled' não vira alarme falso diário", () => {
    const posts = ["d1", "d2", "d3", "um"].map((destaque) => ({
      platform: "tiktok",
      destaque,
      status: "scheduled",
      scheduled_at: PAST,
      buffer_post_id: "6b14",
    }));
    const r = analyzePrevSocial(posts, NOW);
    assert.deepEqual(r.findings, []);
    assert.equal(r.terminalByDesign, 4);
  });

  it("#5766/#6152 LinkedIn/Instagram/Threads/Twitter vencidos em 'scheduled' AGORA são achado — reconciliação não rodou/falhou", () => {
    const posts = ["linkedin", "instagram", "threads", "twitter"].map((platform) => ({
      platform,
      destaque: "d1",
      status: "scheduled",
      scheduled_at: PAST,
    }));
    const r = analyzePrevSocial(posts, NOW);
    assert.equal(r.findings.length, 4);
    assert.ok(r.findings.every((f) => f.reason === "overdue-pollable"));
  });

  it("Facebook vencido em 'scheduled' É achado — ali o silêncio significa algo", () => {
    const r = analyzePrevSocial(realisticEdition("scheduled"), NOW);

    // O verify-facebook-posts.ts do check 0k teria virado para "published"
    // se o post tivesse saído. Continuar "scheduled" depois da hora é sinal.
    assert.equal(r.findings.length, 3);
    assert.ok(r.findings.every((f) => f.platform === "facebook" && f.reason === "overdue-pollable"));
  });

  it("Facebook agendado para o FUTURO não é achado", () => {
    const r = analyzePrevSocial(
      [{ platform: "facebook", destaque: "d1", status: "scheduled", scheduled_at: FUTURE }],
      NOW,
    );
    assert.deepEqual(r.findings, []);
  });

  it("'failed' é achado em QUALQUER canal, inclusive fire-and-forget", () => {
    const posts = [
      { platform: "linkedin", destaque: "d1", status: "failed", scheduled_at: PAST },
      { platform: "facebook", destaque: "d2", status: "failed", scheduled_at: PAST },
    ];
    const r = analyzePrevSocial(posts, NOW);

    // `failed` é o script LOCAL dizendo que o dispatch não saiu — não uma
    // inferência sobre estado remoto. Vale para todo canal.
    assert.equal(r.findings.length, 2);
    assert.ok(r.findings.every((f) => f.reason === "failed"));
  });

  it("scheduled_at ausente ou inválido não vira achado por acidente", () => {
    const r = analyzePrevSocial(
      [
        { platform: "facebook", destaque: "d1", status: "scheduled", scheduled_at: null },
        { platform: "facebook", destaque: "d2", status: "scheduled", scheduled_at: "não é data" },
      ],
      NOW,
    );
    // Sem timestamp confiável não há como afirmar "vencido" — silêncio é
    // melhor que um alarme que o editor não consegue verificar.
    assert.deepEqual(r.findings, []);
  });

  it("platform com caixa diferente ainda é reconhecida", () => {
    const r = analyzePrevSocial(
      [{ platform: "Facebook", destaque: "d1", status: "scheduled", scheduled_at: PAST }],
      NOW,
    );
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].platform, "facebook");
  });

  it("lista vazia é silêncio, não erro", () => {
    const r = analyzePrevSocial([], NOW);
    assert.deepEqual(r.findings, []);
    assert.equal(r.total, 0);
  });
});

describe("prev-social-status — resumo", () => {
  it("sem achados, não há mensagem — silêncio é o comportamento correto", () => {
    assert.equal(formatPrevSocialSummary(analyzePrevSocial(realisticEdition(), NOW), "260819"), null);
  });

  it("com achados, nomeia canal, destaque e motivo", () => {
    const s = formatPrevSocialSummary(analyzePrevSocial(realisticEdition("scheduled"), NOW), "260819");
    assert.ok(s);
    assert.match(s, /260819/);
    // Rótulo em pt-BR, não a tag interna: a frase é lida pelo editor.
    assert.match(s, /facebook\/d1 \(agendado e não publicado\)/);
    assert.ok(!s.includes("overdue-pollable"), "tag técnica não deve vazar para a frase do editor");
  });
});

describe("check-prev-social-status CLI (#5756, lacuna do review da PR #5762)", () => {
  it("arquivo ausente é SILENCIOSO e exit 0 — primeira edição não é alarme", () => {
    const dir = mkdtempSync(join(tmpdir(), "prev-social-"));
    try {
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/check-prev-social-status.ts", "--prev-dir", dir, "--json"],
        { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
      );
      assert.equal(r.status, 0, "edição sem posts sociais não pode falhar o preflight");
      const out = JSON.parse(r.stdout.trim());
      assert.deepEqual(out.findings, []);
      assert.equal(out.file, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem --file nem --prev-dir sai 2 com mensagem de uso", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-prev-social-status.ts"], {
      cwd: join(import.meta.dirname, ".."),
      encoding: "utf8",
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Uso: npx tsx scripts\/check-prev-social-status\.ts/);
  });

  it("edição saudável imprime a linha de silêncio, não um alarme", () => {
    const dir = mkdtempSync(join(tmpdir(), "prev-social-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      writeFileSync(
        join(dir, "_internal", "06-social-published.json"),
        JSON.stringify({ posts: realisticEdition() }),
        "utf8",
      );
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/check-prev-social-status.ts", "--prev-dir", dir],
        { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
      );
      assert.equal(r.status, 0);
      // O playbook decide entre alertar e seguir pelo texto desta linha —
      // se ela mudar, o §0l passa a interpretar errado.
      assert.match(r.stdout, /nenhum post social exige atenção/);
      // #6152 — nenhum canal desta edição fica terminal por desenho (o TikTok,
      // #14859, não está nela; os demais já reconciliados a published).
      assert.match(r.stdout, /0 em estado terminal por desenho, 15 no total/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Facebook vencido imprime a linha de alerta com a edição nomeada", () => {
    const dir = mkdtempSync(join(tmpdir(), "prev-social-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      // Data explicitamente antiga: os testes de unidade fixam `NOW`, mas o
      // CLI usa o relógio real — uma fixture "hoje às 10h" pode estar no
      // futuro dependendo da hora em que a suíte roda, e o teste passaria ou
      // falharia conforme o horário.
      const posts = realisticEdition("scheduled").map((p) => ({
        ...p,
        scheduled_at: "2020-01-01T10:00:00-03:00",
      }));
      writeFileSync(join(dir, "_internal", "06-social-published.json"), JSON.stringify({ posts }), "utf8");
      const r = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/check-prev-social-status.ts",
          "--prev-dir",
          dir,
          "--prev-edition",
          "260819",
        ],
        { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
      );
      assert.equal(r.status, 0, "o check é informativo — nunca bloqueia a edição, mesmo com achado");
      assert.match(r.stdout, /edição anterior 260819:/);
      assert.match(r.stdout, /3 post\(s\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#14897: TikTok adiado por deferred_lead e nunca reexecutado", () => {
  const deferred = (dueAt: string) =>
    `deferred_lead: dueAt ${dueAt} a mais de 36 h do dispatch (fila de 10 posts/canal do plano free da Buffer); rode de novo depois de ${new Date(Date.parse(dueAt) - 36 * 3_600_000).toISOString()}`;

  it("entry skipped com deferred_lead e dueAt vencido vira achado deferred-never-rerun", () => {
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d3", status: "skipped", scheduled_at: null, reason: deferred(PAST) }],
      NOW,
    );
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].reason, "deferred-never-rerun");
    assert.equal(report.findings[0].scheduled_at, PAST);
    assert.match(formatPrevSocialSummary(report, "260820") ?? "", /tiktok\/d3 \(adiado .*nunca reexecutado/);
  });

  it("Stage 0 roda antes do dueAt, já depois do 'rode de novo depois de': acusa deferred-pending-rerun", () => {
    // FUTURE = NOW + 14 h → horário de reexecução (FUTURE - 36 h) já passou
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d3", status: "skipped", scheduled_at: null, reason: deferred(FUTURE) }],
      NOW,
    );
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].reason, "deferred-pending-rerun");
    assert.equal(report.findings[0].scheduled_at, FUTURE);
    assert.match(formatPrevSocialSummary(report, "260820") ?? "", /tiktok\/d3 \(adiado .*ainda não reexecutado, agendar agora/);
  });

  it("REGRESSÃO #14901: o rótulo manda pelo caminho que AGENDA, nunca só pelo prep", () => {
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d3", status: "skipped", scheduled_at: null, reason: deferred(FUTURE) }],
      NOW,
    );
    const summary = formatPrevSocialSummary(report, "260820") ?? "";
    // caminho acionável com a edição ANTERIOR já preenchida (não o placeholder)
    assert.match(summary, /\/diaria-5-publicacao social 260820\b/);
    assert.doesNotMatch(summary, /\{edicao\}/);
    // o §5c-3e inteiro: prep + create_post da Buffer + append
    assert.match(summary, /§5c-3e/);
    assert.match(summary, /create_post/);
    assert.match(summary, /append-tiktok-published\.ts/);
    // a frase antiga, que levava a rodar só o prep e perder o post
    assert.doesNotMatch(summary, /rodar o prep-tiktok-posts\.ts da edição agora/);
    assert.match(summary, /só o prep-tiktok-posts\.ts não agenda nada/);
  });

  it("antes do horário de reexecução: sem achado (ainda não dava para rodar o prep)", () => {
    const farDue = "2026-08-23T10:00:00-03:00"; // reexecução em 21/08 22:00, depois de NOW
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d3", status: "skipped", scheduled_at: null, reason: deferred(farDue) }],
      NOW,
    );
    assert.deepEqual(report.findings, []);
  });

  it("skipped com outro motivo segue sem achado", () => {
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d1", status: "skipped", scheduled_at: null, reason: "sem imagens do carrossel" }],
      NOW,
    );
    assert.deepEqual(report.findings, []);
  });

  it("deferred_lead com dueAt ilegível acusa (não há como provar que segue no prazo)", () => {
    const report = analyzePrevSocial(
      [{ platform: "tiktok", destaque: "d2", status: "skipped", scheduled_at: null, reason: "deferred_lead: formato antigo" }],
      NOW,
    );
    assert.equal(report.findings[0]?.reason, "deferred-never-rerun");
  });

  it("parseDeferredLeadRunAfter lê o 'rode de novo depois de' e cai para dueAt - 36 h", () => {
    assert.equal(parseDeferredLeadRunAfter(deferred("2027-01-15T21:00:00-03:00")), "2027-01-14T12:00:00.000Z");
    assert.equal(parseDeferredLeadRunAfter("deferred_lead: dueAt 2027-01-15T21:00:00-03:00 sem o trecho"), "2027-01-14T12:00:00.000Z");
    assert.equal(parseDeferredLeadRunAfter("deferred_lead: formato antigo"), null);
    assert.equal(parseDeferredLeadRunAfter("outro: rode de novo depois de 2027-01-14T12:00:00.000Z"), null);
  });

  it("parseDeferredLeadDueAt extrai o ISO e rejeita o que não casa", () => {
    assert.equal(parseDeferredLeadDueAt(deferred("2027-01-15T21:00:00-03:00")), "2027-01-15T21:00:00-03:00");
    assert.equal(parseDeferredLeadDueAt("deferred_lead: dueAt lixo a mais"), null);
    assert.equal(parseDeferredLeadDueAt("outro: dueAt 2027-01-15T21:00:00-03:00"), null);
    assert.equal(parseDeferredLeadDueAt(null), null);
  });
});
