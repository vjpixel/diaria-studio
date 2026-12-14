/**
 * test/youtube-post-comment-15227.test.ts (#15227, item c)
 *
 * Episódio #1 da série "IA em 1 minuto" (10/12/2026, `v1AC7xEk8CY`): o
 * comentário "link nos comentários" dependia do editor, e o script avulso do
 * 300 só registrava a falha no journal e deixava ~/yt-comment-261210/ para
 * trás. Estes testes travam a versão do repo: espera o vídeo ficar público,
 * não duplica, para em erro que não melhora, avisa o editor (fixar / falhou)
 * e só apaga pasta de job. Sem rede: fetch, relógio e sleep injetados.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  YT_COMMENT_RETRY_INTERVAL_MS,
  YT_COMMENT_WINDOW_MS,
  buildSystemdRunArgs,
  buildYouTubeCommentJob,
  findOwnComment,
  isYouTubeCommentJobDir,
  parseYouTubeCommentJob,
  runYouTubeCommentJob,
  systemdOnCalendarUtc,
  youtubeCommentInputError,
  youtubeCommentJobName,
  type YouTubeCommentDeps,
} from "../scripts/lib/diaria/youtube-comment.ts";

const VIDEO = "v1AC7xEk8CY";
const CHANNEL = "UCdiaria000000000000000";
const CREDS = { clientId: "c", clientSecret: "s", refreshToken: "r", channelId: CHANNEL };
const NOW = new Date("2026-12-10T14:00:00Z");
const TEXT = "Aula completa: https://exemplo.com/aula";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface FakeState {
  privacy: string[]; // um valor por tentativa (o último se repete)
  existing?: Array<{ id: string; author: string; text: string }>;
  insertStatus?: number;
  insertBody?: unknown;
  listStatus?: number;
}

function fakeDeps(state: FakeState) {
  let t = NOW.getTime();
  const calls: string[] = [];
  let statusReads = 0;
  const deps: YouTubeCommentDeps = {
    now: () => new Date(t),
    sleep: async (ms) => {
      t += ms;
    },
    fetch: async (url, init) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${u.replace(/\?.*/, "")}`);
      if (u.includes("oauth2.googleapis.com/token")) return json(200, { access_token: "tok" });
      if (u.includes("/channels?")) return json(200, { items: [{ id: CHANNEL }] });
      if (u.includes("/videos?")) {
        const privacy = state.privacy[Math.min(statusReads++, state.privacy.length - 1)];
        return json(200, { items: [{ id: VIDEO, status: { privacyStatus: privacy, publishAt: privacy === "private" ? "2026-12-10T15:00:00Z" : null } }] });
      }
      if (u.includes("/commentThreads") && method === "GET") {
        if (state.listStatus) return json(state.listStatus, { error: { message: "x" } });
        return json(200, {
          items: (state.existing ?? []).map((c) => ({ id: c.id, snippet: { topLevelComment: { id: c.id, snippet: { textOriginal: c.text, authorChannelId: { value: c.author } } } } })),
        });
      }
      if (u.includes("/commentThreads") && method === "POST") {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.snippet.videoId, VIDEO);
        assert.equal(body.snippet.topLevelComment.snippet.textOriginal, TEXT);
        return json(state.insertStatus ?? 200, state.insertBody ?? { id: "Ugx-novo" });
      }
      throw new Error(`fetch inesperado: ${method} ${u}`);
    },
  };
  return { deps, calls };
}

const job = () => buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: NOW.toISOString(), now: new Date(NOW.getTime() - 3_600_000) });

describe("#15227 runYouTubeCommentJob", () => {
  it("vídeo ainda agendado (privado) espera e comenta quando fica público; aviso é para FIXAR", async () => {
    const { deps, calls } = fakeDeps({ privacy: ["private", "private", "public"] });
    const r = await runYouTubeCommentJob(deps, CREDS, job());
    assert.equal(r.outcome, "posted");
    assert.equal(r.commentId, "Ugx-novo");
    assert.equal(r.attempts, 3);
    assert.equal(calls.filter((c) => c.startsWith("POST") && c.includes("commentThreads")).length, 1, "um insert só");
    // #15549: o sucesso vira pedido de fixação na fila do Neo; subject/body são o fallback.
    assert.equal(r.notice.channel, "pin");
    assert.deepEqual(r.notice.pin, { video_id: VIDEO, comment_id: "Ugx-novo", text: TEXT, source: "youtube-post-comment" });
    assert.match(r.notice.subject, /Fixar/);
    assert.match(r.notice.body, /Fixe à mão/);
    assert.match(r.notice.body, new RegExp(TEXT.replace(/[.?/]/g, "\\$&")));
  });

  it("comentário igual do próprio canal já no vídeo: não duplica (insert indeterminado da tentativa anterior)", async () => {
    const { deps, calls } = fakeDeps({ privacy: ["public"], existing: [{ id: "Ugx-outro", author: "UCoutro", text: TEXT }, { id: "Ugx-velho", author: CHANNEL, text: `${TEXT}\n` }] });
    const r = await runYouTubeCommentJob(deps, CREDS, job());
    assert.equal(r.outcome, "already");
    assert.equal(r.commentId, "Ugx-velho");
    assert.ok(!calls.some((c) => c.startsWith("POST") && c.includes("commentThreads")), calls.join("\n"));
    assert.equal(r.notice.channel, "pin");
    assert.equal(r.notice.pin?.comment_id, "Ugx-velho");
  });

  it("vídeo que nunca fica público: desiste no fim da janela de 1 h com aviso URGENTE", async () => {
    const { deps } = fakeDeps({ privacy: ["private"] });
    const r = await runYouTubeCommentJob(deps, CREDS, job());
    assert.equal(r.outcome, "failed");
    assert.match(r.reason!, /ainda não público/);
    assert.match(r.reason!, /janela/);
    assert.equal(r.attempts, YT_COMMENT_WINDOW_MS / YT_COMMENT_RETRY_INTERVAL_MS + 1, "uma tentativa a cada 5 min, do horário até o fim da janela");
    assert.equal(r.notice.channel, "urgente");
    assert.match(r.notice.subject, /NÃO saiu/);
    assert.match(r.notice.body, /Comente e fixe à mão/);
  });

  it("token sem youtube.force-ssl (403) é fatal na 1ª tentativa, sem esperar a janela", async () => {
    const { deps } = fakeDeps({ privacy: ["public"], insertStatus: 403, insertBody: { error: { message: "Request had insufficient authentication scopes.", errors: [{ reason: "insufficientPermissions" }] } } });
    const r = await runYouTubeCommentJob(deps, CREDS, job());
    assert.equal(r.outcome, "failed");
    assert.equal(r.attempts, 1);
    assert.match(r.reason!, /force-ssl/);
    assert.equal(r.notice.channel, "urgente");
  });

  it("5xx no insert tenta de novo; o canal de outro token é fatal", async () => {
    let inserts = 0;
    const { deps } = fakeDeps({ privacy: ["public"] });
    const base = deps.fetch;
    deps.fetch = async (u, i) => (String(u).includes("commentThreads") && i?.method === "POST" && inserts++ === 0 ? json(503, { error: "x" }) : base(u, i));
    const r = await runYouTubeCommentJob(deps, CREDS, job());
    assert.equal(r.outcome, "posted");
    assert.equal(r.attempts, 2);

    const other = fakeDeps({ privacy: ["public"] });
    const b2 = other.deps.fetch;
    other.deps.fetch = async (u, i) => (String(u).includes("/channels?") ? json(200, { items: [{ id: "UCoutro" }] }) : b2(u, i));
    const r2 = await runYouTubeCommentJob(other.deps, CREDS, job());
    assert.equal(r2.outcome, "failed");
    assert.equal(r2.attempts, 1);
    assert.match(r2.reason!, /não é do canal esperado/);
  });
});

describe("#15227 job e timer", () => {
  it("valida vídeo, texto e horário (com fuso, no futuro, até 30 dias)", () => {
    const ok = { videoId: VIDEO, text: TEXT, at: "2026-12-10T12:05:00-03:00", now: new Date("2026-12-10T12:00:00Z") };
    assert.equal(youtubeCommentInputError(ok), null);
    assert.match(youtubeCommentInputError({ ...ok, videoId: "curto" })!, /11 caracteres/);
    assert.match(youtubeCommentInputError({ ...ok, text: "  " })!, /vazio/);
    assert.match(youtubeCommentInputError({ ...ok, at: "2026-12-10 12:05" })!, /com fuso/);
    assert.match(youtubeCommentInputError({ ...ok, at: "2026-12-10T08:00:00-03:00" })!, /já passou/);
    assert.match(youtubeCommentInputError({ ...ok, at: "2027-02-10T12:05:00-03:00" })!, /30 dias/);
    assert.match(youtubeCommentInputError({ ...ok, text: "a".repeat(10_001) })!, /10000/);
  });

  it("job em UTC com janela de 1 h, relido pelo timer; inválido lança", () => {
    const j = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: "2026-12-10T12:05:00-03:00", now: NOW });
    assert.equal(j.at, "2026-12-10T15:05:00.000Z");
    assert.equal(j.deadline, "2026-12-10T16:05:00.000Z");
    assert.deepEqual(parseYouTubeCommentJob(JSON.stringify(j), "job.json"), j);
    assert.throws(() => parseYouTubeCommentJob(JSON.stringify({ ...j, video_id: "x" }), "job.json"), /video_id/);
    assert.throws(() => parseYouTubeCommentJob("{", "job.json"), /ilegível/);
  });

  it("systemd-run: OnCalendar em UTC explícito, unit e pasta com o vídeo e o horário, node + tsx no repo", () => {
    const j = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: "2026-12-10T12:05:00-03:00", now: NOW });
    assert.equal(systemdOnCalendarUtc(j.at), "2026-12-10 15:05:00 UTC");
    const name = youtubeCommentJobName(j);
    assert.equal(name, `yt-comment-${VIDEO}-20261210-150500Z`);
    const args = buildSystemdRunArgs({ job: j, jobDir: `/home/x/.local/state/diaria/yt-comment-jobs/${name}`, root: "/repo", nodePath: "/usr/bin/node" });
    assert.ok(args.includes("--user"));
    assert.ok(args.includes(`--unit=diaria-${name}`));
    assert.ok(args.includes("--on-calendar=2026-12-10 15:05:00 UTC"));
    assert.ok(args.includes("--working-directory=/repo"));
    const cmd = args.slice(args.indexOf("--") + 1);
    assert.deepEqual(cmd, ["/usr/bin/node", "--import", "tsx", "/repo/scripts/youtube-post-comment.ts", "--run", "--job", `/home/x/.local/state/diaria/yt-comment-jobs/${name}`]);
  });

  it("a limpeza só reconhece pasta de job (nunca apaga outra coisa)", () => {
    assert.equal(isYouTubeCommentJobDir(`/home/x/.local/state/diaria/yt-comment-jobs/yt-comment-${VIDEO}-20261210-150500Z`), true);
    assert.equal(isYouTubeCommentJobDir("/home/x/.local/state/diaria/yt-comment-jobs"), false);
    assert.equal(isYouTubeCommentJobDir("/home/x"), false);
  });

  it("findOwnComment: só do canal e com o mesmo texto", () => {
    const items = [{ id: "a", snippet: { topLevelComment: { snippet: { textOriginal: TEXT, authorChannelId: { value: "UCoutro" } } } } }];
    assert.equal(findOwnComment(items, CHANNEL, TEXT), null);
    assert.equal(findOwnComment([{ id: "b", snippet: { topLevelComment: { snippet: { textOriginal: "outro", authorChannelId: { value: CHANNEL } } } } }], CHANNEL, TEXT), null);
  });
});
