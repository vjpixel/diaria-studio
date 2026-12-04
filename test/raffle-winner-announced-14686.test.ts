/**
 * #14686 (item 1): aviso para anunciar o ganhador do sorteio ao vivo do erro
 * intencional na edição seguinte. Regressão do incidente 261203: sorteio em
 * 2/12 às 19h, edição 261203 chegou ao gate 6 sem o anúncio do resultado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessRaffleWinnerAnnouncement,
  cycleBeforeRaffle,
  hasWinnerAnnouncement,
} from "../scripts/lib/raffle-winner-announcement.ts";
import { checkRaffleWinnerAnnounced, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";

const RAFFLE = { sorteio_do_mes: { mes: "2026-12", dia: 2 } };

// Linhas reais de data/editions/2612/261202 e 261203 (02-reviewed.md).
const FOOTER = [
  "**🎁 SORTEIO**",
  "",
  "**Responda indicando qual é o erro, ou se não há nenhum, e receba um número para concorrer a uma caneca da diar.ia.br, a ser sorteada mês que vem.** Sua resposta deve chegar até mim antes do envio da edição seguinte.",
  "",
  "Apoie a curadoria contribuindo a partir de R$5/mês em [apoia.se/diaria](https://apoia.se/diaria) para ganhar recompensas como **Retrospectiva do Mês**, **sorteios** e **acesso antecipado a novos projetos**.",
].join("\n");
const INVITE =
  "**🎉 Sorteio\n\nO sorteio entre quem achou o erro intencional será ao vivo no dia 2 de dezembro, das 19h às 19h30, no [Google Meet](https://meet.google.com/gea-tnqk-jwh). Será uma caneca entre quem encontrou o erro intencional. Apareça para ver quem vai ganhar caneca e bater um papo sobre IA.**";
const ANNOUNCEMENT =
  "**🎉 Sorteio\n\nNa live de ontem sorteamos a caneca da diar.ia.br entre quem achou o erro intencional de novembro. O número sorteado foi o 10, e quem ganhou foi o Cezar. Parabéns!**";

describe("assessRaffleWinnerAnnouncement (#14686)", () => {
  it("261203 é a 1ª edição depois do sorteio de 2/12 → announce, ciclo 2611", () => {
    const v = assessRaffleWinnerAnnouncement({
      edition: "261203",
      raffle: RAFFLE,
      publishedAt: ["2026-12-01T09:00:00Z", "2026-12-02T09:00:00Z"],
    });
    assert.deepEqual(v, { kind: "announce", raffleDate: "2026-12-02", editionDate: "2026-12-03", cycle: "2611" });
  });

  it("edição do próprio dia do sorteio (convite, sai de manhã) não é aplicável", () => {
    assert.equal(assessRaffleWinnerAnnouncement({ edition: "261202", raffle: RAFFLE, publishedAt: [] }).kind, "not-applicable");
  });

  it("depois de um fim de semana sem edição, a 1ª edição seguinte ainda avisa", () => {
    const v = assessRaffleWinnerAnnouncement({
      edition: "261207",
      raffle: { sorteio_do_mes: { mes: "2026-12", dia: 4 } },
      publishedAt: ["2026-12-04T09:00:00Z"],
    });
    assert.equal(v.kind, "announce");
  });

  it("edição publicada entre o sorteio e esta → não é a 1ª, não avisa", () => {
    const v = assessRaffleWinnerAnnouncement({
      edition: "261204",
      raffle: RAFFLE,
      publishedAt: ["2026-12-02T09:00:00Z", "2026-12-03T09:00:00Z"],
    });
    assert.equal(v.kind, "not-applicable");
  });

  it("teto de dias protege contra past-editions ausente", () => {
    assert.equal(assessRaffleWinnerAnnouncement({ edition: "261220", raffle: RAFFLE, publishedAt: [] }).kind, "not-applicable");
  });

  it("config ausente ou inválida → não aplicável", () => {
    assert.equal(assessRaffleWinnerAnnouncement({ edition: "261203", raffle: null, publishedAt: [] }).kind, "not-applicable");
    assert.equal(
      assessRaffleWinnerAnnouncement({ edition: "261203", raffle: { sorteio_do_mes: { mes: "2026-12", dia: "2" } }, publishedAt: [] }).kind,
      "not-applicable",
    );
  });

  it("sorteio em janeiro sorteia o ciclo de dezembro do ano anterior", () => {
    assert.equal(cycleBeforeRaffle("2027-01-05"), "2612");
  });
});

describe("hasWinnerAnnouncement (#14686)", () => {
  it("reconhece o callout real da 261203", () => {
    assert.equal(hasWinnerAnnouncement(`${ANNOUNCEMENT}\n\n${FOOTER}`), true);
  });

  it("rodapé fixo, box de apoio e convite não contam como anúncio", () => {
    assert.equal(hasWinnerAnnouncement(FOOTER), false);
    assert.equal(hasWinnerAnnouncement(`${INVITE}\n\n${FOOTER}`), false);
  });
});

function fixture(opts: { edition: string; reviewed: string; raffle?: unknown; published?: string[] }): { root: string; editionDir: string } {
  const root = mkdtempSync(join(tmpdir(), "raffle-winner-14686-"));
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ raffle: opts.raffle ?? RAFFLE }));
  writeFileSync(
    join(root, "data", "past-editions-raw.json"),
    JSON.stringify((opts.published ?? []).map((published_at) => ({ published_at }))),
  );
  const editionDir = join(root, "data", "editions", opts.edition.slice(0, 4), opts.edition);
  mkdirSync(editionDir, { recursive: true });
  writeFileSync(join(editionDir, "02-reviewed.md"), opts.reviewed);
  return { root, editionDir };
}

describe("checkRaffleWinnerAnnounced (#14686)", () => {
  it("regressão 261203: edição sem anúncio gera warning com o comando de lookup do ciclo 2611", () => {
    const { root, editionDir } = fixture({
      edition: "261203",
      reviewed: FOOTER,
      published: ["2026-12-01T09:00:00Z", "2026-12-02T09:00:00Z"],
    });
    const v = checkRaffleWinnerAnnounced(editionDir, root);
    assert.equal(v.length, 1);
    assert.equal(v[0]!.rule, "raffle-winner-announced");
    assert.equal(v[0]!.severity, "warning");
    assert.match(v[0]!.message, /raffle-numbers\.ts --cycle 2611 --number N/);
    assert.match(v[0]!.message, /02\/12/);
  });

  it("com o callout do resultado, passa", () => {
    const { root, editionDir } = fixture({ edition: "261203", reviewed: `${ANNOUNCEMENT}\n\n${FOOTER}` });
    assert.deepEqual(checkRaffleWinnerAnnounced(editionDir, root), []);
  });

  it("edição que não é a seguinte ao sorteio, passa", () => {
    const { root, editionDir } = fixture({ edition: "261202", reviewed: `${INVITE}\n\n${FOOTER}` });
    assert.deepEqual(checkRaffleWinnerAnnounced(editionDir, root), []);
  });

  it("platform.config.json ilegível → sem aviso (fail-soft)", () => {
    const { root, editionDir } = fixture({ edition: "261203", reviewed: FOOTER });
    writeFileSync(join(root, "platform.config.json"), "{ não é json");
    assert.deepEqual(checkRaffleWinnerAnnounced(editionDir, root), []);
  });

  it("está registrado no Stage 4 como warning", () => {
    const rule = STAGE_4_RULES.find((r) => r.id === "raffle-winner-announced");
    assert.ok(rule);
    assert.equal(rule.stage, 4);
    assert.equal(rule.source_issue, "#14686");
  });
});
