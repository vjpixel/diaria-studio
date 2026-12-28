/**
 * #16663: resposta pelo alias. Tudo contra um Gmail falso em memória; nenhum
 * teste toca conta real. Formato das respostas conforme
 * developers.google.com/workspace/gmail/api/reference/rest/v1 (users.messages:
 * id/threadId/labelIds/payload/internalDate; users.drafts: id + message;
 * users.settings.sendAs: sendAsEmail/displayName/isPrimary/verificationStatus;
 * guides/drafts: drafts.send apaga o rascunho e cria mensagem SENT com id novo;
 * users.drafts/list: o `message` de cada item traz só `id` e `threadId`).
 * O `threads.get` falso NÃO devolve rascunhos: o código não pode depender disso.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addresses,
  buildPlan,
  buildReplyMime,
  decodeWords,
  encodeHeaderText,
  GmailReplyError,
  replyInThread,
  type GmailMessage,
  type GmailPart,
  textToHtml,
  type ReplyOptions,
} from "../scripts/lib/gmail-reply.ts";
import { main } from "../scripts/gmail-reply.ts";

const ALIAS = "alias@example.com";
const PRIMARY = "dono@example.com";
const BODY = "Oi, tudo certo!\n\nO link é https://example.com/a.";

const b64url = (s: string) => Buffer.from(s).toString("base64url");

/** Lê o MIME gerado aqui e devolve o payload no formato `format=full`. */
function parseMime(raw: string): GmailPart {
  const text = Buffer.from(raw, "base64url").toString("utf-8");
  const cut = text.indexOf("\r\n\r\n");
  const headers = text
    .slice(0, cut)
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")
    .map((l) => ({ name: l.slice(0, l.indexOf(":")), value: l.slice(l.indexOf(":") + 2) }));
  const boundary = text.match(/boundary="([^"]+)"/)![1];
  const parts = text
    .slice(cut)
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((p) => ({
      mimeType: p.match(/Content-Type: ([^;]+)/)![1],
      body: { data: b64url(Buffer.from(p.split("\r\n\r\n")[1], "base64").toString("utf-8")) },
    }));
  return { mimeType: "multipart/alternative", headers, parts };
}

function incoming(extra: Record<string, string> = {}): GmailMessage {
  const headers = {
    From: '"Leitora, Teste" <leitora@example.com>',
    Subject: "Dúvida sobre a edição",
    "Message-ID": "<orig@example.com>",
    References: "<antes@example.com>",
    ...extra,
  };
  return {
    id: "m1",
    threadId: "t1",
    labelIds: ["INBOX"],
    internalDate: "1800000000000",
    payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
  };
}

interface FakeOptions {
  /** Gmail trocando o From por o endereço principal (alias não aceito). */
  rewriteFrom?: boolean;
  /** drafts.send falha; `delivered` diz se a mensagem saiu mesmo assim. */
  sendFails?: { delivered: boolean };
  duplicate?: boolean;
  /** Gmail trocando o From só no envio, com o rascunho certo. */
  rewriteFromOnSend?: boolean;
  /** A leitura do remetente, depois de achar o enviado, falha. */
  sentReadFails?: boolean;
  deleteFails?: boolean;
  original?: GmailMessage;
}

function fakeGmail(opts: FakeOptions = {}) {
  const messages: GmailMessage[] = [opts.original ?? incoming()];
  const drafts = new Map<string, string>(); // draftId -> messageId
  const calls: string[] = [];
  let seq = 0;
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  const fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace("/gmail/v1/users/me", "");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const byId = (id: string) => messages.find((m) => m.id === id)!;
    if (path === "/settings/sendAs")
      return json({
        sendAs: [
          { sendAsEmail: PRIMARY, isPrimary: true },
          { sendAsEmail: ALIAS, displayName: "Pixel", verificationStatus: "accepted" },
          { sendAsEmail: "pendente@example.com", verificationStatus: "pending" },
        ],
      });
    if (path === "/threads/t1") return json({ id: "t1", messages: messages.filter((m) => !m.labelIds?.includes("DRAFT")) });
    if (path === "/messages") return json({ messages: messages.filter((m) => m.labelIds?.includes("SENT")) });
    if (method === "GET" && path.startsWith("/messages/") && path !== "/messages/m1") {
      if (opts.sentReadFails) return new Response("backend error", { status: 503 });
    }
    if (method === "GET" && path.startsWith("/messages/")) return json(byId(path.split("/")[2]));
    if (method === "POST" && path === "/drafts") {
      const { message } = JSON.parse(init!.body as string);
      const payload = parseMime(message.raw);
      if (opts.rewriteFrom) payload.headers!.find((h) => h.name === "From")!.value = `Dono <${PRIMARY}>`;
      const m = { id: `d-m${++seq}`, threadId: message.threadId, labelIds: ["DRAFT"], payload };
      messages.push(m);
      drafts.set(`r${seq}`, m.id);
      return json({ id: `r${seq}`, message: { id: m.id, threadId: m.threadId } });
    }
    if (method === "POST" && path === "/drafts/send") {
      const { id } = JSON.parse(init!.body as string);
      const deliver = !opts.sendFails || opts.sendFails.delivered;
      const sent = { ...byId(drafts.get(id)!), id: `s${++seq}`, labelIds: ["SENT"] };
      if (opts.rewriteFromOnSend) {
        const headers = sent.payload!.headers!.map((h) => (h.name === "From" ? { ...h, value: `Dono <${PRIMARY}>` } : h));
        sent.payload = { ...sent.payload, headers };
      }
      if (deliver) {
        messages.splice(messages.findIndex((m) => m.id === drafts.get(id)), 1, sent);
        drafts.delete(id);
        if (opts.duplicate) messages.push({ ...sent, id: `s${++seq}` });
      }
      return opts.sendFails ? new Response("backend error", { status: 503 }) : json(sent);
    }
    if (path === "/drafts") return json({ drafts: [...drafts].map(([id, mid]) => ({ id, message: { id: mid, threadId: byId(mid).threadId } })) });
    const draftId = path.split("/")[2];
    if (method === "DELETE") {
      if (opts.deleteFails) return new Response("backend error", { status: 503 });
      messages.splice(messages.findIndex((m) => m.id === drafts.get(draftId)), 1);
      drafts.delete(draftId);
      return new Response(null, { status: 204 });
    }
    return json({ id: draftId, message: byId(drafts.get(draftId)!) });
  };
  const sends = () => calls.filter((c) => c === "POST /drafts/send").length;
  return { deps: { fetch, sleep: async () => {} }, messages, drafts, calls, sends };
}

const options = (extra: Partial<ReplyOptions> = {}): ReplyOptions => ({
  messageId: "m1",
  body: BODY,
  from: ALIAS,
  send: false,
  ...extra,
});

test("From, To, assunto e encadeamento da resposta", () => {
  const plan = buildPlan(incoming(), { email: ALIAS, name: "Pixel" }, [ALIAS], BODY);
  const mime = buildReplyMime(plan);
  assert.match(mime, /^From: Pixel <alias@example\.com>\r$/m);
  assert.match(mime, /^To: leitora@example\.com\r$/m);
  assert.match(mime, /^In-Reply-To: <orig@example\.com>\r$/m);
  assert.match(mime, /^References: <antes@example\.com>\r\n <orig@example\.com>\r$/m);
  assert.equal(plan.threadId, "t1");
  assert.equal(plan.subject, "Re: Dúvida sobre a edição");
});

test("Reply-To vence o From; assunto com Re: não ganha outro", () => {
  const plan = buildPlan(
    incoming({ "Reply-To": "outra@example.com", Subject: "RE: oi" }),
    { email: ALIAS, name: "" },
    [ALIAS],
    BODY,
  );
  assert.deepEqual(plan.to, ["outra@example.com"]);
  assert.equal(plan.subject, "RE: oi");
});

test("recusa mensagem sem Message-ID, do próprio dono ou corpo vazio", () => {
  const from = { email: ALIAS, name: "" };
  assert.throws(() => buildPlan(incoming({ "Message-ID": "" }), from, [ALIAS], BODY), GmailReplyError);
  assert.throws(() => buildPlan(incoming({ From: ALIAS }), from, [ALIAS], BODY), GmailReplyError);
  assert.throws(() => buildPlan(incoming(), from, [ALIAS], "  \n"), GmailReplyError);
});

test("cabeçalhos: endereços com vírgula no nome e encoded-words longas", () => {
  assert.deepEqual(addresses('"A, B" <a@example.com>, c@example.com'), ["a@example.com", "c@example.com"]);
  const long = "Re: " + "ação ".repeat(30);
  const encoded = encodeHeaderText(long);
  assert.ok(encoded.split("\r\n ").every((w) => w.length <= 75));
  assert.equal(decodeWords(encoded.replace(/\r\n /g, " ")), long);
});

test("URL entre <> ou aspas não leva a pontuação para o href (#16896)", () => {
  for (const [open, close] of [["<", ">"], ['"', '"'], ["'", "'"], ["“", "”"], ["«", "»"]]) {
    const html = textToHtml(`veja ${open}https://a.com/x${close} hoje`);
    assert.ok(html.includes('<a href="https://a.com/x">https://a.com/x</a>'), html);
  }
  assert.ok(textToHtml("<https://a.com/x>").includes("&lt;<a "));
  assert.ok(textToHtml("https://a.com/?a=1&b=2").includes('href="https://a.com/?a=1&amp;b=2"'));
  assert.ok(textToHtml("https://a.com/O'Brien").includes(`href="https://a.com/O'Brien"`));
});

test("mais de um destinatário é recusado (#16896)", () => {
  const from = { email: ALIAS, name: "" };
  for (const value of ["a@example.com, b@example.com", "Ana @ Acme, Inc <ana@example.com>"])
    assert.throws(() => buildPlan(incoming({ "Reply-To": value }), from, [ALIAS], BODY), /mais de um destinatário/);
  const plan = buildPlan(incoming({ From: "Silva, Ana <ana@example.com>" }), from, [ALIAS], BODY);
  assert.deepEqual(plan.to, ["ana@example.com"]);
});

test("remetente do enviado diferente do alias é erro com envio feito (#16896)", async () => {
  const g = fakeGmail({ rewriteFromOnSend: true });
  await assert.rejects(
    draftAndSend(g),
    (e: GmailReplyError) => e.maybeSent && /com o remetente dono@example\.com/.test(e.message),
  );
  assert.equal(g.sends(), 1);
});

test("falha ao reler o enviado não vira sucesso (#16896)", async () => {
  const g = fakeGmail({ sentReadFails: true });
  await assert.rejects(
    draftAndSend(g),
    (e: GmailReplyError) => e.maybeSent && /não consegui conferir o remetente/.test(e.message),
  );
});

test("padrão: cria rascunho pelo alias e não envia; repetir não duplica", async () => {
  const g = fakeGmail();
  const first = await replyInThread(options(), g.deps);
  assert.equal(first.status, "draft-created");
  const again = await replyInThread(options(), g.deps);
  assert.equal(again.status, "draft-exists");
  assert.equal(again.draftId, first.draftId);
  assert.equal(g.drafts.size, 1);
  assert.equal(g.sends(), 0);
});

const draftAndSend = async (g: ReturnType<typeof fakeGmail>) => {
  const { draftId } = await replyInThread(options(), g.deps);
  return replyInThread(options({ send: true, draftId }), g.deps);
};

test("--send envia o rascunho revisado uma vez; rodar de novo é recusado", async () => {
  const g = fakeGmail();
  const { draftId } = await replyInThread(options(), g.deps);
  const result = await replyInThread(options({ send: true, draftId }), g.deps);
  assert.equal(result.status, "sent");
  assert.equal(g.sends(), 1);
  assert.equal(g.drafts.size, 0);
  await assert.rejects(replyInThread(options({ send: true, draftId }), g.deps), /já foi respondida/);
  assert.equal(g.sends(), 1);
});

test("--send nunca cria rascunho: sem id, id errado ou sem rascunho é recusa", async () => {
  const g = fakeGmail();
  await assert.rejects(replyInThread(options({ send: true }), g.deps), /exige o id/);
  await assert.rejects(replyInThread(options({ send: true, draftId: "r9" }), g.deps), /não há rascunho/);
  assert.equal(g.drafts.size, 0);
  await replyInThread(options(), g.deps);
  await assert.rejects(replyInThread(options({ send: true, draftId: "r9" }), g.deps), /há r1/);
  assert.equal(g.sends(), 0);
});

test("mais de um rascunho na conversa: recusa criar e enviar", async () => {
  const g = fakeGmail();
  const { draftId } = await replyInThread(options(), g.deps);
  g.messages.push({ ...g.messages.find((m) => m.labelIds?.includes("DRAFT"))!, id: "outro" });
  g.drafts.set("r2", "outro");
  await assert.rejects(replyInThread(options(), g.deps), /mais de um rascunho/);
  await assert.rejects(replyInThread(options({ send: true, draftId }), g.deps), /mais de um rascunho/);
  assert.equal(g.drafts.size, 2);
  assert.equal(g.sends(), 0);
});

test("DELETE que falha preserva as divergências e o id do rascunho", async () => {
  const g = fakeGmail({ rewriteFrom: true, deleteFails: true });
  await assert.rejects(replyInThread(options(), g.deps), /remetente é dono@example\.com.*Apague o rascunho r1/);
  assert.equal(g.sends(), 0);
});

test("remetente trocado no rascunho relido: apaga o criado e não envia", async () => {
  const g = fakeGmail({ rewriteFrom: true });
  await assert.rejects(replyInThread(options(), g.deps), /remetente é dono@example\.com/);
  assert.equal(g.sends(), 0);
  assert.equal(g.drafts.size, 0);
});

test("rascunho alheio que não bate: recusa sem apagar nem enviar", async () => {
  const g = fakeGmail();
  await replyInThread(options(), g.deps);
  await assert.rejects(replyInThread(options({ send: true, draftId: "r1", body: "outro texto" }), g.deps), /não bate/);
  assert.equal(g.drafts.size, 1);
  assert.equal(g.sends(), 0);
});

test("alias não verificado é recusado antes de criar", async () => {
  const g = fakeGmail();
  await assert.rejects(replyInThread(options({ from: "pendente@example.com" }), g.deps), /não é remetente verificado/);
  assert.deepEqual(g.calls, ["GET /settings/sendAs"]);
});

test("envio que falha mas saiu conta como enviado; que não saiu fica incerto", async () => {
  const delivered = fakeGmail({ sendFails: { delivered: true } });
  assert.equal((await draftAndSend(delivered)).status, "sent");
  const lost = fakeGmail({ sendFails: { delivered: false } });
  await assert.rejects(draftAndSend(lost), (e: GmailReplyError) => e.maybeSent);
  assert.equal(lost.sends(), 1);
});

test("duas cópias nos Enviados é erro", async () => {
  const g = fakeGmail({ duplicate: true });
  await assert.rejects(draftAndSend(g), /mais de uma vez/);
});

test("CLI: sem --send não envia; flag parecida é erro de uso", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "gmail-reply-")), "r.txt");
  writeFileSync(file, BODY);
  const args = ["--message-id", "m1", "--body-file", file, "--from", ALIAS];
  const g = fakeGmail();
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    assert.equal(await main([...args, "--sent"], g.deps), 2);
    assert.equal(await main([...args, "--send=true"], g.deps), 2);
    assert.equal(await main(args.slice(2), g.deps), 2);
    assert.equal(await main([...args, "--send"], g.deps), 2);
    assert.equal(await main([...args, "--draft-id", "r1"], g.deps), 2);
    assert.equal(g.calls.length, 0);
    assert.equal(await main(args, g.deps), 0);
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.equal(g.drafts.size, 1);
  assert.equal(g.sends(), 0);
});
