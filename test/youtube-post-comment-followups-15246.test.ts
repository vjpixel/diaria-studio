/**
 * test/youtube-post-comment-followups-15246.test.ts (#15246)
 *
 * Follow-ups do self-review da PR #15237 (comentário do YouTube por timer e
 * overrides do `--corte`):
 *   1. o 403 de escopo no `commentThreads.insert` citava `videos.update`;
 *   2. retry x desistir em erro de token/canal saía de regex sobre o texto;
 *   3. o aviso de sucesso (`acao`) abria uma issue de alarme por episódio;
 *   4. "autora nos collabs" comparava o slug da página com usernames;
 *   e o PATH de quem armou o timer vai para a unit (o `gh` do alarme).
 * Sem rede: fetch, relógio, e-mail e alarme injetados.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSystemdRunArgs,
  buildYouTubeCommentJob,
  classifyTokenOrChannelError,
  deliverYouTubeCommentNotice,
  runYouTubeCommentJob,
  youtubeCommentNotice,
  type YouTubeCommentDeps,
  type YouTubeCommentNoticeDeps,
} from "../scripts/lib/diaria/youtube-comment.ts";
import {
  YouTubeUploadError,
  assertExpectedChannel,
  explainYouTubeUploadError,
  isTransientYouTubeHttpError,
  refreshYouTubeAccessToken,
} from "../scripts/lib/diaria/youtube-upload.ts";
import { parseCorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { instagramAuthorUsername } from "../scripts/lib/diaria/short-video.ts";

const VIDEO = "v1AC7xEk8CY";
const CHANNEL = "UCdiaria000000000000000";
const CREDS = { clientId: "c", clientSecret: "s", refreshToken: "r", channelId: CHANNEL };
const NOW = new Date("2026-12-10T14:00:00Z");
const TEXT = "Aula completa: https://exemplo.com/aula";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const job = () => buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: NOW.toISOString(), now: new Date(NOW.getTime() - 3_600_000) });

/** Fetch falso: token e canal configuráveis, vídeo público, sem comentário prévio. */
function deps(over: { token?: () => Response; insert?: () => Response }): { deps: YouTubeCommentDeps; tokenCalls: () => number } {
  let t = NOW.getTime();
  let tokenCalls = 0;
  return {
    tokenCalls: () => tokenCalls,
    deps: {
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
      },
      fetch: async (url, init) => {
        const u = String(url);
        if (u.includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          return over.token ? over.token() : json(200, { access_token: "tok" });
        }
        if (u.includes("/channels?")) return json(200, { items: [{ id: CHANNEL }] });
        if (u.includes("/videos?")) return json(200, { items: [{ id: VIDEO, status: { privacyStatus: "public" } }] });
        if (u.includes("/commentThreads") && (init?.method ?? "GET") === "GET") return json(200, { items: [] });
        if (u.includes("/commentThreads")) return over.insert ? over.insert() : json(200, { id: "Ugx-novo" });
        throw new Error(`fetch inesperado: ${u}`);
      },
    },
  };
}

describe("#15246 item 1: mensagem do 403 no commentThreads.insert", () => {
  it("escopo insuficiente cita commentThreads.insert e force-ssl, nunca videos.update", async () => {
    const { deps: d } = deps({ insert: () => json(403, { error: { errors: [{ reason: "insufficientPermissions" }], message: "Request had insufficient authentication scopes." } }) });
    const r = await runYouTubeCommentJob(d, CREDS, job());
    assert.equal(r.outcome, "failed");
    assert.match(r.reason!, /commentThreads\.insert/);
    assert.match(r.reason!, /force-ssl/);
    assert.doesNotMatch(r.reason!, /videos\.update/);
  });

  it("comentários desativados no vídeo: mensagem própria e fatal", async () => {
    const { deps: d } = deps({ insert: () => json(403, { error: { errors: [{ reason: "commentsDisabled" }] } }) });
    const r = await runYouTubeCommentJob(d, CREDS, job());
    assert.equal(r.outcome, "failed");
    assert.equal(r.attempts, 1);
    assert.match(r.reason!, /comentários estão desativados/);
    // Fora da etapa de comentário, o mesmo corpo não ganha essa explicação.
    assert.doesNotMatch(explainYouTubeUploadError(403, "commentsDisabled", "update"), /desativados/);
  });
});

describe("#15246 item 2: retry x desistir pelo erro estruturado, não pelo texto", () => {
  it("isTransientYouTubeHttpError: 5xx, 429 e limite de taxa sim; escopo e 4xx não", () => {
    assert.equal(isTransientYouTubeHttpError(503, ""), true);
    assert.equal(isTransientYouTubeHttpError(429, ""), true);
    assert.equal(isTransientYouTubeHttpError(403, "rateLimitExceeded"), true);
    assert.equal(isTransientYouTubeHttpError(403, "insufficientPermissions"), false);
    assert.equal(isTransientYouTubeHttpError(400, "invalid_grant"), false);
    assert.equal(isTransientYouTubeHttpError(404, ""), false);
  });

  it("token e canal marcam transient no YouTubeUploadError (sem rede e 5xx sim; 400 invalid_grant não)", async () => {
    const up = (f: () => Promise<Response>) => ({ fetch: async () => f(), now: () => NOW });
    const err = async (p: Promise<unknown>) => p.then(() => assert.fail("devia lançar"), (e) => e as YouTubeUploadError);
    const net = await err(refreshYouTubeAccessToken(up(async () => { throw new Error("ECONNRESET"); }), CREDS));
    assert.equal(net.transient, true);
    const s5 = await err(refreshYouTubeAccessToken(up(async () => json(502, {})), CREDS));
    assert.equal(s5.transient, true);
    const grant = await err(refreshYouTubeAccessToken(up(async () => json(400, { error: "invalid_grant" })), CREDS));
    assert.equal(grant.transient, false);
    const ch = await err(assertExpectedChannel(up(async () => json(503, {})), "tok", CHANNEL));
    assert.equal(ch.transient, true);
    assert.equal(ch.step, "channel");
  });

  it("o texto não decide: mensagem com '503' num erro não transitório é fatal, e erro transitório sem número espera", () => {
    assert.equal(classifyTokenOrChannelError(new YouTubeUploadError("o token não é do canal esperado (token vê 503 canais)", "channel")).kind, "fatal");
    assert.equal(classifyTokenOrChannelError(new YouTubeUploadError("falhou", "token", true)).kind, "wait");
    assert.equal(classifyTokenOrChannelError(new Error("sem rede para renovar o token")).kind, "fatal", "erro fora da classe é inesperado: alarma");
  });

  it("token com 503 na 1ª tentativa: espera e comenta na 2ª", async () => {
    let n = 0;
    const { deps: d, tokenCalls } = deps({ token: () => (n++ === 0 ? json(503, { error: "x" }) : json(200, { access_token: "tok" })) });
    const r = await runYouTubeCommentJob(d, CREDS, job());
    assert.equal(r.outcome, "posted");
    assert.equal(r.attempts, 2);
    assert.equal(tokenCalls(), 2);
  });
});

describe("#15246 item 3 / #15549: sucesso vira pedido de fixação, sem issue por episódio", () => {
  function fakeNoticeDeps(emailOk: boolean, queueOk = true) {
    const calls: { email: number; queue: number; notify: Array<{ severity: string; body: string }> } = { email: 0, queue: 0, notify: [] };
    const d: YouTubeCommentNoticeDeps = {
      enqueuePin: async () => {
        calls.queue++;
        return queueOk ? { ok: true } : { ok: false, error: "data/ não montado" };
      },
      sendEmail: async () => {
        calls.email++;
        return emailOk ? { ok: true } : { ok: false, error: "gmail fora" };
      },
      notify: async (n) => {
        calls.notify.push({ severity: n.severity, body: n.body });
        return { ok: true };
      },
    };
    return { d, calls };
  }

  it("postado: vira pedido na fila do Neo, sem e-mail e sem issue (#15549)", async () => {
    const notice = youtubeCommentNotice(job(), { outcome: "posted", commentId: "Ugx", attempts: 1 });
    assert.equal(notice.channel, "pin");
    const { d, calls } = fakeNoticeDeps(true);
    assert.deepEqual(await deliverYouTubeCommentNotice(notice, d), { via: "fila", action: "created" });
    assert.equal(calls.queue, 1);
    assert.equal(calls.email, 0, "sucesso não manda e-mail ao editor");
    assert.equal(calls.notify.length, 0, "nenhuma issue de alarme no sucesso");
  });

  it("pedido não gravado: o e-mail 'fixe à mão' sai com o motivo (#15549)", async () => {
    const notice = youtubeCommentNotice(job(), { outcome: "posted", commentId: "Ugx", attempts: 1 });
    const { d, calls } = fakeNoticeDeps(true, false);
    const r = await deliverYouTubeCommentNotice(notice, d);
    assert.deepEqual(r, { via: "email", queueError: "data/ não montado" });
    assert.equal(calls.email, 1);
    assert.equal(calls.notify.length, 0);
  });

  it("pedido não gravado e e-mail falhou: cai no alarme acao, dizendo os dois motivos", async () => {
    const notice = youtubeCommentNotice(job(), { outcome: "already", commentId: "Ugx", attempts: 1 });
    const { d, calls } = fakeNoticeDeps(false, false);
    const r = await deliverYouTubeCommentNotice(notice, d);
    assert.equal(r.via, "alarme");
    assert.equal(calls.notify.length, 1);
    assert.equal(calls.notify[0].severity, "acao");
    assert.match(calls.notify[0].body, /Pedido de fixação não gravado: data\/ não montado/);
    assert.match(calls.notify[0].body, /e-mail deste aviso não saiu: gmail fora/);
  });

  it("falha: sempre urgente pelo alarme (issue + e-mail), sem e-mail direto", async () => {
    const notice = youtubeCommentNotice(job(), { outcome: "failed", reason: "x", attempts: 3 });
    assert.equal(notice.channel, "urgente");
    const { d, calls } = fakeNoticeDeps(true);
    await deliverYouTubeCommentNotice(notice, d);
    assert.equal(calls.email, 0);
    assert.equal(calls.queue, 0, "falha da postagem nunca vira pedido de fixação");
    assert.deepEqual(calls.notify.map((n) => n.severity), ["urgente"]);
  });
});

describe("#15246 item 4: autora nos collabs compara username, não slug", () => {
  const spec = { slug: "abc", date: "261210", hhmm: "12:00", title: "T", hook: "H.", video: "v.mp4" };

  it("instagramAuthorUsername: null e diaria = @diar.ia.br; vjpixel = @vjpixel; página desconhecida = null", () => {
    assert.equal(instagramAuthorUsername(null), "diar.ia.br");
    assert.equal(instagramAuthorUsername("diaria"), "diar.ia.br");
    assert.equal(instagramAuthorUsername("vjpixel"), "vjpixel");
    assert.equal(instagramAuthorUsername("memelab"), null);
    assert.equal(instagramAuthorUsername("constructor"), null, "chave herdada do Object não conta como conta");
  });

  it("autora diaria (ou null) com @diar.ia.br em collab é recusada; antes passava (slug 'diaria' ≠ 'diar.ia.br')", () => {
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "diaria", instagram_collaborators: ["diar.ia.br"] }), "p"), /própria autora \(@diar\.ia\.br/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: null, instagram_collaborators: ["Diar.ia.br"] }), "p"), /própria autora/);
  });

  it("caso do episódio #1 (autora vjpixel, collab diar.ia.br) segue válido; vjpixel em collab da própria vjpixel não", () => {
    assert.ok(parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"] }), "p"));
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "vjpixel", instagram_collaborators: ["vjpixel"] }), "p"), /própria autora/);
    // Slug que só coincide com um username nunca recusa: a página "diaria" não é a conta @diaria.
    assert.ok(parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "diaria", instagram_collaborators: ["diaria"] }), "p"));
  });
});

describe("#15246: PATH de quem armou vai para a unit do timer", () => {
  it("--setenv=PATH antes do comando; sem PATH, nada", () => {
    const j = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: "2026-12-10T12:05:00-03:00", now: NOW });
    const args = buildSystemdRunArgs({ job: j, jobDir: "/jobs/x", root: "/repo", nodePath: "/usr/bin/node", path: "/home/x/.local/bin:/usr/bin" });
    const sep = args.indexOf("--");
    assert.ok(args.indexOf("--setenv=PATH=/home/x/.local/bin:/usr/bin") > -1 && args.indexOf("--setenv=PATH=/home/x/.local/bin:/usr/bin") < sep);
    const bare = buildSystemdRunArgs({ job: j, jobDir: "/jobs/x", root: "/repo", nodePath: "/usr/bin/node" });
    assert.ok(!bare.some((a) => a.startsWith("--setenv")));
  });
});
