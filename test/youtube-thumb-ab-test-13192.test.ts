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
  canTransition,
  expireStalePending,
  THUMB_AB_PENDING_MAX_DAYS,
} from "../scripts/lib/diaria/youtube-thumb-ab-test.ts";
import { main, type ThumbAbCliDeps } from "../scripts/youtube-thumb-ab-test.ts";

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

test("logo acima de 2 MB ou vazio sai do teste, que segue com 2 capas", () => {
  for (const bytes of [THUMB_MAX_BYTES + 1, 0]) {
    const p = planThumbAbTest([
      { key: "atual", bytes: 200_000 },
      { key: "van-gogh", bytes: 250_000 },
      { key: "van-gogh-logo", bytes },
    ]);
    assert.equal(p.ready, true);
    assert.deepEqual(p.variants, ["atual", "van-gogh"]);
    assert.equal(p.problems.length, 0);
    assert.match(p.notes[0], /2 capas/);
  }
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
  assert.match(c, /capa-teste-13192\/` na pasta da edição/);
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
  const deps: ThumbAbCliDeps = { log: (l: string) => out.push(l), err: (l: string) => err.push(l), now: () => NOW };
  return { out, err, deps };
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

test("transições: active só vai para read (ou active com --force); read é final", () => {
  assert.equal(canTransition(null, "active").ok, true);
  assert.equal(canTransition("pending", "active").ok, true);
  assert.equal(canTransition("failed", "pending").ok, true);
  assert.equal(canTransition("active", "read").ok, true);
  assert.equal(canTransition("active", "failed").ok, false);
  assert.equal(canTransition("active", "pending").ok, false);
  assert.equal(canTransition("active", "active").ok, false);
  assert.equal(canTransition("active", "active", { force: true }).ok, true);
  for (const to of ["active", "pending", "failed", "read"] as const) assert.equal(canTransition("read", to).ok, false);
  assert.equal(canTransition("pending", "read").ok, false);
});

test("virada de mês e de ano em BRT", () => {
  assert.equal(readAfterDate(new Date("2026-12-20T12:00:00Z")), "2027-01-03");
  assert.equal(brtDateOf(new Date("2027-01-01T02:00:00Z")), "2026-12-31");
});

test("comentário da issue: ramos read, pending e failed", () => {
  const a = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh"], now: NOW });
  assert.match(buildThumbAbIssueComment(applyThumbAbResult(a, "none", "Não há impressões suficientes", NOW)), /vencedora \*\*nenhuma\*\*.*impressões/);
  assert.match(buildThumbAbIssueComment(applyThumbAbResult(a, "van-gogh", "58%", NOW)), /fórmula Van Gogh/);
  const p = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "pending", variants: ["atual", "van-gogh"], reason: "agendado", now: NOW });
  assert.match(buildThumbAbIssueComment(p), /Teste pendente: agendado/);
  const f = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "failed", variants: ["atual", "van-gogh"], reason: "sem Chrome", now: NOW });
  assert.match(buildThumbAbIssueComment(f), /não aplicado: sem Chrome/);
});

test("pendente com mais de 7 dias expira como failed; pending_since sobrevive a pendentes seguidos", () => {
  const p1 = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "pending", variants: ["atual", "van-gogh"], reason: "agendado", now: NOW });
  const later = new Date(NOW.getTime() + 3 * 86_400_000);
  const p2 = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "pending", variants: ["atual", "van-gogh"], reason: "ainda agendado", now: later, previous: p1 });
  assert.equal(p2.pending_since, NOW.toISOString());
  assert.equal(expireStalePending(p2, new Date(NOW.getTime() + THUMB_AB_PENDING_MAX_DAYS * 86_400_000)), null);
  const exp = expireStalePending(p2, new Date(NOW.getTime() + (THUMB_AB_PENDING_MAX_DAYS + 1) * 86_400_000));
  assert.equal(exp?.status, "failed");
  assert.match(exp!.reason, /expirou sem aplicar/);
});

test("parse valida as invariantes por status", () => {
  const a = buildThumbAbTestRecord({ edition: "261202", videoId: VID, status: "active", variants: ["atual", "van-gogh"], now: NOW });
  const j = JSON.parse(JSON.stringify(a));
  assert.throws(() => parseThumbAbTestRecord({ ...j, read_after: null }), /read_after/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, read_after: "16/12/2026" }), /read_after/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, started_at: null }), /started_at/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, status: "read" }), /result/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, edition: "2612" }), /edition/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, video_id: "x" }), /video_id/);
  assert.throws(() => parseThumbAbTestRecord({ ...j, status: "pending", reason: null }), /reason/);
});

test("CLI: transições recusadas sobre active, --force preserva as datas, status", async () => {
  const { root, dir } = tmpEdition();
  try {
    let c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--video-id", VID, "--variants", "atual,van-gogh", "--edition-dir", dir], c.deps), 0);
    const first = JSON.parse(readFileSync(join(dir, THUMB_AB_TEST_FILE), "utf8"));
    for (const st of ["failed", "pending"]) {
      c = cap();
      assert.equal(await main(["record", "261202", "--status", st, "--video-id", VID, "--reason", "Chrome caiu", "--edition-dir", dir], c.deps), 1, `active → ${st} recusado`);
      assert.match(c.err.join("\n"), /teste ativo/);
    }
    c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--video-id", VID, "--variants", "atual,van-gogh", "--edition-dir", dir], c.deps), 1, "active repetido sem --force");
    c = cap();
    c.deps.now = () => new Date("2026-12-05T12:00:00Z");
    assert.equal(await main(["record", "261202", "--status", "active", "--video-id", VID, "--variants", "atual,van-gogh,van-gogh-logo", "--force", "--edition-dir", dir], c.deps), 0);
    const forced = JSON.parse(readFileSync(join(dir, THUMB_AB_TEST_FILE), "utf8"));
    assert.equal(forced.started_at, first.started_at);
    assert.equal(forced.read_after, first.read_after);
    assert.equal(forced.variants.length, 3);
    c = cap();
    assert.equal(await main(["status", "261202", "--edition-dir", dir], c.deps), 0);
    assert.equal(JSON.parse(c.out.join("\n")).record.status, "active");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI: códigos de saída de uso (2), recusa (1) e registro ilegível (3, com o caminho)", async () => {
  const { root, dir } = tmpEdition();
  try {
    let c = cap();
    assert.equal(await main(["plan"], c.deps), 2);
    c = cap();
    assert.equal(await main(["record", "261202", "--edition-dir", dir], c.deps), 2, "sem --status");
    c = cap();
    assert.equal(await main(["result", "261202", "--winner", "talvez", "--edition-dir", dir], c.deps), 2);
    c = cap();
    assert.equal(await main(["record", "261202", "--status", "active", "--edition-dir", dir], c.deps), 1, "sem video id");
    c = cap();
    assert.equal(await main(["result", "261202", "--winner", "none", "--detail", "x", "--edition-dir", dir], c.deps), 1, "sem registro");
    writeFileSync(join(dir, THUMB_AB_TEST_FILE), "{ quebrado");
    c = cap();
    assert.equal(await main(["status", "261202", "--edition-dir", dir], c.deps), 3);
    assert.match(c.err.join("\n"), /youtube-thumb-ab-test\.json/);
    c = cap();
    assert.equal(await main(["due", "--editions-root", root], c.deps), 1, "unreadable no due sai 1");
    assert.equal(JSON.parse(c.out.join("\n")).unreadable.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI: due grava como failed o pendente expirado", async () => {
  const { root, dir } = tmpEdition();
  try {
    let c = cap();
    assert.equal(await main(["record", "261202", "--status", "pending", "--video-id", VID, "--variants", "atual,van-gogh", "--reason", "agendado", "--edition-dir", dir], c.deps), 0);
    c = cap();
    c.deps.now = () => new Date(NOW.getTime() + 10 * 86_400_000);
    assert.equal(await main(["due", "--editions-root", root], c.deps), 0);
    const out = JSON.parse(c.out.join("\n"));
    assert.equal(out.expired.length, 1);
    assert.equal(out.pending.length, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, THUMB_AB_TEST_FILE), "utf8")).status, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI: due com falha de escrita no expirado segue o laço e sai 1 (write_failed)", async () => {
  const root = mkdtempSync(join(tmpdir(), "thumb-ab-13192-"));
  try {
    const dirs = ["261202", "261203"].map((ed) => {
      const d = join(root, "2612", ed);
      mkdirSync(join(d, "_internal"), { recursive: true });
      return d;
    });
    let c = cap();
    for (const [i, d] of dirs.entries()) {
      assert.equal(await main(["record", i === 0 ? "261202" : "261203", "--status", "pending", "--video-id", VID, "--variants", "atual,van-gogh", "--reason", "agendado", "--edition-dir", d], c.deps), 0);
    }
    c = cap();
    c.deps.now = () => new Date(NOW.getTime() + 10 * 86_400_000);
    c.deps.writeExpired = (p) => {
      if (p.includes("261202")) throw new Error("EPERM: operação não permitida");
      writeFileSync(p, "{}");
    };
    assert.equal(await main(["due", "--editions-root", root], c.deps), 1);
    const out = JSON.parse(c.out.join("\n"));
    assert.equal(out.write_failed.length, 1);
    assert.match(out.write_failed[0], /EPERM/);
    assert.equal(out.expired.length, 1, "a outra edição seguiu no laço");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A3b exige aprovação do editor para variante gerada depois do upload", () => {
  const skill = readFileSync(".claude/skills/diaria-publica/SKILL.md", "utf8");
  const ref = readFileSync(".claude/skills/diaria-publica/reference/capa-teste-van-gogh.md", "utf8");
  assert.match(ref, /\*\*Aprovação, em um de dois momentos:\*\*/);
  assert.match(ref, /Nenhuma variante sobe sem aprovação/);
  assert.match(ref, /\*\*1b\. Aprovação das variantes geradas tarde\.\*\*/);
  assert.match(ref, /Nunca subir variante não aprovada/);
  assert.match(ref, /esperar ela terminar antes do `plan`/);
  assert.match(skill, /Variante gerada depois do upload não passou pelo item 7/);
  assert.match(skill, /só sobem as aprovadas/);
});

test("SKILL.md e reference travam o Passo A3b e as variantes", () => {
  const skill = readFileSync(".claude/skills/diaria-publica/SKILL.md", "utf8");
  const ref = readFileSync(".claude/skills/diaria-publica/reference/capa-teste-van-gogh.md", "utf8");
  const a3b = skill.indexOf("### Passo A3b");
  const a4 = skill.indexOf("### Passo A4");
  const a5 = skill.indexOf("### Passo A5");
  assert.ok(a4 > 0 && a3b > a4 && a5 > a3b, "A3b fica entre o A4 e o A5");
  const sec = skill.slice(a3b, a5);
  assert.match(sec, /depois do Stage 6/);
  assert.match(sec, /antes do 1º `start --phase vertical-guiado`/);
  assert.match(sec, /Falha do Chrome não bloqueia a publicação/);
  assert.match(sec, /npx tsx scripts\/youtube-thumb-ab-test\.ts due/);
  assert.match(skill, /não espera as variantes/);
  for (const out of ["--out {edição}/capa-teste-13192/capa-van-gogh.jpg", "--out {edição}/capa-teste-13192/capa-van-gogh-logo.jpg"]) assert.ok(ref.includes(out), out);
  assert.match(ref, /O `--out` é obrigatório nas duas variantes/);
  assert.match(ref, /`\{AAMMDD\}` = a `edition` do item/);
});
