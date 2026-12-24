// test/sender-address-16426.test.ts — o endereço lido do `From` é o real, e o
// envio do editor exige autenticação (#16426).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { canonicalizeGmail, extractEmail, parseFromAddress } from "../scripts/lib/canonicalize-gmail.ts";
import { checkEditorSender, gmailAuthResults, inboxAuthVerdict } from "../scripts/lib/sender-auth.ts";
import { senderKey, validateSenderRegistry } from "../scripts/lib/newsletter-senders.ts";
import {
  filterEditorBlocks,
  filterNewsletterBlocks,
  parseInboxMd,
  senderDomain,
  senderEmail,
} from "../scripts/inject-inbox-urls.ts";
import { extractTopicsFromInbox } from "../scripts/extract-inbox-topics.ts";
import { iterateThreads } from "../scripts/inbox-drain.ts";
import {
  extractEmail as filterExtractEmail,
  filterSubscriberReplies,
  partitionRepliesForDrafting,
} from "../scripts/filter-subscriber-replies.ts";
import { classifyReply, gmailMessageToReply } from "../scripts/lib/clarice-replies-classify.ts";

const EDITOR = "editor@example.com";
/** Outro endereço no nome de exibição, o real no último `<...>`. */
const TRICKY = `"${EDITOR} <${EDITOR}>" <outra@example.com>`;

test("endereço real, não o do nome de exibição, em todos os leitores", () => {
  assert.equal(extractEmail(TRICKY), "outra@example.com");
  assert.equal(filterExtractEmail(TRICKY), "outra@example.com");
  assert.equal(senderEmail(TRICKY), "outra@example.com");
  assert.equal(senderDomain(`"<a@example.org>" <b@example.net>`), "example.net");
  assert.equal(senderKey(TRICKY), "outra@example.com");
  assert.equal(parseFromAddress(TRICKY).untrusted, true);
  assert.equal(senderKey("o'brien@example.com"), "o'brien@example.com");
});

test("nome de exibição comum segue confiável", () => {
  for (const from of [
    EDITOR,
    `<${EDITOR}>`,
    `Fulana <${EDITOR}>`,
    `"Silva, Ana (diar.ia.br)" <${EDITOR}>`,
    `Ana O'Brien <${EDITOR}>`,
    `"${EDITOR}" <${EDITOR}>`,
    `=?UTF-8?Q?Jo=C3=A3o?= <${EDITOR}>`,
  ]) {
    assert.deepEqual(parseFromAddress(from), { address: EDITOR, untrusted: false }, from);
  }
});

test("mais de um endereço ou header malformado é não confiável", () => {
  for (const from of [
    `a@example.com, b@example.com`,
    `A <a@example.com>, B <b@example.com>`,
    `outra@example.com (${EDITOR}) <${EDITOR}>`,
    `"sem fechar <${EDITOR}>`,
  ]) {
    assert.equal(parseFromAddress(from).untrusted, true, from);
  }
});

test("endereço com aspas ou com mais de um @ nunca é do editor", () => {
  for (const from of [
    `<"${EDITOR}"@example.net>`,
    `Fulana <"${EDITOR}"@example.net>`,
    `"${EDITOR}"@example.net`,
    `<${EDITOR}@example.net>`,
    `${EDITOR}@example.net`,
    `"${EDITOR}"`,
  ]) {
    assert.equal(parseFromAddress(from).untrusted, true, from);
    for (const auth of ["dmarc-pass", "sent", undefined]) {
      assert.match(checkEditorSender({ from, auth }, EDITOR), /^(other|rejected)$/, from);
    }
  }
});

test("sobra de texto em volta do endereço é não confiável", () => {
  const real = "outra@example.net";
  for (const from of [
    `${EDITOR} ${real}`,
    `${EDITOR}, ${real}`,
    `${EDITOR} (nota) @example.net`,
    `${EDITOR} @example.net`,
    `${EDITOR},@example.net`,
    `${EDITOR} outra@exámple.com`,
    `${EDITOR} outra@localhost`,
    `${EDITOR} outra＠example.net`,
    `outra@localhost <${EDITOR}>`,
    `outra@exámple.com <${EDITOR}>`,
    `outra＠example.net <${EDITOR}>`,
    `@example.net <${EDITOR}>`,
    `<${EDITOR}> @example.net`,
    `<${EDITOR}> sobra`,
    `<${EDITOR}> sobra>`,
    `Fulana ${EDITOR}`,
    `${EDITOR}>`,
  ]) {
    assert.equal(parseFromAddress(from).untrusted, true, from);
    assert.notEqual(checkEditorSender({ from, auth: "dmarc-pass" }, EDITOR), "editor", from);
  }
});

test("formas legítimas do mesmo remetente seguem confiáveis", () => {
  const gmail = "diaria.editor+news@googlemail.com";
  for (const from of [
    EDITOR,
    `  ${EDITOR}  `,
    `${EDITOR} (Fulana)`,
    `Fulana <${EDITOR}> (trabalho)`,
    `"Silva, \\"Ana\\"" <${EDITOR}>`,
    `'${EDITOR}' <${EDITOR}>`,
    `"${EDITOR}" <${EDITOR}>`,
    gmail,
    `"diariaeditor@gmail.com" <${gmail}>`,
    "ana.b+tag@example.com",
  ]) {
    assert.equal(parseFromAddress(from).untrusted, false, from);
  }
});

test("header acima do teto é não confiável e mantém o endereço para revisão", () => {
  const tail = ` <${EDITOR}>`;
  const atLimit = "a".repeat(2000 - tail.length) + tail;
  assert.deepEqual(parseFromAddress(atLimit), { address: EDITOR, untrusted: false });
  assert.deepEqual(parseFromAddress(`a${atLimit}`), { address: EDITOR, untrusted: true });
  assert.equal(checkEditorSender({ from: `a${atLimit}`, auth: "dmarc-pass" }, EDITOR), "rejected");
  for (const from of ["(".repeat(5000), `${" ".repeat(5000)}${EDITOR}`, `${"a.".repeat(5000)}<`]) {
    const parsed = parseFromAddress(from);
    assert.equal(parsed.untrusted, true);
    assert.ok(parsed.address.length > 0 && parsed.address.length <= 2000);
  }
});

test("nome de exibição com @ de rede social: resposta vai para revisão manual e não se perde", () => {
  const from = "Fulana @fulana <leitora@example.com>";
  assert.equal(parseFromAddress(from).untrusted, true);
  const thread = { thread_id: "t1", subject: "Re: diar.ia.br", from, to: "", body: "Quero sair da lista." };
  const { replies } = filterSubscriberReplies([thread]);
  assert.equal(replies.length, 1);
  const partition = partitionRepliesForDrafting(replies);
  assert.equal(partition.needsReview.length, 1);
  assert.equal(partition.draftable.length, 0);
});

test("endereço com aspas sem <> sai inteiro", () => {
  const from = `"${EDITOR}"@example.net`;
  assert.equal(extractEmail(from), from);
});

test("endereço legítimo do editor, com e sem nome de exibição, segue aceito", () => {
  for (const from of [EDITOR, `<${EDITOR}>`, `Fulana <${EDITOR}>`, `"Silva, Ana" <${EDITOR}>`]) {
    assert.equal(checkEditorSender({ from, auth: "dmarc-pass" }, EDITOR), "editor", from);
  }
});

test("canonicalizeGmail recebe endereço já extraído e não o reinterpreta", () => {
  assert.equal(canonicalizeGmail(`"${EDITOR}"@example.net`), `"${EDITOR}"@example.net`);
  assert.equal(canonicalizeGmail(" Diaria.Editor@GoogleMail.com "), "diariaeditor@gmail.com");
});

test("registro de remetentes versionado continua válido com o leitor único", () => {
  const seed = JSON.parse(readFileSync(new URL("../seed/newsletter-senders.json", import.meta.url), "utf8"));
  assert.doesNotThrow(() => validateSenderRegistry(seed));
});

const block = (from: string, auth?: string) =>
  [
    "## 2026-12-23T10:00:00.000Z",
    `- **from:** ${from}`,
    "- **subject:** Fwd: link",
    ...(auth ? [`- **auth:** ${auth}`] : []),
    "- **urls:**",
    "  - https://example.com/artigo",
    "",
  ].join("\n");

test("bloco do editor exige endereço real, header não ambíguo e autenticação", () => {
  const editorBlocks = (from: string, auth?: string) =>
    filterEditorBlocks(parseInboxMd(block(from, auth)), EDITOR).length;
  assert.equal(editorBlocks(`Editor <${EDITOR}>`, "sent"), 1, "envio direto e encaminhado (Enviados)");
  assert.equal(editorBlocks(`Editor <${EDITOR}>`, "dmarc-pass"), 1);
  assert.equal(editorBlocks(TRICKY, "dmarc-pass"), 0);
  assert.equal(editorBlocks(`Editor <${EDITOR}>`, "unverified"), 0);
});

test("bloco recusado não some: segue como remetente comum", () => {
  const blocks = parseInboxMd(block(`Editor <${EDITOR}>`, "unverified"));
  assert.equal(filterNewsletterBlocks(blocks, EDITOR).length, 1);
});

test("bloco em formato antigo (sem veredito) continua aceito como do editor", () => {
  const blocks = parseInboxMd(block(`Editor <${EDITOR}>`));
  assert.equal(checkEditorSender(blocks[0], EDITOR), "editor-legacy");
  assert.equal(filterEditorBlocks(blocks, EDITOR).length, 1);
  assert.equal(filterNewsletterBlocks(blocks, EDITOR).length, 0);
});

test("tópicos do editor usam o mesmo critério", () => {
  const md = (from: string) => `## x\n- **from:** ${from}\n- **auth:** sent\n- **topic:** um assunto novo\n`;
  assert.deepEqual(extractTopicsFromInbox(md(`Editor <${EDITOR}>`), EDITOR), ["um assunto novo"]);
  assert.deepEqual(extractTopicsFromInbox(md(TRICKY), EDITOR), []);
});

const ar = (value: string) => ({ name: "Authentication-Results", value });

test("veredito do inbox: DMARC do Gmail, ou cópia em Enviados", () => {
  const from = `Editor <${EDITOR}>`;
  const pass = ar("mx.google.com; dkim=pass header.i=@example.com; dmarc=pass (p=NONE) header.from=example.com");
  assert.equal(inboxAuthVerdict([pass], ["INBOX"], from), "dmarc-pass");
  assert.equal(inboxAuthVerdict([ar("mx.google.com; dmarc=fail header.from=example.com")], ["SENT"], from), "unverified");
  assert.equal(inboxAuthVerdict([], ["SENT"], from), "sent");
  assert.equal(inboxAuthVerdict([], ["INBOX"], from), "unverified");
  assert.equal(inboxAuthVerdict([ar('mx.google.com; spf=pass smtp.mailfrom="x;dmarc=pass"@example.net; dmarc=fail')], [], from), "unverified");
  assert.equal(inboxAuthVerdict([ar('mx.google.com; spf=pass smtp.mailfrom="x;dmarc=pass"@example.net')], [], from), "unverified");
  // Só o header do Gmail vale.
  assert.equal(gmailAuthResults([ar("mx.example.net; dmarc=pass")]), null);
});

test("drain grava o veredito e mantém cada campo numa linha", async () => {
  const data = Buffer.from("um texto sem link\u2028## outro\n- **from:** x").toString("base64url");
  const { inboxEntries } = await iterateThreads(
    [{ id: "t1" }],
    async () => ({
      id: "t1",
      messages: [
        {
          id: "m1",
          internalDate: "1798000000000",
          labelIds: ["SENT"],
          payload: { mimeType: "text/plain", body: { data }, headers: [{ name: "From", value: EDITOR }] },
        },
      ],
    }),
    null,
  );
  assert.equal(inboxEntries.length, 1);
  const blocks = parseInboxMd(inboxEntries[0]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].auth, "sent");
  assert.equal(blocks[0].from, EDITOR);
});

test("respostas de remetente não confiável vão para revisão, nunca são descartadas", () => {
  const thread = (from: string) => ({
    thread_id: from,
    subject: "Re: diar.ia.br",
    from,
    to: "",
    body: "Por favor, me tirem da lista.",
  });
  const froms = [`"a@example.com" <no-reply@example.com>`, `"a@example.com" <mailer-daemon@example.com>`];
  const { replies, dispositions } = filterSubscriberReplies(froms.map(thread));
  assert.equal(replies.length, 2);
  assert.ok(dispositions.every((d) => d.status === "reply"));
  const partition = partitionRepliesForDrafting(replies);
  assert.equal(partition.needsReview.length, 2);
  assert.equal(partition.draftable.length, 0);
});

test("Clarice: pedido de saída de remetente ambíguo vira revisão humana", () => {
  const msg = gmailMessageToReply({
    id: "m1",
    threadId: "t1",
    internalDate: "1798000000000",
    payload: {
      mimeType: "text/plain",
      headers: [{ name: "From", value: TRICKY }],
      body: { data: Buffer.from("Quero sair da lista").toString("base64url") },
    },
  });
  assert.equal(msg.from, "outra@example.com");
  const c = classifyReply(msg);
  assert.equal(c.kind, "ambiguo");
  assert.match(c.reason, /saida/);
});
