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
  YT_PIN_FAILED_NOTICE_GRACE_MS,
  YT_PIN_GIVE_UP_MS,
  YT_PIN_MAX_ATTEMPTS,
  YT_PIN_MISSING_GRACE_MS,
  YT_PIN_STALE_ALARMED_FILE,
  YT_PIN_STALE_ALARM_MS,
  YT_PIN_STALE_HORIZON_MS,
  YT_PIN_QUEUE_REL_DIR,
  buildYouTubePinRequest,
  classifyYouTubePin,
  decideYouTubePin,
  enqueueYouTubePinRequest,
  nextYouTubePinRequest,
  nextYouTubePinStaleAlarmed,
  parseYouTubePinRequest,
  parseYouTubePinStaleAlarmed,
  readYouTubePinCheck,
  YT_PIN_MAX_PAGES,
  readYouTubePinQueue,
  staleYouTubePinRequests,
  writeYouTubePinRequest,
  youtubePinQueueLogLine,
  type PinThreadItem,
  type YouTubePinRequest,
} from "../scripts/lib/diaria/youtube-pin-comment.ts";
import { buildYouTubeCommentJob, deliverYouTubeCommentNotice, youtubeCommentNotice } from "../scripts/lib/diaria/youtube-comment.ts";
import { runYouTubePinStaleCheck, withYouTubePinStaleCheck } from "../scripts/shorts-corte-timer.ts";
import { main as pinCliMain, readRepoEnvFile } from "../scripts/youtube-pin-comment.ts";
import { is300Machine } from "../scripts/lib/machine-id.ts";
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
  it("cria o pedido pendente; a 2ª chamada do mesmo comentário devolve exists sem tocar no arquivo", () => {
    const { queue } = queueRoot();
    const a = enqueueYouTubePinRequest(queue, target, NOW);
    assert.deepEqual(a.ok && a.action, "created");
    const path = join(queue, `${VIDEO}.json`);
    const first = parseYouTubePinRequest(readFileSync(path, "utf8"), path);
    assert.equal(first.status, "pending");
    assert.equal(first.comment_id, "Ugx-nosso");
    const before = readFileSync(path, "utf8");
    const b = enqueueYouTubePinRequest(queue, target, new Date(NOW.getTime() + H));
    assert.deepEqual(b.ok && b.action, "exists");
    assert.equal(readFileSync(path, "utf8"), before);
  });

  it("pedido antigo failed: ok:false com o motivo (cai no e-mail), arquivo intacto", () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ status: "failed", last_reason: "x" }));
    const path = join(queue, `${VIDEO}.json`);
    const before = readFileSync(path, "utf8");
    const r = enqueueYouTubePinRequest(queue, target, new Date(NOW.getTime() + H));
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /status failed/);
    assert.equal(readFileSync(path, "utf8"), before, "o 300 nunca reescreve o pedido do Neo");
  });

  it("#15578: re-run do MESMO comentário já pinned/skipped devolve exists (sem e-mail falso), arquivo intacto", () => {
    for (const status of ["pinned", "skipped"] as const) {
      // mesmo comment_id (texto pode ter mudado de espaço) e, sem id de um dos lados, mesmo texto
      for (const t of [target, { ...target, text: `  ${TEXT}\r\n` }, { ...target, comment_id: "?" }]) {
        const { queue } = queueRoot();
        writeYouTubePinRequest(queue, req({ status, last_reason: status === "pinned" ? undefined : "x", resolved_at: NOW.toISOString() }));
        const path = join(queue, `${VIDEO}.json`);
        const before = readFileSync(path, "utf8");
        const r = enqueueYouTubePinRequest(queue, t, new Date(NOW.getTime() + H));
        assert.deepEqual(r.ok && r.action, "exists", `${status} ${JSON.stringify(t)}`);
        assert.equal(readFileSync(path, "utf8"), before, "o 300 nunca reescreve o pedido do Neo");
      }
    }
  });

  it("#15578: pinned/skipped de OUTRO comentário segue mismatch (o novo não seria fixado)", () => {
    for (const status of ["pinned", "skipped"] as const) {
      const { queue } = queueRoot();
      writeYouTubePinRequest(queue, req({ status, comment_id: "Ugx-antigo" }));
      const r = enqueueYouTubePinRequest(queue, target, NOW);
      assert.equal(r.ok, false, status);
      assert.match(!r.ok ? r.error : "", new RegExp(`status ${status} de outro comentário \\(Ugx-antigo\\)`));
      // sem id de um dos lados, texto diferente = outro comentário
      const t = enqueueYouTubePinRequest(queue, { ...target, comment_id: "?", text: "outro texto" }, NOW);
      assert.equal(t.ok, false, `${status} texto`);
    }
  });

  it("#15578: re-run da entrega com o comentário já fixado não manda o e-mail 'fixe à mão'", async () => {
    for (const status of ["pinned", "skipped"] as const) {
      const { queue } = queueRoot();
      writeYouTubePinRequest(queue, req({ status, resolved_at: NOW.toISOString(), pin_evidence: "selo Fixado" }));
      const job = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), now: NOW });
      const notice = youtubeCommentNotice(job, { outcome: "posted", commentId: "Ugx-nosso", attempts: 1 }, "corte:abc");
      let emails = 0;
      const d = await deliverYouTubeCommentNotice(notice, {
        enqueuePin: async (t) => enqueueYouTubePinRequest(queue, t, new Date(NOW.getTime() + H)),
        sendEmail: async () => {
          emails++;
          return { ok: true };
        },
        notify: async () => ({ ok: true }),
      });
      assert.equal(emails, 0, status);
      assert.deepEqual(d, { via: "fila", action: "exists" }, status);
    }
  });

  it("pedido pendente de OUTRO comentário do mesmo vídeo: ok:false (o novo não seria fixado por ninguém)", () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ comment_id: "Ugx-antigo" }));
    const r = enqueueYouTubePinRequest(queue, target, NOW);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /outro comentário \(Ugx-antigo/);
    const t = enqueueYouTubePinRequest(queue, { ...target, comment_id: "Ugx-antigo", text: "outro texto" }, NOW);
    assert.equal(t.ok, false);
  });

  it("data/ no Google Drive inacessível (gdrive-unreachable): ok:false, nada escrito", () => {
    const { queue } = queueRoot();
    const r = enqueueYouTubePinRequest(queue, target, NOW, { dataBackend: "gdrive-unreachable" });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /inacessível/);
    assert.equal(existsSync(queue), false);
  });

  it("o log diz 'gravado' só no created; exists diz que já existia (pendente ou resolvido, #15578)", () => {
    assert.match(youtubePinQueueLogLine("created"), /gravado/);
    assert.doesNotMatch(youtubePinQueueLogLine("exists"), /gravado/);
    assert.match(youtubePinQueueLogLine("exists"), /já existia/);
    assert.doesNotMatch(youtubePinQueueLogLine("exists"), /já estava pendente/);
    assert.ok(youtubePinQueueLogLine("exists").includes(YT_PIN_QUEUE_REL_DIR));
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
    assert.deepEqual(d, { via: "fila", action: "created" });
    assert.equal(emails, 0);
    // 2ª entrega do mesmo comentário (retry do timer): exists chega ao chamador, sem e-mail.
    const again = await deliverYouTubeCommentNotice(notice, {
      enqueuePin: async (t) => enqueueYouTubePinRequest(queue, t, NOW),
      sendEmail: async () => {
        emails++;
        return { ok: true };
      },
      notify: async () => ({ ok: true }),
    });
    assert.deepEqual(again, { via: "fila", action: "exists" });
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

  it("#15586 comentário abaixo da 1ª página é achado paginando (not-on-top, não missing); 1ª página basta p/ ours-on-top", async () => {
    const creds = { clientId: "c", clientSecret: "s", refreshToken: "r" };
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const urls: string[] = [];
    const fetchPaged = async (url: string) => {
      if (url.includes("oauth2")) return ok({ access_token: "t", expires_in: 3600 });
      urls.push(url);
      if (!url.includes("pageToken=p2")) return ok({ items: [thread("Ugx-l1", "UCleitor", "oi")], nextPageToken: "p2" });
      return ok({ items: [thread("Ugx-nosso", CHANNEL, TEXT)] });
    };
    const r = await readYouTubePinCheck({ fetch: fetchPaged, now: () => NOW }, creds, CHANNEL, req());
    assert.deepEqual(r, { ok: true, check: { kind: "not-on-top", commentId: "Ugx-nosso", topCommentId: "Ugx-l1" } });
    assert.equal(urls.length, 2);
    // ours-on-top na 1ª página: não gasta quota com a 2ª.
    const urls2: string[] = [];
    const fetchTop = async (url: string) => {
      if (url.includes("oauth2")) return ok({ access_token: "t", expires_in: 3600 });
      urls2.push(url);
      return ok({ items: [thread("Ugx-nosso", CHANNEL, TEXT)], nextPageToken: "p2" });
    };
    const top = await readYouTubePinCheck({ fetch: fetchTop, now: () => NOW }, creds, CHANNEL, req());
    assert.equal(top.ok && top.check.kind, "ours-on-top");
    assert.equal(urls2.length, 1);
  });

  it("#15586 teto de páginas: nunca acha = missing após YT_PIN_MAX_PAGES; docstring de quota não diz 'desistir já'", async () => {
    const creds = { clientId: "c", clientSecret: "s", refreshToken: "r" };
    let calls = 0;
    const fetchInf = async (url: string) => {
      if (url.includes("oauth2")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      calls++;
      return new Response(JSON.stringify({ items: [thread(`Ugx-${calls}`, "UCleitor", "x")], nextPageToken: `p${calls}` }), { status: 200 });
    };
    const r = await readYouTubePinCheck({ fetch: fetchInf, now: () => NOW }, creds, CHANNEL, req());
    assert.deepEqual(r, { ok: true, check: { kind: "missing" } });
    assert.equal(calls, YT_PIN_MAX_PAGES);
    const src = readFileSync(join(ROOT, "scripts/lib/diaria/youtube-pin-comment.ts"), "utf8");
    assert.doesNotMatch(src, /credencial recusada, quota\)/);
    // quotaExceeded é transitório: wait, não give-up.
    const quota = async (url: string) =>
      url.includes("oauth2")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 })
        : new Response('{"error":{"errors":[{"reason":"quotaExceeded"}]}}', { status: 403 });
    const q = await readYouTubePinCheck({ fetch: quota, now: () => NOW }, creds, CHANNEL, req());
    assert.equal(!q.ok && q.permanent, false);
  });

  it("#15571 exceção inesperada no refresh do token (não YouTubeUploadError) é transitória, não give-up imediato", async () => {
    const creds = { clientId: "c", clientSecret: "s", refreshToken: "r" };
    // Erro de rede no fetch o refresh já embrulha como YouTubeUploadError transitório;
    // o caso aqui é a exceção que escapa DEPOIS do fetch (resposta que quebra ao ser lida).
    const boom = async (url: string): Promise<Response> => {
      if (url.includes("oauth2")) {
        return {
          get ok(): boolean {
            throw new TypeError("bug inesperado");
          },
        } as unknown as Response;
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };
    const r = await readYouTubePinCheck({ fetch: boom, now: () => NOW }, creds, CHANNEL, req());
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.permanent, false);
    // E o plano espera (o teto de 24 h decide), em vez de desistir.
    const p = decideYouTubePin({ request: req(), check: null, checkError: !r.ok ? r.error : undefined, checkErrorPermanent: !r.ok ? r.permanent : undefined, now: NOW, channelId: CHANNEL });
    assert.equal(p.action, "wait");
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

  it("resolvido = done (não fixa de novo)", () => {
    assert.equal(plan(req({ status: "pinned" }), ours).action, "done");
  });

  it("outro comentário do canal em 1º mas SEM selo conhecido: o plano não encerra, manda abrir o Studio (pin)", () => {
    // A API não diz se o outro está fixado: só o selo na página decide entre skipped e fixar o nosso.
    const p = plan(req(), { kind: "other-channel-on-top", commentId: "Ugx-o", ours: "Ugx-nosso" });
    assert.equal(p.action, "pin");
    assert.match(p.reason, /selo "Fixado"/);
    assert.match(p.reason, /--evidence/);
    assert.equal(p.comment_id, "Ugx-nosso");
  });

  it("API fora = wait; erro permanente, comentário sumido, teto de tentativas ou 24 h = give-up", () => {
    assert.equal(plan(req(), null, NOW, { checkError: "503" }).action, "wait");
    assert.equal(plan(req(), null, NOW, { checkError: "invalid_grant", checkErrorPermanent: true }).action, "give-up");
    assert.equal(plan(req({ attempts: YT_PIN_MAX_ATTEMPTS }), ours).action, "give-up");
    assert.equal(plan(req(), ours, new Date(NOW.getTime() + YT_PIN_GIVE_UP_MS + 1)).action, "give-up");
  });

  it("#15571 comentário ainda não visível na API = wait enquanto o pedido tiver menos de 6 h", () => {
    const fresh = plan(req(), { kind: "missing" });
    assert.equal(fresh.action, "wait");
    assert.match(fresh.reason, /ainda não aparece/);
    assert.equal(plan(req(), { kind: "missing" }, new Date(NOW.getTime() + YT_PIN_MISSING_GRACE_MS - 1)).action, "wait");
    assert.equal(plan(req(), { kind: "missing" }, new Date(NOW.getTime() + YT_PIN_MISSING_GRACE_MS + 1)).action, "give-up");
  });
});

describe("#15549 registro do resultado: e-mail só na falha", () => {
  it("pinned e skipped encerram o pedido sem e-mail e guardam a evidência do selo", () => {
    const p = nextYouTubePinRequest(req({ attempts: 1, last_reason: "x" }), { kind: "pinned", evidence: "Fixado por diar.ia.br" }, NOW);
    assert.equal(p.request.status, "pinned");
    assert.equal(p.request.last_reason, undefined);
    assert.equal(p.request.pin_evidence, "Fixado por diar.ia.br");
    assert.equal(p.notice, null);
    const s = nextYouTubePinRequest(req(), { kind: "skipped", reason: "outro fixado", evidence: "Fixado por diar.ia.br em 'Ugx-o'" }, NOW);
    assert.equal(s.request.status, "skipped");
    assert.equal(s.request.pin_evidence, "Fixado por diar.ia.br em 'Ugx-o'");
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

  it("#15571 failed sem e-mail só alarma com resolved_at mais velho que a folga (estado intermediário do CLI não vira alarme em dobro)", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const failed = (id: string, resolvedAgo: number) =>
      req({ video_id: id, requested_at: at(10 * H), status: "failed", failure_notice_delivered: false, last_reason: "login", resolved_at: at(resolvedAgo) });
    const findings = staleYouTubePinRequests(
      [failed("fffffffffff", 5 * 60_000), failed("ggggggggggg", YT_PIN_FAILED_NOTICE_GRACE_MS - 1), failed("hhhhhhhhhhh", YT_PIN_FAILED_NOTICE_GRACE_MS + 1)],
      NOW,
    );
    assert.deepEqual(findings.map((f) => f.fingerprint), ["hhhhhhhhhhh:pin-failed"]);
  });

  type NotifyFn = Parameters<typeof runYouTubePinStaleCheck>[4];
  const on300 = { isAlarmHost: true } as const;
  const recorder = (result: Record<string, unknown> = { issue: { action: "created" }, emailSent: true }) => {
    const sent: Array<{ severity: string; fingerprint: string }> = [];
    const fn = (async (f: { severity: string; fingerprint: string }) => {
      sent.push({ severity: f.severity, fingerprint: f.fingerprint });
      return result;
    }) as unknown as NotifyFn;
    return { sent, fn };
  };

  it("runYouTubePinStaleCheck alarma urgente uma vez por vídeo (lista do 300)", async () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ requested_at: new Date(NOW.getTime() - YT_PIN_STALE_ALARM_MS - H).toISOString() }));
    const { sent, fn } = recorder();
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, on300), 0);
    assert.deepEqual(sent, [{ severity: "urgente", fingerprint: `${VIDEO}:pin-stale` }]);
    assert.deepEqual(parseYouTubePinStaleAlarmed(readFileSync(join(queue, YT_PIN_STALE_ALARMED_FILE), "utf8")).fingerprints, [`${VIDEO}:pin-stale`]);
    // Próxima execução: nada repete.
    assert.equal(await runYouTubePinStaleCheck(queue, new Date(NOW.getTime() + H), false, deps, fn, on300), 0);
    assert.equal(sent.length, 1);
  });

  it("pedido ilegível só alarma na 2ª execução seguida (sync parcial não alarma; persistente sim)", async () => {
    const { queue } = queueRoot();
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, "zzzzzzzzzzz.json"), "{quebrado");
    const { sent, fn } = recorder();
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, on300), 0);
    assert.equal(sent.length, 0, "1ª execução: pode ser sync parcial");
    assert.deepEqual(parseYouTubePinStaleAlarmed(readFileSync(join(queue, YT_PIN_STALE_ALARMED_FILE), "utf8")).unreadable_seen, ["zzzzzzzzzzz.json"]);
    assert.equal(await runYouTubePinStaleCheck(queue, new Date(NOW.getTime() + H), false, deps, fn, on300), 0);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].fingerprint.startsWith("pin-queue-unreadable:"));
    // Sync parcial que se resolveu: o arquivo volta legível antes da 2ª execução, sem alarme.
    const other = queueRoot().queue;
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, `${VIDEO}.json`), "{meio");
    const r2 = recorder();
    await runYouTubePinStaleCheck(other, NOW, false, deps, r2.fn, on300);
    writeYouTubePinRequest(other, req());
    await runYouTubePinStaleCheck(other, new Date(NOW.getTime() + H), false, deps, r2.fn, on300);
    assert.equal(r2.sent.length, 0);
    assert.deepEqual(parseYouTubePinStaleAlarmed(readFileSync(join(other, YT_PIN_STALE_ALARMED_FILE), "utf8")).unreadable_seen, []);
  });

  it("fora do 300 o arquivo de estado nunca é escrito (escritor único)", async () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ requested_at: new Date(NOW.getTime() - YT_PIN_STALE_ALARM_MS - H).toISOString() }));
    const { sent, fn } = recorder();
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, { isAlarmHost: false }), 0);
    assert.equal(sent.length, 1);
    assert.equal(existsSync(join(queue, YT_PIN_STALE_ALARMED_FILE)), false);
    assert.equal(is300Machine("300"), true);
    assert.equal(is300Machine("neo"), false);
  });

  it("issue criada mas e-mail falhou: não conta como entregue (notifyEditorResultReachedEditor), tenta de novo", async () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req({ requested_at: new Date(NOW.getTime() - YT_PIN_STALE_ALARM_MS - H).toISOString() }));
    const { sent, fn } = recorder({ issue: { action: "created" }, emailSent: false, emailError: "gmail fora" });
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, on300), 1);
    assert.equal(existsSync(join(queue, YT_PIN_STALE_ALARMED_FILE)), false);
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, on300), 1);
    assert.equal(sent.length, 2);
  });

  it("data/ no Google Drive inacessível: alarme 'fila inacessível', nunca lista vazia", async () => {
    const { queue } = queueRoot(false);
    const { sent, fn } = recorder();
    const deps = { cwd: ROOT, emailCredentialsPresent: () => true };
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, fn, { isAlarmHost: true, dataBackend: "gdrive-unreachable" }), 0);
    assert.deepEqual(sent.map((s) => s.fingerprint), ["pin-queue-inaccessible"]);
  });

  it("a rede de segurança roda mesmo se os cortes lançarem (config ilegível, R2), e a exceção sobe depois", async () => {
    let pinRuns = 0;
    await assert.rejects(
      withYouTubePinStaleCheck(
        async () => {
          throw new SyntaxError("platform.config.json ilegível");
        },
        async () => {
          pinRuns++;
          return 0;
        },
      ),
      /platform\.config\.json ilegível/,
    );
    assert.equal(pinRuns, 1);
    assert.equal(await withYouTubePinStaleCheck(async () => 0, async () => 1), 1);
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
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, true, deps, failing, on300), 0);
    assert.equal(calls, 0);
    assert.equal(await runYouTubePinStaleCheck(queue, NOW, false, deps, failing, on300), 1);
    assert.equal(existsSync(join(queue, YT_PIN_STALE_ALARMED_FILE)), false);
  });

  it("lista de já alarmados: ilegível lança, teto preserva os mais novos, formato antigo sem unreadable_seen lê", () => {
    assert.deepEqual(parseYouTubePinStaleAlarmed(null), { fingerprints: [], unreadable_seen: [] });
    assert.throws(() => parseYouTubePinStaleAlarmed('{"version":2}'));
    assert.deepEqual(parseYouTubePinStaleAlarmed('{"version":1,"fingerprints":["a"]}'), { fingerprints: ["a"], unreadable_seen: [] });
    const many = Array.from({ length: 600 }, (_, i) => `v${i}`);
    const next = parseYouTubePinStaleAlarmed(nextYouTubePinStaleAlarmed({ fingerprints: many, unreadable_seen: [] }, ["novo"], ["x.json"]));
    assert.equal(next.fingerprints.length, 500);
    assert.equal(next.fingerprints.at(-1), "novo");
    assert.deepEqual(next.unreadable_seen, ["x.json"]);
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
    for (const cmd of ["youtube-pin-comment.ts --plan --json", "--record pinned --video", "--record failed --video", "--record skipped --video", "--final", "--evidence", "give-up"]) {
      assert.ok(playbook.includes(cmd), `roteiro sem ${cmd}`);
    }
    assert.match(playbook, /OUTRO comentário tem o selo "Fixado", não troque/);
    assert.match(playbook, /Nunca encerre um pedido sem abrir o Studio/);
    assert.doesNotMatch(playbook, /skip-other-pinned/);
  });

  it("docs/scheduled-tasks-registry.md documenta a task e a rede de segurança", () => {
    const doc = readFileSync(resolve(ROOT, "docs/scheduled-tasks-registry.md"), "utf8");
    assert.ok(doc.includes("diaria-youtube-fixar-comentario"));
    assert.ok(doc.includes("data/youtube-pin-queue/"));
  });
});

describe("#15549 CLI do Neo: --evidence obrigatória e erros visíveis", () => {
  const pendingQueue = () => {
    const { queue } = queueRoot();
    writeYouTubePinRequest(queue, req());
    return queue;
  };

  it("--record pinned sem --evidence: exit 2, nada gravado (antes de qualquer leitura da API)", async () => {
    const queue = pendingQueue();
    const before = readFileSync(join(queue, `${VIDEO}.json`), "utf8");
    assert.equal(await pinCliMain(["--record", "pinned", "--video", VIDEO, "--queue-dir", queue]), 2);
    assert.equal(readFileSync(join(queue, `${VIDEO}.json`), "utf8"), before);
  });

  it("mensagem de --evidence ausente aceita o selo lido no Studio ou na página pública (#15852)", async () => {
    const queue = pendingQueue();
    const orig = console.error;
    const msgs: string[] = [];
    console.error = (...a: unknown[]) => { msgs.push(a.join(" ")); };
    try {
      assert.equal(await pinCliMain(["--record", "pinned", "--video", VIDEO, "--queue-dir", queue]), 2);
    } finally {
      console.error = orig;
    }
    assert.match(msgs.join("\n"), /lido no Studio ou na página pública/);
  });

  it("--record skipped sem --evidence: exit 2 (outro em 1º sem selo visto não encerra o pedido)", async () => {
    const queue = pendingQueue();
    assert.equal(await pinCliMain(["--record", "skipped", "--video", VIDEO, "--note", "outro em 1º", "--queue-dir", queue]), 2);
    assert.equal(readYouTubePinQueue(queue).requests[0].status, "pending");
  });

  it("--record skipped com --evidence grava o selo no pedido", async () => {
    const queue = pendingQueue();
    assert.equal(await pinCliMain(["--record", "skipped", "--video", VIDEO, "--note", "outro fixado", "--evidence", "Fixado por diar.ia.br", "--queue-dir", queue]), 0);
    const r = readYouTubePinQueue(queue).requests[0];
    assert.equal(r.status, "skipped");
    assert.equal(r.pin_evidence, "Fixado por diar.ia.br");
  });

  it(".env ausente é silencioso; ilegível por outro motivo loga [erro]", () => {
    const dir = mkdtempSync(join(tmpdir(), "yt-pin-env-15549-"));
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      assert.deepEqual(readRepoEnvFile(join(dir, "nao-existe.env")), {});
      assert.equal(errors.length, 0);
      assert.deepEqual(readRepoEnvFile(dir), {}); // diretório: EISDIR
    } finally {
      console.error = orig;
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^\[erro\]/);
  });
});
