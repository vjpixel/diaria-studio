/**
 * test/worker-dlq-alarm-14862.test.ts
 *
 * #14862: o carrossel do Use Melhor da 261203 caiu na DLQ do Worker
 * (`threads_publish HTTP 400 ... code=24`) e ninguém foi avisado. O alarme
 * interno do Worker só avisa por `ALERT_WEBHOOK_URL`, que nunca foi criado,
 * e o check 0l do Stage 0 só vê a edição anterior, como nota. Agora
 * `worker-dlq-alarm.ts` lê `GET /dlq` e abre uma issue por entry nova.
 *
 * Os dados são os reais da issue (key, `last_error`) e do
 * `06-social-published.json` da 261203.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DLQ_ALARM_CHECK,
  DLQ_ALARM_LOOKBACK_DAYS,
  DLQ_ALARM_REASON_MAX,
  buildDlqAlarmFindings,
  buildVideoFallbackFindings,
  dlqItemChannel,
  formatBrt,
  redactDlqReason,
  type DlqAlarmItem,
} from "../scripts/lib/worker-dlq-alarm.ts";
import { alarmIssueStateKey, planAlarmReconciliation, type AlarmIssuesState } from "../scripts/lib/alarm-issues.ts";
import { analyzePrevSocial } from "../scripts/lib/prev-social-status.ts";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";

const REAL_ERROR =
  "Threads carrossel: threads_publish HTTP 400: The requested resource does not exist (type=OAuthException, code=24, subcode=4279009) — Media not found: The media with ID 18153260182661985 cannot be found. [fbtrace_id=A5yqH1UdMGLXcfkTHMUZ9K7] (parent_id=18153260182661985)";

/** Entry real da DLQ lida em 05/12/2026 (Threads, Use Melhor da 261203). */
const THREADS_UM: DlqAlarmItem = {
  key: "dlq:2026-12-03T09:00:00-03:00:ec9daa67-1a7e-ba25-9c8c-f46c508bf836",
  scheduled_at: "2026-12-03T09:00:00-03:00",
  destaque: "um",
  channel: "threads",
  last_error: REAL_ERROR,
};

const NOW = new Date("2026-12-05T23:00:00Z");

describe("#16273 — carrossel com vídeo que saiu parado", () => {
  it("vira achado que manda não republicar; fora da janela não", () => {
    const item = { key: "video-fallback:queue:x", destaque: "d1", scheduled_at: "2026-12-05T09:00:00-03:00", reason: "ERROR access_token=abc" };
    const [f, ...rest] = buildVideoFallbackFindings([item, { ...item, key: "velho", scheduled_at: "2026-11-01T09:00:00-03:00" }], { now: NOW });
    assert.equal(rest.length, 0);
    assert.equal(f.fingerprint, item.key);
    assert.match(f.body, /não republicar/);
    assert.ok(!f.body.includes("abc"));
  });
});

describe("#14862 — buildDlqAlarmFindings com a entry real da 261203", () => {
  it("vira um achado evento P2 com canal, peça, horário BRT e o motivo do Worker", () => {
    const [f, ...rest] = buildDlqAlarmFindings([THREADS_UM], { now: NOW });
    assert.equal(rest.length, 0);
    assert.equal(f.check, DLQ_ALARM_CHECK);
    assert.equal(f.fingerprint, THREADS_UM.key);
    assert.equal(f.family, "evento");
    assert.equal(f.priority, "P2");
    assert.match(f.title, /threads\/um/);
    assert.match(f.title, /2026-12-03 09:00 BRT/);
    assert.match(f.title, /caiu na DLQ/);
    assert.ok(f.body.includes("code=24"), "o motivo do Worker vai no corpo");
    assert.ok(f.body.includes(THREADS_UM.key));
  });

  it("cobre qualquer destaque, não só a edição diária (weekly, especial, linkedin sem channel)", () => {
    const items: DlqAlarmItem[] = [
      { key: "dlq:2026-12-05T12:00:00.000Z:aaaa", destaque: "weekly-carousel", channel: "instagram", last_error: "x" },
      { key: "dlq:2026-12-05T13:00:00.000Z:bbbb", destaque: "especial-d1", last_error: "y" },
    ];
    const fs = buildDlqAlarmFindings(items, { now: NOW });
    assert.deepEqual(fs.map((f) => f.fingerprint), items.map((i) => i.key));
    assert.match(fs[1].title, /linkedin\/especial-d1/);
  });

  it("ignora entry mais antiga que a janela e inclui a de horário ilegível", () => {
    const old: DlqAlarmItem = { key: "dlq:2026-11-20T12:00:00.000Z:old", destaque: "d1", channel: "instagram" };
    const legacy: DlqAlarmItem = { key: "dlq:legacy", destaque: "d2" };
    const fs = buildDlqAlarmFindings([old, THREADS_UM, legacy], { now: NOW });
    assert.deepEqual(fs.map((f) => f.fingerprint), [THREADS_UM.key, "dlq:legacy"]);
    assert.equal(DLQ_ALARM_LOOKBACK_DAYS, 7);
    const wide = buildDlqAlarmFindings([old], { now: NOW, lookbackDays: 30 });
    assert.equal(wide.length, 1);
  });

  it("key repetida ou fora do prefixo dlq: não vira achado", () => {
    const fs = buildDlqAlarmFindings([THREADS_UM, { ...THREADS_UM }, { key: "queue:2026-12-05T12:00:00.000Z:x" }], { now: NOW });
    assert.equal(fs.length, 1);
  });

  it("send_unknown vira 'envio ambíguo' e manda conferir o perfil antes de refazer", () => {
    const [f] = buildDlqAlarmFindings(
      [{ ...THREADS_UM, last_error: "send_unknown: threads_publish timeout" }],
      { now: NOW },
    );
    assert.match(f.title, /envio ambíguo/);
    assert.match(f.body, /pode ter saído/);
  });

  it("LinkedIn com webhook_target pixel é o perfil pessoal", () => {
    assert.equal(dlqItemChannel({ key: "dlq:x:y", webhook_target: "pixel" }), "linkedin (perfil pessoal)");
    assert.equal(dlqItemChannel({ key: "dlq:x:y", channel: "threads" }), "threads");
  });
});

describe("#14862 — o motivo vai para issue pública sem credencial", () => {
  it("tira access_token, Bearer e string longa de aparência de token, e corta no teto", () => {
    const tok = "EAAG" + "x".repeat(60);
    const out = redactDlqReason(`GET https://graph.threads.net/v1.0/me?access_token=${tok}&fields=id Bearer abc.def ${tok}`);
    assert.ok(!out.includes(tok));
    assert.ok(!out.includes("abc.def"));
    assert.match(out, /access_token=<redacted>/);
    assert.ok(redactDlqReason("y ".repeat(500)).length <= DLQ_ALARM_REASON_MAX + 1);
  });

  it("preserva o que serve de diagnóstico (code, fbtrace_id, id de mídia)", () => {
    assert.equal(redactDlqReason(REAL_ERROR), REAL_ERROR);
  });

  it("formatBrt é UTC−3", () => {
    assert.equal(formatBrt(Date.parse("2026-12-03T12:00:00Z")), "2026-12-03 09:00 BRT");
  });
});

describe("#14862 — reconciliação via alarm-issues", () => {
  it("estreia: ensure; entry que sai da janela não comenta nem fecha a issue (evento)", () => {
    const findings = buildDlqAlarmFindings([THREADS_UM], { now: NOW });
    const first = planAlarmReconciliation(findings, {}, 1);
    assert.deepEqual(first.map((a) => a.kind), ["ensure"]);

    const key = alarmIssueStateKey(DLQ_ALARM_CHECK, THREADS_UM.key);
    const state: AlarmIssuesState = {
      [key]: { issueNumber: 9999, url: "https://github.com/x/y/issues/9999", missingStreak: 0, closedAt: null, family: "evento" },
    };
    const later = buildDlqAlarmFindings([THREADS_UM], { now: new Date("2026-12-20T00:00:00Z") });
    assert.equal(later.length, 0);
    assert.deepEqual(planAlarmReconciliation(later, state, 1), []);
  });
});

describe("#14862 — o alarme está armado", () => {
  it("é passo da task Diaria-Worker-Drift-Check (já armada no 300)", () => {
    const task = getScheduledTaskByName("Diaria-Worker-Drift-Check");
    assert.ok(task);
    assert.ok(task!.steps.some((s) => s.script === "scripts/worker-dlq-alarm.ts"));
  });
});

describe("#14862 — o check 0l acusa a entry reconciliada da 261203", () => {
  it("threads/um `failed` com worker_dlq vira achado 'failed' da edição anterior", () => {
    const report = analyzePrevSocial(
      [
        {
          platform: "threads",
          destaque: "um",
          status: "failed",
          scheduled_at: "2026-12-03T09:00:00-03:00",
          failure_reason: `worker_dlq: ${REAL_ERROR}`,
        },
      ],
      NOW,
    );
    assert.deepEqual(report.findings.map((f) => [f.platform, f.destaque, f.reason]), [["threads", "um", "failed"]]);
  });
});
