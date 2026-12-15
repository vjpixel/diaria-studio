/**
 * test/linkedin-video-hashtag-numerica-15648.test.ts (#15648)
 *
 * Os vídeos da série "IA em 1 minuto" (#1, #2, #3) saíram no perfil LinkedIn
 * do editor com a marcação do little text crua: `IA em 1 minuto
 * {hashtag|\#|1}`, `Siga a @[diar.ia.br](urn:li:organization:…)`,
 * `{hashtag|\#|IA}`. O caminho é a Posts API (`POST /rest/posts`, não
 * ugcPosts): `postVideoToPersonalProfile` → `postToPersonalProfile` →
 * `toLittleText`. Os episódios sem `#N` no texto (nível, respostas) saíram
 * limpos; o `#N` virava template de hashtag só de dígitos, que o LinkedIn não
 * aceita como hashtag. Nenhum teste toca a rede: a LinkedIn é um `fetch` falso.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildShortSocialText, diariaFollowLine } from "../scripts/lib/diaria/short-video.ts";
import { LINKEDIN_POSTS_URL, toLittleText } from "../scripts/lib/linkedin-personal.ts";
import { LINKEDIN_VIDEOS_FINALIZE_URL, LINKEDIN_VIDEOS_INIT_URL, postVideoToPersonalProfile } from "../scripts/lib/linkedin-video.ts";

const CREDS = { accessToken: "tok", personUrn: "urn:li:person:abc", expiresAt: null };

function fakeLinkedIn() {
  const posts: any[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    if (url === LINKEDIN_VIDEOS_INIT_URL) {
      return Response.json({ value: { video: "urn:li:video:V1", uploadToken: "", uploadInstructions: [{ uploadUrl: "https://up.example/p1", firstByte: 0, lastByte: 9 }] } });
    }
    if (url.startsWith("https://up.example/")) return new Response(null, { status: 200, headers: { etag: "etag-p1" } });
    if (url === LINKEDIN_VIDEOS_FINALIZE_URL) return new Response(null, { status: 200 });
    if (url.startsWith("https://api.linkedin.com/rest/videos/")) return Response.json({ status: "AVAILABLE" });
    if (url === LINKEDIN_POSTS_URL) {
      posts.push(body);
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:ugcPost:1" } });
    }
    throw new Error(`URL inesperada ${url}`);
  };
  return { posts, deps: { fetchFn, sleep: async () => {}, log: () => {}, now: () => new Date("2026-12-15T15:00:00Z") } };
}

describe("#15648 legenda do vídeo do perfil LinkedIn com #N da série", () => {
  it("a legenda padrão da série (título com #1, #IA e menção à página) sai pela Posts API sem template de hashtag numérica", async () => {
    const text = buildShortSocialText({
      platform: "linkedin",
      d1: { title: "O que é uma skill? IA em 1 minuto #1", body: "Um arquivo de texto com instruções. Você escreve uma vez." },
      follow: diariaFollowLine("linkedin_profile"),
    });
    const li = fakeLinkedIn();
    const r = await postVideoToPersonalProfile({ deps: li.deps, creds: CREDS, apiVersion: "202608", text, title: "O que é uma skill?", bytes: new Uint8Array(10) });
    assert.equal(r.ok, true);
    assert.equal(li.posts.length, 1);
    const commentary: string = li.posts[0].commentary;
    // O bug: `#1` virava `{hashtag|\#|1}` e o post inteiro aparecia cru.
    assert.ok(!commentary.includes("{hashtag|\\#|1}"), commentary);
    assert.match(commentary, /IA em 1 minuto \\#1/);
    // O resto segue no formato que a Posts API torna clicável.
    assert.ok(commentary.includes("{hashtag|\\#|IA}"), commentary);
    assert.ok(commentary.includes("@[diar.ia.br](urn:li:organization:110742958)"), commentary);
  });

  it("toLittleText: tag só de dígitos (ou dígitos e _) fica escapada; com letra continua template", () => {
    assert.equal(toLittleText("IA em 1 minuto #2: o que é um prompt?"), "IA em 1 minuto \\#2: o que é um prompt?");
    assert.equal(toLittleText("#2026 e #1_2"), "\\#2026 e \\#1\\_2");
    assert.equal(toLittleText("#IAem1Minuto #GPT5"), "{hashtag|\\#|IAem1Minuto} {hashtag|\\#|GPT5}");
  });
});
