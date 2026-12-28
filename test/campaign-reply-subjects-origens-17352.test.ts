/**
 * #17352: respostas a envios que saíram pela conta Kit dos cursos e por lote no
 * Gmail caíam em `to_outside_dedicated`, porque a coleta de assuntos só lia a
 * conta Kit da diária.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectGmailBatchSubjects,
  collectKitCursosBroadcastSubjects,
} from "../scripts/lib/campaign-reply-subjects.ts";
import { filterSubscriberReplies } from "../scripts/filter-subscriber-replies.ts";

const NOW = new Date("2026-12-27T12:00:00Z");
const AULA = "Que tarefa você quer ver automatizada no Delegue ao Claude?";
const BOLSO = "O Manual de Bolso de dezembro chegou?";

// Formato das respostas: Gmail API v1 `users.messages.list` (`messages[].id`, `nextPageToken`) e
// `users.messages.get?format=metadata` (`payload.headers[]`).
// https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages
// Kit v4 `GET /broadcasts`: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
function gmailFake(subjects: string[]) {
  const seen: string[] = [];
  const fetchFn = async (url: string): Promise<Response> => {
    seen.push(url);
    const id = /messages\/(\d+)\?/.exec(url)?.[1];
    const body = id
      ? { payload: { headers: [{ name: "Subject", value: subjects[Number(id)] }] } }
      : { messages: subjects.map((_, i) => ({ id: String(i) })) };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchFn, seen };
}

test("respostas aos envios da conta dos cursos e do lote no Gmail entram em replies[]", async () => {
  const cursos = await collectKitCursosBroadcastSubjects({
    now: NOW,
    keyName: "CHAVE_FAKE",
    env: { CHAVE_FAKE: "x" },
    listFn: async () => ({ broadcasts: [{ subject: AULA, send_at: "2026-12-16T13:54:48Z", published_at: null, created_at: "2026-12-16T13:00:00Z" }] }),
  });
  const gmail = await collectGmailBatchSubjects({
    hasCredentials: true,
    fetchFn: gmailFake([BOLSO, BOLSO, BOLSO, `Re: ${BOLSO}`, "Assunto pessoal", "Assunto pessoal"]).fetchFn,
  });
  assert.deepEqual(gmail, { subjects: [BOLSO], skippedReason: null });

  const thread = (subject: string) => ({
    from: "Leitora Exemplo <leitora@example.com>",
    to: "pixel@diar.ia.br",
    subject,
    body: "Queria automatizar meus relatórios.",
  });
  const threads = [thread(`RE: ${AULA}`), thread(`Re: ${BOLSO}`), thread("Re: Assunto pessoal")];
  const { replies } = filterSubscriberReplies(threads, {
    campaignSubjects: [...cursos.subjects, ...gmail.subjects],
  });
  assert.deepEqual(replies.map((r) => r.subject), [`RE: ${AULA}`, `Re: ${BOLSO}`]);
});

test("cada origem falha sozinha, com motivo", async () => {
  assert.deepEqual(await collectKitCursosBroadcastSubjects({ keyName: "CHAVE_FAKE", env: {} }), {
    subjects: [],
    skippedReason: "CHAVE_FAKE não definida",
  });
  const semCred = await collectGmailBatchSubjects({ hasCredentials: false });
  assert.equal(semCred.skippedReason, "credenciais Google ausentes");
  const erro = await collectGmailBatchSubjects({
    hasCredentials: true,
    fetchFn: async () => new Response("", { status: 500 }),
  });
  assert.deepEqual(erro, { subjects: [], skippedReason: "falha na API do Gmail: HTTP 500" });
});

test("lista do Gmail truncada no teto de páginas é relatada", async () => {
  const fetchFn = async (url: string): Promise<Response> => {
    const body = /messages\/m\?/.test(url)
      ? { payload: { headers: [{ name: "Subject", value: BOLSO }] } }
      : { messages: [{ id: "m" }], nextPageToken: "mais" };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const r = await collectGmailBatchSubjects({ hasCredentials: true, fetchFn });
  assert.deepEqual(r.subjects, [BOLSO]);
  assert.match(r.skippedReason ?? "", /truncadas/);
});
