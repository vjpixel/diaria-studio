/**
 * test/youtube-thumb-ab-test-13192.test.ts (#13192) — teste A/B da capa do
 * horizontal no lançamento: plano das variantes, registro da releitura em 14
 * dias, resultado e a lista `due`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  THUMB_AB_TEST_DIR,
  THUMB_AB_TEST_FILE,
  THUMB_MAX_BYTES,
  applyThumbAbResult,
  brtDateOf,
  buildThumbAbIssueComment,
  buildThumbAbTestRecord,
  isThumbAbReadDue,
  parseThumbAbTestRecord,
  planThumbAbTest,
  readAfterDate,
} from "../scripts/lib/diaria/youtube-thumb-ab-test.ts";
import { main } from "../scripts/youtube-thumb-ab-test.ts";

const VID = "xW7F_84f4Pc";
const NOW = new Date("2026-12-02T09:30:00Z"); // 06:30 BRT

test("plano com as 3 variantes: pronto, na ordem atual → Van Gogh → Van Gogh + logo", () => {
  const p = planThumbAbTest([
    { key: "van-gogh-logo", bytes: 300_000 },
    { key: "atual", bytes: 200_000 },
    { key: "van-gogh", bytes: 250_000 },
  ]);
  assert.equal(p.ready, true);
  assert.deepEqual(p.variants, ["atual", "van-gogh", "van-gogh-logo"]);
  assert.deepEqual(p.files, [`${THUMB_AB_TEST_DIR}/capa-atual.jpg`, `${THUMB_AB_TEST_DIR}/capa-van-gogh.jpg`, `${THUMB_AB_TEST_DIR}/capa-van-gogh-logo.jpg`]);
});

test("sem logo do protagonista o teste sai com 2 capas (nota, não problema)", () => {
  const p = planThumbAbTest([
    { key: "atual", bytes: 200_000 },
    { key: "van-gogh", bytes: 250_000 },
    { key: "van-gogh-logo", bytes: null },
  ]);
  assert.equal(p.ready, true);
  assert.deepEqual(p.variants, ["atual", "van-gogh"]);
  assert.equal(p.problems.length, 0);
  assert.match(p.notes[0], /2 capas/);
});

test("falta a Van Gogh ou arquivo acima de 2 MB: não pronto", () => {
  assert.equal(planThumbAbTest([{ key: "atual", bytes: 1 }]).ready, false);
  const grande = planThumbAbTest([
    { key: "atual", bytes: 200_000 },
    { key: "van-gogh", bytes: THUMB_MAX_BYTES + 1 },
  ]);
  assert.equal(grande.ready, false);
  assert.match(grande.problems.join("\n"), /limite/);
});

test("releitura 14 dias depois, em data BRT", () => {
  assert.equal(readAfterDate(NOW), "2026-12-16");
  // 01:00 UTC ainda é o dia anterior em Brasília
  assert.equal(brtDateOf(new Date("2026-12-02T01:00:00Z")), "2026-12-01");
  assert.equal(readAfterDate(new Date("2026-12-02T01:00:00Z")), "2026-12-15");
});

test("registro ativo exige a capa atual e 2+ capas; pendente exige motivo", () => {
  assert.throws(() => buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["van-gogh", "van-gogh-logo"], now: NOW }), /atual/);
  assert.throws(() => buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual"], now: NOW }), /2 ou 3/);
  assert.throws(() => buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "pending", variants: ["atual", "van-gogh"], now: NOW }), /--reason/);
  assert.throws(() => buildThumbAbTestRecord({ edition: "261202", videoId: "curto", status: "active", variants: ["atual", "van-gogh"], now: NOW }), /inválido/);

  const r = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh", "van-gogh-logo"], now: NOW });
  assert.equal(r.started_at, NOW.toISOString());
  assert.equal(r.read_after, "2026-12-16");
  assert.equal(r.studio_url, `https://studio.youtube.com/video/${VID}/edit`);

  const p = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "pending", variants: ["atual", "van-gogh"], reason: "vídeo agendado, sem Testar e comparar", now: NOW });
  assert.equal(p.read_after, null);
  assert.equal(p.started_at, null);
});

test("releitura vencida só para teste ativo cuja data chegou", () => {
  const r = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh"], now: NOW });
  assert.equal(isThumbAbReadDue(r, new Date("2026-12-16T02:00:00Z")), false); // ainda 15/12 em BRT
  assert.equal(isThumbAbReadDue(r, new Date("2026-12-16T03:00:00Z")), true);
  const lido = applyThumbAbResult(r, "none", "Não há impressões suficientes", new Date("2026-12-16T12:00:00Z"));
  assert.equal(lido.status, "read");
  assert.equal(isThumbAbReadDue(lido, new Date("2026-12-20T12:00:00Z")), false);
});

test("resultado: vencedora tem de estar no teste, detalhe obrigatório, só sobre teste ativo", () => {
  const r = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh"], now: NOW });
  assert.throws(() => applyThumbAbResult(r, "van-gogh-logo", "x", NOW), /não está no teste/);
  assert.throws(() => applyThumbAbResult(r, "van-gogh", "  ", NOW), /--detail/);
  const lido = applyThumbAbResult(r, "van-gogh", "Van Gogh 61%, atual 39%", NOW);
  assert.throws(() => applyThumbAbResult(lido, "atual", "x", NOW), /só um teste ativo/);
});

test("comentário da #13192 traz vídeo, capas e a data da releitura", () => {
  const r = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh", "van-gogh-logo"], now: NOW });
  const c = buildThumbAbIssueComment(r);
  assert.match(c, new RegExp(VID));
  assert.match(c, /Releitura a partir de 2026-12-16/);
  assert.match(c, /Abrir relatório do teste/);
  assert.match(c, /data\/editions\/2612\/261202\/capa-teste-13192\//);
});

test("parse recusa schema e status desconhecidos", () => {
  assert.throws(() => parseThumbAbTestRecord({ schema: "x" }), /schema/);
  const r = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh"], now: NOW });
  assert.throws(() => parseThumbAbTestRecord({ ...r, status: "talvez" }), /status/);
  assert.deepEqual(parseThumbAbTestRecord(JSON.parse(JSON.stringify(r))), r);
});

function tmpEdition(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "thumb-ab-13192-"));
  const dir = join(root, "2612", "261202");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  return { root, dir };
}

function cap() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { log: (l: string) => out.push(l), err: (l: string) => err.push(l), now: () => NOW } };
}

test("CLI: plan --copy-atual, record active com o id do registro, due e result", async () => {
  const { root, dir } = tmpEdition();
  try {
    writeFileSync(join(dir, "04-youtube-thumb.jpg"), Buffer.alloc(1000, 1));
    mkdirSync(join(dir, THUMB_AB_TEST_DIR), { recursive: true });
    writeFileSync(join(dir, THUMB_AB_TEST_DIR, "capa-van-gogh.jpg"), Buffer.alloc(1000, 2));
    writeFileSync(join(dir, "_internal", "05-youtube-published.json"), JSON.stringify({ videoId: VID }));

    let c = cap();
    assert.equal(await main(["plan", "261202", "--edition-dir", dir], c.deps), 1, "sem a atual não está pronto");
    c = cap();
    assert.equal(await main(["plan", "261202", "--copy-atual", "--edition-dir", dir], c.deps), 0);
    assert.ok(existsSync(join(dir, THUMB_AB_TEST_DIR, "capa-atual.jpg")));
    assert.deepEqual(JSON.parse(c.out.join("\n")).variants, ["atual", "van-gogh"]);

    c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--video-id", "OUTRO_ID_99", "--edition-dir", dir], c.deps), 1, "id divergente do registro");
    c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--edition-dir", dir], c.deps), 0);
    const out = JSON.parse(c.out.join("\n"));
    assert.equal(out.record.video_id, VID);
    assert.equal(out.record.read_after, "2026-12-16");
    assert.match(out.issue_comment, /Releitura/);
    assert.ok(existsSync(join(dir, THUMB_AB_TEST_FILE)));

    // due: nada vencido em 02/12; vencido em 16/12
    c = cap();
    assert.equal(await main(["due", "--editions-root", root], c.deps), 0);
    assert.equal(JSON.parse(c.out.join("\n")).due.length, 0);
    c = cap();
    c.deps.now = () => new Date("2026-12-16T12:00:00Z");
    assert.equal(await main(["due", "--editions-root", root], c.deps), 0);
    assert.equal(JSON.parse(c.out.join("\n")).due[0].video_id, VID);

    c = cap();
    assert.equal(await main(["result", "261202", "--winner", "van-gogh", "--detail", "Van Gogh 58%", "--edition-dir", dir], c.deps), 0);
    const saved = JSON.parse(readFileSync(join(dir, THUMB_AB_TEST_FILE), "utf8"));
    assert.equal(saved.status, "read");
    assert.equal(saved.result.winner, "van-gogh");

    c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--edition-dir", dir], c.deps), 1, "não sobrescreve teste lido");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI: record pending sem motivo falha; com motivo grava sem releitura", async () => {
  const { root, dir } = tmpEdition();
  try {
    let c = cap();
    assert.equal(await main(["record", "261202", "--status", "pending", "--video-id", VID, "--variants", "atual,van-gogh", "--edition-dir", dir], c.deps), 1);
    c = cap();
    assert.equal(await main(["record", "261202", "--status", "pending", "--video-id", VID, "--variants", "atual,van-gogh", "--reason", "agendado: o Studio não ofereceu o teste", "--edition-dir", dir], c.deps), 0);
    const rec = JSON.parse(readFileSync(join(dir, THUMB_AB_TEST_FILE), "utf8"));
    assert.equal(rec.status, "pending");
    assert.equal(rec.read_after, null);
    c = cap();
    assert.equal(await main(["due", "--editions-root", root], c.deps), 0);
    assert.equal(JSON.parse(c.out.join("\n")).pending.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
