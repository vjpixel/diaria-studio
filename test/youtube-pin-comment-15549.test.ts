/**
 * #15549 — fixar o comentário da série por automação (opção a do editor,
 * 13/12/2026): o timer do `300` deixa um pedido por vídeo em
 * `data/youtube-pin-queue/`, a task do Neo fixa pelo Studio e confere pela
 * API (`order=relevance`, o fixado vem 1º, #573) antes de gravar `pinned`. O
 * e-mail ao editor só sai na falha da fixação. Regressão do comportamento
 * anterior: o sucesso da postagem mandava o e-mail "fixe o comentário".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  YT_PIN_GIVE_UP_MS,
  YT_PIN_MAX_ATTEMPTS,
  YT_PIN_STALE_ALARMED_FILE,
  YT_PIN_STALE_ALARM_MS,
  YT_PIN_STALE_HORIZON_MS,
  buildYouTubePinRequest,
  classifyYouTubePin,
  decideYouTubePin,
  enqueueYouTubePinRequest,
  nextYouTubePinRequest,
  nextYouTubePinStaleAlarmed,
  parseYouTubePinRequest,
  parseYouTubePinStaleAlarmed,
  readYouTubePinCheck,
  readYouTubePinQueue,
  staleYouTubePinRequests,
  writeYouTubePinRequest,
  type PinThreadItem,
  type YouTubePinRequest,
} from "../scripts/lib/diaria/youtube-pin-comment.ts";
import { buildYouTubeCommentJob, deliverYouTubeCommentNotice, youtubeCommentNotice } from "../scripts/lib/diaria/youtube-comment.ts";
import { runYouTubePinStaleCheck } from "../scripts/shorts-corte-timer.ts";
import { DESKTOP_SCHEDULED_TASKS, SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

const ROOT = resolve(import.meta.dirname, "..");
const VIDEO = "duoxPfakKf4";
const CHANNEL = "UCSsppeUnBy6q-4a5hsl5u0w";
const TEXT = "O link da edição está em diar.ia.br.";
const NOW = new Date("2026-12-13T15:00:00Z");
const H = 3_600_000;

const target = { video_id: VIDEO, comment_id: "Ugx-nosso", text: TEXT, source: "corte:abc" };
const req = (over: Partial<YouTubePinRequest> = {}): YouTubePinRequest => ({ ...buildYouTubePinRequest(target, NOW), ...over });

function queueRoot(withData = true): { data: string; queue: string } {
  const root = mkdtempSync(join(tmpdir(), "yt-pin-15549-"));
  const data = join(root, "data");
  if (withData) mkdirSync(data);
  return { data, queue: join(data, "youtube-pin-queue") };
}

const thread = (id: string, author: string, text: string): PinThreadItem => ({
  id,
  snippet: { topLevelComment: { id, snippet: { textOriginal: text, authorChannelId: { value: author } } } },
});

describe("#15549 fila: o 300 só cria, nunca reescreve", () => {
  it("cria o pedido pendente; a 2ª chamada devolve exists sem tocar no arquivo (o Neo é quem atualiza)", () => {
    const { queue } = queueRoot();
    const a = enqueueYouTubePinRequest(queue, target, NOW);
    assert.deepEqual(a.ok && a.action, "created");
    const path = join(queue, `${VIDEO}.json`);
    const first = parseYouTubePinRequest(readFileSync(path, "utf8"), path);
    assert.equal(first.status, "pending");
    assert.equal(first.comment_id, "Ugx-nosso");
    // O Neo atualizou: o 300 não pode desfazer.
    writeYouTubePinRequest(queue, { ...first, status: "pinned" });
    const b = enqueueYouTubePinRequest(queue, target, new Date(NOW.getTime() + H));
    assert.deepEqual(b.ok && b.action, "exists");
    assert.equal(parseYouTubePinRequest(readFileSync(path, "utf8"), path).status, "pinned");
  });

  it("sem data/ montado: erro, sem criar um data/ local que não sincroniza", () => {
    const { data, queue } = queueRoot(false);
    const r = enqueueYouTubePinRequest(queue, target, NOW);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /data\/ não montado/);
    assert.equal(existsSync(data), false);
  });

  it("pedido existente ilegível: erro (o chamador manda o e-mail de fallback), nunca sobrescreve", () => {
    const { queue } = queueRoot();
    mkdirSync(queue);
    writeFileSync(join(queue, `${VIDEO}.json`), "{quebrado");
    const r = enqueueYouTubePinRequest(queue, target, NOW);
    assert.equal(r.ok, false);
    assert.equal(readFileSync(join(queue, `${VIDEO}.json`), "utf8"), "{quebrado");
  });

  it("comment_id '?' (a API não devolveu) vira null; a leitura da fila ignora cópia de conflito e lista o ilegível", () => {
    assert.equal(buildYouTubePinRequest({ ...target, comment_id: "?" }, NOW).comment_id, null);
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req());
    writeFileSync(join(queue, `${VIDEO} (1).json`), "{}");
    writeFileSync(join(queue, "aaaaaaaaaaa.json"), "{}");
    writeFileSync(join(queue, YT_PIN_STALE_ALARMED_FILE), JSON.stringify({ version: 1, fingerprints: [] }));
    const q = readYouTubePinQueue(queue);
    assert.equal(q.requests.length, 1);
    assert.equal(q.errors.length, 1);
    assert.match(q.errors[0], /aaaaaaaaaaa\.json inválido/);
  });
});

describe("#15549 entrega: sucesso da postagem vira pedido, não e-mail", () => {
  it("cenário da issue (duoxPfakKf4): postado → pedido gravado na fila real, nenhum e-mail ao editor", async () => {
    const { queue } = queueRoot();
    const job = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), now: NOW });
    const notice = youtubeCommentNotice(job, { outcome: "posted", commentId: "Ugx-nosso", attempts: 1 }, "corte:abc");
    let emails = 0;
    const d = await deliverYouTubeCommentNotice(notice, {
      enqueuePin: async (t) => enqueueYouTubePinRequest(queue, t, NOW),
      sendEmail: async () => {
        emails++;
        return { ok: true };
      },
      notify: async () => ({ ok: true }),
    });
    assert.deepEqual(d, { via: "fila" });
    assert.equal(emails, 0);
    const saved = readYouTubePinQueue(queue).requests;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].source, "corte:abc");
    assert.equal(saved[0].text, TEXT);
  });

  it("enqueue que lança não derruba a entrega: cai no e-mail com o motivo", async () => {
    const job = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), now: NOW });
    const notice = youtubeCommentNotice(job, { outcome: "posted", commentId: "Ugx", attempts: 1 });
    const bodies: string[] = [];
    const d = await deliverYouTubeCommentNotice(notice, {
      enqueuePin: async () => {
        throw new Error("EACCES");
      },
      sendEmail: async (m) => {
        bodies.push(m.body);
        return { ok: true };
      },
      notify: async () => ({ ok: true }),
    });
    assert.equal(d.via, "email");
    assert.match(bodies[0], /Pedido de fixação não gravado: EACCES/);
  });
});

describe("#15549 verificação pela API (order=relevance: o fixado vem 1º)", () => {
  const input = { channelId: CHANNEL, commentId: "Ugx-nosso", text: TEXT };

  it("o nosso em 1º = ours-on-top; em 2º atrás de um leitor = not-on-top", () => {
    assert.deepEqual(classifyYouTubePin([thread("Ugx-nosso", CHANNEL, TEXT), thread("Ugx-l", "UCleitor", "oi")], input), { kind: "ours-on-top", commentId: "Ugx-nosso" });
    assert.deepEqual(classifyYouTubePin([thread("Ugx-l", "UCleitor", "oi"), thread("Ugx-nosso", CHANNEL, TEXT)], input), { kind: "not-on-top", commentId: "Ugx-nosso", topCommentId: "Ugx-l" });
  });

  it("outro comentário DO CANAL em 1º = fixado de propósito (idempotência: nunca trocar)", () => {
    const c = classifyYouTubePin([thread("Ugx-outro", CHANNEL, "comentário antigo fixado"), thread("Ugx-nosso", CHANNEL, TEXT)], input);
    assert.equal(c.kind, "other-channel-on-top");
  });

  it("sem comment_id acha pelo texto do canal; ausente = missing", () => {
    assert.equal(classifyYouTubePin([thread("Ugx-x", CHANNEL, `${TEXT}\r\n`)], { ...input, commentId: null }).kind, "ours-on-top");
    assert.deepEqual(classifyYouTubePin([thread("Ugx-l", "UCleitor", TEXT)], { ...input, commentId: null }), { kind: "missing" });
  });

  it("readYouTubePinCheck pede order=relevance e classifica; 403 commentsDisabled é permanente, 503 não", async () => {
    const urls: string[] = [];
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const fetchOk = async (url: string) => {
      urls.push(url);
      if (url.includes("oauth2")) return ok({ access_token: "t", expires_in: 3600 });
      return ok({ items: [thread("Ugx-nosso", CHANNEL, TEXT)] });
    };
    const creds = { clientId: "c", clientSecret: "s", refreshToken: "r" };
    const r = await readYouTubePinCheck({ fetch: fetchOk, now: () => NOW }, creds, CHANNEL, req());
    assert.deepEqual(r, { ok: true, check: { kind: "ours-on-top", commentId: "Ugx-nosso" } });
    assert.ok(urls.some((u) => u.includes("commentThreads") && u.includes("order=relevance") && u.includes(`videoId=${VIDEO}`)), urls.join("\n"));
    const withStatus = (status: number, body: string) => async (url: string) =>
      url.includes("oauth2") ? ok({ access_token: "t", expires_in: 3600 }) : new Response(body, { status });
    const disabled = await readYouTubePinCheck({ fetch: withStatus(403, '{"error":{"errors":[{"reason":"commentsDisabled"}]}}'), now: () => NOW }, creds, CHANNEL, req());
    assert.equal(!disabled.ok && disabled.permanent, true);
    const down = await readYouTubePinCheck({ fetch: withStatus(503, "backend"), now: () => NOW }, creds, CHANNEL, req());
    assert.equal(!down.ok && down.permanent, false);
  });
});

describe("#15549 plano do Neo", () => {
  const ours = { kind: "not-on-top", commentId: "Ugx-nosso", topCommentId: "Ugx-l" } as const;
  const plan = (r: YouTubePinRequest, check: Parameters<typeof decideYouTubePin>[0]["check"], now = NOW, extra: Partial<Parameters<typeof decideYouTubePin>[0]> = {}) =>
    decideYouTubePin({ request: r, check, now, channelId: CHANNEL, ...extra });

  it("pendente com o nosso fora do 1º = pin; já em 1º = pin com aviso de conferir o selo antes de clicar", () => {
    assert.equal(plan(req(), ours).action, "pin");
    const top = plan(req(), { kind: "ours-on-top", commentId: "Ugx-nosso" });
    assert.equal(top.action, "pin");
    assert.match(top.reason, /selo "Fixado"/);
    assert.match(top.studio_url, new RegExp(`/video/${VIDEO}/comments$`));
  });

  it("resolvido = done (não fixa de novo); outro do canal em 1º = skip-other-pinned", () => {
    assert.equal(plan(req({ status: "pinned" }), ours).action, "done");
    assert.equal(plan(req(), { kind: "other-channel-on-top", commentId: "Ugx-o", ours: "Ugx-nosso" }).action, "skip-other-pinned");
  });

  it("API fora = wait; erro permanente, comentário sumido, teto de tentativas ou 24 h = give-up", () => {
    assert.equal(plan(req(), null, NOW, { checkError: "503" }).action, "wait");
    assert.equal(plan(req(), null, NOW, { checkError: "invalid_grant", checkErrorPermanent: true }).action, "give-up");
    assert.equal(plan(req(), { kind: "missing" }).action, "give-up");
    assert.equal(plan(req({ attempts: YT_PIN_MAX_ATTEMPTS }), ours).action, "give-up");
    assert.equal(plan(req(), ours, new Date(NOW.getTime() + YT_PIN_GIVE_UP_MS + 1)).action, "give-up");
  });
});

describe("#15549 registro do resultado: e-mail só na falha", () => {
  it("pinned e skipped encerram o pedido sem e-mail", () => {
    const p = nextYouTubePinRequest(req({ attempts: 1, last_reason: "x" }), { kind: "pinned" }, NOW);
    assert.equal(p.request.status, "pinned");
    assert.equal(p.request.last_reason, undefined);
    assert.equal(p.notice, null);
    const s = nextYouTubePinRequest(req(), { kind: "skipped", reason: "outro fixado" }, NOW);
    assert.equal(s.request.status, "skipped");
    assert.equal(s.notice, null);
  });

  it("falha comum segue pendente; a 3ª (ou --final, ou 24 h) marca failed e manda UM e-mail com o motivo", () => {
    let r = req();
    for (let i = 1; i < YT_PIN_MAX_ATTEMPTS; i++) {
      const n = nextYouTubePinRequest(r, { kind: "failed", reason: `selo não apareceu ${i}` }, NOW);
      assert.equal(n.request.status, "pending");
      assert.equal(n.notice, null);
      r = n.request;
    }
    const last = nextYouTubePinRequest(r, { kind: "failed", reason: "Chrome desconectado" }, NOW);
    assert.equal(last.request.status, "failed");
    assert.equal(last.request.failure_notice_delivered, false);
    assert.match(last.notice!.subject, /FALHOU/);
    assert.match(last.notice!.body, /Motivo: Chrome desconectado/);
    assert.match(last.notice!.body, new RegExp(TEXT.replace(/[.]/g, "\\.")));
    assert.equal(nextYouTubePinRequest(req(), { kind: "failed", reason: "login", final: true }, NOW).request.status, "failed");
    assert.equal(nextYouTubePinRequest(req(), { kind: "failed", reason: "x" }, new Date(NOW.getTime() + YT_PIN_GIVE_UP_MS + 1)).request.status, "failed");
  });
});

describe("#15549 rede de segurança no 300", () => {
  it("pendente além de 30 h e failed sem e-mail alarmam; recente, resolvido e fora do horizonte não", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const findings = staleYouTubePinRequests(
      [
        req({ requested_at: at(YT_PIN_STALE_ALARM_MS + H) }),
        req({ video_id: "aaaaaaaaaaa", requested_at: at(2 * H) }),
        req({ video_id: "bbbbbbbbbbb", requested_at: at(40 * H), status: "pinned" }),
        req({ video_id: "ccccccccccc", requested_at: at(10 * H), status: "failed", failure_notice_delivered: false, last_reason: "login" }),
        req({ video_id: "ddddddddddd", requested_at: at(10 * H), status: "failed", failure_notice_delivered: true }),
        req({ video_id: "eeeeeeeeeee", requested_at: at(YT_PIN_STALE_HORIZON_MS + H) }),
      ],
      NOW,
    );
    assert.deepEqual(findings.map((f) => f.fingerprint), [`${VIDEO}:pin-stale`, "ccccccccccc:pin-failed"]);
  });

  it("runYouTubePinStaleCheck alarma urgente uma vez por vídeo (lista do 300) e alarma a fila ilegível", async () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ requested_at: new Date(NOW.getTime() - YT_PIN_STALE_ALARM_MS - H).toISOString() }));
    writeFileSync(join(queue, "zzzzzzzzzzz.json"), "{quebrado");
    const sent: Array<{ severity: string; fingerprint: string }> = [];
    const notifyFn = (async (f: { severity: string; fingerprint: string }) => {
      sent.push({ severity: f.severity, fingerprint: f.fingerprint });
      return { issue: { action: "created" } };
    }) as unknown as Parameters<typeof runYouTubePinStaleCheck>[4];
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, notifyFn), 0);
    assert.equal(sent.length, 2);
    assert.ok(sent.every((s) => s.severity === "urgente"));
    assert.ok(sent.some((s) => s.fingerprint === `${VIDEO}:pin-stale`));
    assert.ok(sent.some((s) => s.fingerprint.startsWith("pin-queue-unreadable:")));
    assert.equal(parseYouTubePinStaleAlarmed(readFileSync(join(queue, YT_PIN_STALE_ALARMED_FILE), "utf8")).length, 2);
    // Próxima execução: nada repete.
    assert.equal(await runYouTubePinStaleCheck(queue, new Date(NOW.getTime() + H), false, deps, notifyFn), 0);
    assert.equal(sent.length, 2);
  });

  it("alarme que não abriu: exit 1 e tenta de novo (não entra na lista); dry-run não alarma", async () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ requested_at: new Date(NOW.getTime() - YT_PIN_STALE_ALARM_MS - H).toISOString() }));
    let calls = 0;
    const failing = (async () => {
      calls++;
      return { issue: { action: "failed", error: "gh fora" } };
    }) as unknown as Parameters<typeof runYouTubePinStaleCheck>[4];
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, true, deps, failing), 0);
    assert.equal(calls, 0);
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, failing), 1);
    assert.equal(existsSync(join(queue, YT_PIN_STALE_ALARMED_FILE)), false);
  });

  it("lista de já alarmados: ilegível lança, teto preserva os mais novos", () => {
    assert.deepEqual(parseYouTubePinStaleAlarmed(null), []);
    assert.throws(() => parseYouTubePinStaleAlarmed('{"version":2}'));
    const many = Array.from({ length: 600 }, (_, i) => `v${i}`);
    const next = parseYouTubePinStaleAlarmed(nextYouTubePinStaleAlarmed(many, ["novo"]));
    assert.equal(next.length, 500);
    assert.equal(next.at(-1), "novo");
  });
});

describe("#15549 task local do Neo", () => {
  const task = DESKTOP_SCHEDULED_TASKS.find((t) => t.taskId === "diaria-youtube-fixar-comentario");

  it("existe no Neo, fora do registro systemd, com o prompt apontando para o roteiro", () => {
    assert.ok(task);
    assert.equal(task.machine, "neo");
    assert.equal(task.cronExpression.split(" ").length, 5);
    assert.equal(SCHEDULED_TASKS.some((t) => t.name === task.taskId), false);
    assert.ok(task.prompt.includes(task.playbook));
  });

  it("o roteiro usa o plano, os três registros e nunca troca um fixado", () => {
    assert.ok(task);
    const playbook = readFileSync(resolve(ROOT, task.playbook), "utf8");
    for (const cmd of ["youtube-pin-comment.ts --plan --json", "--record pinned --video", "--record failed --video", "--record skipped --video", "--final", "skip-other-pinned", "give-up"]) {
      assert.ok(playbook.includes(cmd), `roteiro sem ${cmd}`);
    }
    assert.match(playbook, /OUTRO comentário tem o selo "Fixado", não troque/);
  });

  it("docs/scheduled-tasks-registry.md documenta a task e a rede de segurança", () => {
    const doc = readFileSync(resolve(ROOT, "docs/scheduled-tasks-registry.md"), "utf8");
    assert.ok(doc.includes("diaria-youtube-fixar-comentario"));
    assert.ok(doc.includes("data/youtube-pin-queue/"));
  });
});
