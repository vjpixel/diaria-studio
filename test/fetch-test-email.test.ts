/**
 * test/fetch-test-email.test.ts (#9886)
 *
 * O §5f passo 0 do Stage 5 passou a buscar o e-mail de teste por
 * `scripts/fetch-test-email.ts` (Gmail REST, sem MCP) em vez de o top-level
 * chamar `get_thread` e gravar ~100 KB de HTML com Write. Cobre: queries por
 * ESP, escolha da parte HTML, parte entregue como anexo, timeout, falha de API
 * vira `gmail_api_unavailable` (nunca exceção) e o resumo não carrega o corpo.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  buildTestEmailQueries,
  EXIT_BY_STATUS,
  fetchTestEmail,
  findBodyPart,
  initialWaitMs,
  isKitUiTestUnmarked,
  kitTestHints,
  parseSentAfter,
  pickLatestMessage,
  SENT_AFTER_SKEW_MS,
  type FetchDeps,
} from "../scripts/fetch-test-email.ts";
import { makeEditionDir } from "./_helpers/make-edition-dir.ts";
import { isKitReviewReason } from "../scripts/lib/kit-review-record.ts";

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

function thread(html: string, opts: { asAttachment?: boolean; sizeEstimate?: number } = {}) {
  return {
    id: "t1",
    messages: [
      {
        id: "m-old",
        internalDate: "1000",
        payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: "velho" }], body: { data: b64url("x") } },
      },
      {
        id: "m1",
        internalDate: String(Date.UTC(2026, 9, 8, 22, 0)),
        sizeEstimate: opts.sizeEstimate ?? 50_000,
        payload: {
          mimeType: "multipart/alternative",
          headers: [{ name: "Subject", value: "[teste] Título da edição" }],
          parts: [
            { mimeType: "text/plain", body: { data: b64url("versão texto") } },
            opts.asAttachment
              ? { mimeType: "text/html", body: { attachmentId: "att1", size: Buffer.byteLength(html) } }
              : { mimeType: "text/html", body: { data: b64url(html), size: Buffer.byteLength(html) } },
          ],
        },
      },
    ],
  };
}

function deps(routes: Record<string, unknown>, calls: string[] = []): FetchDeps {
  let t = 0;
  return {
    gmailGet: async (path) => {
      calls.push(path);
      for (const [prefix, value] of Object.entries(routes)) {
        if (path.startsWith(prefix)) {
          if (value instanceof Error) throw value;
          return typeof value === "function" ? (value as (p: string) => unknown)(path) : value;
        }
      }
      throw new Error(`rota não mockada: ${path}`);
    },
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  };
}

describe("buildTestEmailQueries (#9886)", () => {
  it("Kit e Beehiiv usam o prefixo/remetente do test-send, com fallback sem prefixo", () => {
    assert.deepEqual(buildTestEmailQueries("kit", 'O "agente" voltou'), [
      'subject:"[teste] O agente voltou" from:news.diar.ia.br newer_than:1d',
      'subject:"O agente voltou" from:news.diar.ia.br newer_than:1d',
    ]);
    assert.match(buildTestEmailQueries("beehiiv", "X")[0], /^subject:"\[TEST\] X" from:beehiiv\.com/);
  });
});

describe("findBodyPart (#9886)", () => {
  it("prefere text/html e ignora anexo com filename", () => {
    const p = findBodyPart({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/html", filename: "anexo.html", body: { data: "zz" } },
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", body: { data: "aa" } },
          { mimeType: "text/html", body: { data: "bb" } },
        ] },
      ],
    });
    assert.equal(p?.mimeType, "text/html");
    assert.equal(p?.data, "bb");
  });
});

describe("fetchTestEmail (#9886)", () => {
  it("achou: grava o corpo HTML + lint de tamanho e o resumo não carrega o corpo", async () => {
    const dir = makeEditionDir("fetch-test-email-");
    try {
      writeFileSync(resolve(dir, "_internal", "newsletter-final-kit.html"), "<p>local</p>");
      const html = "<html><body>" + "x".repeat(2000) + "</body></html>";
      const calls: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Título da edição" },
        deps({ "threads?": { threads: [{ id: "t1" }] }, "threads/t1": thread(html) }, calls),
      );
      assert.equal(s.status, "found");
      assert.equal(EXIT_BY_STATUS[s.status], 0);
      assert.equal(s.email_subject, "[teste] Título da edição");
      assert.equal(s.message_id, "m1", "usa a mensagem mais recente da thread");
      assert.equal(s.body_mime, "text/html");
      assert.equal(readFileSync(s.email_file!, "utf8"), html);
      assert.equal(s.lint_size?.delivered_source, "gmail_html_part");
      assert.equal(s.lint_size?.delivered_bytes, Buffer.byteLength(html));
      const lint = JSON.parse(readFileSync(s.lint_size_file!, "utf8"));
      assert.equal(lint.local_html_bytes, Buffer.byteLength("<p>local</p>"));
      assert.ok(!JSON.stringify(s).includes("x".repeat(200)), "o corpo nunca vai pro resumo");
      assert.match(decodeURIComponent(calls[0]), /\[teste\]/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("parte HTML entregue como anexo é buscada em messages/{id}/attachments", async () => {
    const dir = makeEditionDir("fetch-test-email-");
    try {
      const html = "<p>grande</p>";
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T" },
        deps({
          "threads?": { threads: [{ id: "t1" }] },
          "threads/t1": thread(html, { asAttachment: true }),
          "messages/m1/attachments/att1": { data: b64url(html) },
        }),
      );
      assert.equal(s.status, "found");
      assert.equal(readFileSync(s.email_file!, "utf8"), html);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("acima do corte do Gmail o lint acusa over_limit pela parte HTML (não pelo teto sizeEstimate)", async () => {
    const dir = makeEditionDir("fetch-test-email-");
    try {
      const html = "y".repeat(110 * 1024);
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T" },
        deps({ "threads?": { threads: [{ id: "t1" }] }, "threads/t1": thread(html, { sizeEstimate: 130_000 }) }),
      );
      assert.equal(s.lint_size?.over_limit, true);
      assert.deepEqual(s.lint_size?.issues, ["warning: delivered_size_over_clip"]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#15963: lint-size velho é apagado quando a busca não acha o e-mail", async () => {
    const dir = makeEditionDir("fetch-test-email-15963-");
    try {
      const lint = resolve(dir, "_internal", `lint-size-${basename(dir)}.json`);
      writeFileSync(lint, "{\"over_limit\":true}\n");
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", waitSeconds: 0, timeoutSeconds: 1, pollSeconds: 5 },
        deps({ "threads?": { threads: [] } }),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(existsSync(lint), false, "lint-size do teste anterior não pode sobrar");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("não achou no prazo → not_found_timeout (exit 3), sem corpo gravado; tentou as 2 queries", async () => {
    const dir = makeEditionDir("fetch-test-email-");
    try {
      const calls: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", timeoutSeconds: 10, pollSeconds: 5 },
        deps({ "threads?": { threads: [] } }, calls),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(EXIT_BY_STATUS[s.status], 3);
      assert.equal(existsSync(resolve(dir, "_internal", ".email-body.tmp")), false);
      assert.ok(calls.length >= 4, `polling repetiu as 2 queries (${calls.length} chamadas)`);
      assert.ok(calls.some((c) => !decodeURIComponent(c).includes("[teste]")), "fallback sem prefixo");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("erro de credencial/API → gmail_api_unavailable (exit 4), nunca exceção", async () => {
    const dir = makeEditionDir("fetch-test-email-");
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "beehiiv", title: "T" },
        deps({ "threads?": new Error("Credenciais não encontradas") }),
      );
      assert.equal(s.status, "gmail_api_unavailable");
      assert.equal(EXIT_BY_STATUS[s.status], 4);
      assert.match(s.error ?? "", /Credenciais/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// #9901: reexecução no mesmo dia — o teste anterior já está na caixa e o novo
// demora. Sem âncora o script devolvia o corpo antigo; com `sentAfterMs` ele
// ignora mensagem anterior ao envio e continua o polling até o prazo.
// ---------------------------------------------------------------------------

describe("fetchTestEmail --sent-after (#9901)", () => {
  const SENT = Date.UTC(2026, 9, 8, 22, 30);
  const msgAt = (id: string, at: number, html: string) => ({
    id,
    internalDate: String(at),
    payload: {
      mimeType: "text/html",
      headers: [{ name: "Subject", value: `[teste] ${id}` }],
      body: { data: b64url(html), size: Buffer.byteLength(html) },
    },
  });

  it("REGRESSÃO: e-mail antigo primeiro na caixa, novo chega num poll seguinte → lê o novo", async () => {
    const dir = makeEditionDir("fetch-test-email-9901-");
    try {
      const oldMsg = msgAt("m-antigo", SENT - 60 * 60_000, "<p>antigo</p>");
      const newMsg = msgAt("m-novo", SENT + 40_000, "<p>novo</p>");
      let listCalls = 0;
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", waitSeconds: 0, timeoutSeconds: 30, pollSeconds: 5, sentAfterMs: SENT },
        deps({
          // Mesmo assunto → mesma thread; o novo só aparece depois do 1º ciclo de polling.
          "threads?": () => {
            listCalls++;
            return { threads: [{ id: "t1" }] };
          },
          "threads/t1": () => ({ id: "t1", messages: listCalls > 2 ? [oldMsg, newMsg] : [oldMsg] }),
        }),
      );
      assert.equal(s.status, "found");
      assert.equal(s.message_id, "m-novo");
      assert.equal(readFileSync(s.email_file!, "utf8"), "<p>novo</p>");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("só o antigo até o prazo → not_found_timeout, nunca o corpo velho", async () => {
    const dir = makeEditionDir("fetch-test-email-9901-");
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "beehiiv", title: "T", waitSeconds: 0, timeoutSeconds: 10, sentAfterMs: SENT },
        deps({
          "threads?": { threads: [{ id: "t1" }] },
          "threads/t1": { id: "t1", messages: [msgAt("m-antigo", SENT - 10 * 60_000, "<p>antigo</p>")] },
        }),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(existsSync(resolve(dir, "_internal", ".email-body.tmp")), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("novo em OUTRA thread, abaixo da antiga na lista → acha olhando a 2ª thread", async () => {
    const dir = makeEditionDir("fetch-test-email-9901-");
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", waitSeconds: 0, sentAfterMs: SENT },
        deps({
          "threads?": { threads: [{ id: "t-velha" }, { id: "t-nova" }] },
          "threads/t-velha": { id: "t-velha", messages: [msgAt("m-antigo", SENT - 60_000, "<p>antigo</p>")] },
          "threads/t-nova": { id: "t-nova", messages: [msgAt("m-novo", SENT + 1_000, "<p>novo</p>")] },
        }),
      );
      assert.equal(s.message_id, "m-novo");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("pickLatestMessage respeita o corte; parseSentAfter valida ISO", () => {
    const ms = [{ internalDate: "100" }, { internalDate: "300" }, { internalDate: "200" }];
    assert.equal(pickLatestMessage(ms, null)?.internalDate, "300");
    assert.equal(pickLatestMessage(ms, 250)?.internalDate, "300");
    assert.equal(pickLatestMessage(ms, 301), null);
    assert.equal(parseSentAfter(undefined), undefined);
    assert.equal(parseSentAfter("2026-10-08T22:30:00Z"), SENT);
    assert.throws(() => parseSentAfter("ontem"), /--sent-after inválido/);
  });
});

// #10395: o "Send test email" da UI do Kit manda o assunto SEM `[teste]`. A
// busca tem de achar pela query de fallback (sem prefixo) e continuar
// respeitando `--sent-after` — inclusive quando um `[teste]` do fallback
// `--send-test` do mesmo dia casa a 1ª query.
describe("fetchTestEmail: Send test da UI do Kit, assunto sem prefixo (#10395)", () => {
  const SENT = Date.UTC(2026, 9, 18, 22, 0);
  const msg = (id: string, at: number, subject: string) => ({
    id,
    internalDate: String(at),
    payload: {
      mimeType: "text/html",
      headers: [{ name: "Subject", value: subject }],
      body: { data: b64url(`<p>${id}</p>`), size: 10 },
    },
  });
  const isPrefixed = (path: string) => decodeURIComponent(path.replace(/\+/g, " ")).includes("[teste]");

  it("a query de fallback não tem o prefixo — casa o assunto do Send test da UI", () => {
    const [comPrefixo, semPrefixo] = buildTestEmailQueries("kit", "Manchete");
    assert.ok(comPrefixo.includes('"[teste] Manchete"'));
    assert.equal(semPrefixo, 'subject:"Manchete" from:news.diar.ia.br newer_than:1d');
  });

  it("acha o e-mail sem [teste] pela 2ª query, com --sent-after", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      const calls: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete", waitSeconds: 0, timeoutSeconds: 10, sentAfterMs: SENT },
        deps(
          {
            "threads?": (path: string) => (isPrefixed(path) ? { threads: [] } : { threads: [{ id: "t-ui" }] }),
            "threads/t-ui": { id: "t-ui", messages: [msg("m-ui", SENT + 30_000, "Manchete")] },
          },
          calls,
        ),
      );
      assert.equal(s.status, "found");
      assert.equal(s.message_id, "m-ui");
      assert.equal(s.email_subject, "Manchete", "assunto chega sem o prefixo [teste]");
      assert.ok(s.query && !s.query.includes("[teste]"), "achou pela query sem prefixo");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("REGRESSÃO: [teste] antigo do fallback no mesmo dia casa a 1ª query — o corte o descarta e lê o da UI", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete", waitSeconds: 0, timeoutSeconds: 10, sentAfterMs: SENT },
        deps({
          "threads?": (path: string) =>
            isPrefixed(path) ? { threads: [{ id: "t-velho" }] } : { threads: [{ id: "t-velho" }, { id: "t-ui" }] },
          "threads/t-velho": { id: "t-velho", messages: [msg("m-velho", SENT - 3 * 60 * 60_000, "[teste] Manchete")] },
          "threads/t-ui": { id: "t-ui", messages: [msg("m-ui", SENT + 30_000, "Manchete")] },
        }),
      );
      assert.equal(s.status, "found");
      assert.equal(s.message_id, "m-ui", "nunca o teste antigo do --send-test");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("e-mail da UI ainda não chegou e só existe o antigo → not_found_timeout, nunca o corpo velho", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete", waitSeconds: 0, timeoutSeconds: 10, sentAfterMs: SENT },
        deps({
          "threads?": { threads: [{ id: "t-velho" }] },
          "threads/t-velho": { id: "t-velho", messages: [msg("m-velho", SENT - 60 * 60_000, "Manchete")] },
        }),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(existsSync(resolve(dir, "_internal", ".email-body.tmp")), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// #10395 (fleet review): `--draft-only-for-ui-test` rodou mas o
// `--mark-ui-test-sent` não — sem âncora, buscar sem corte leria um teste
// antigo do mesmo dia. Sai com status/exit próprios em vez de buscar.
describe("fetchTestEmail: teste pela UI não registrado (#10395)", () => {
  const writeKitState = (dir: string, state: unknown) =>
    writeFileSync(resolve(dir, "_internal", "newsletter-kit-published.json"), JSON.stringify(state));

  it("isKitUiTestUnmarked: só test_mode ui SEM test_sent_at", () => {
    assert.equal(isKitUiTestUnmarked({ test_mode: "ui" }), true);
    assert.equal(isKitUiTestUnmarked({ test_mode: "ui", test_sent_at: "" }), true);
    assert.equal(isKitUiTestUnmarked({ test_mode: "ui", test_sent_at: "2026-10-18T22:00:00.000Z" }), false);
    assert.equal(isKitUiTestUnmarked({ test_mode: "broadcast" }), false);
    assert.equal(isKitUiTestUnmarked({}), false);
    assert.equal(isKitUiTestUnmarked(null), false);
  });

  it("estado ui sem test_sent_at → ui_test_not_marked (exit 5), sem tocar o Gmail nem esperar", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "draft", test_mode: "ui" });
      const calls: string[] = [];
      let slept = 0;
      const d = deps({ "threads?": { threads: [{ id: "t-velho" }] } }, calls);
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete" },
        { ...d, sleep: async (ms) => { slept += ms; } },
      );
      assert.equal(s.status, "ui_test_not_marked");
      assert.equal(EXIT_BY_STATUS[s.status], 5);
      assert.equal(calls.length, 0, "não busca sem corte");
      assert.equal(slept, 0, "nem espera o e-mail chegar");
      assert.match(s.error ?? "", /mark-ui-test-sent/);
      assert.equal(existsSync(resolve(dir, "_internal", ".email-body.tmp")), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("estado ui COM test_sent_at segue o caminho normal (busca)", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "test_sent", test_mode: "ui", test_sent_at: "2026-10-18T22:00:00.000Z" });
      const calls: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", waitSeconds: 0, timeoutSeconds: 1, pollSeconds: 5 },
        deps({ "threads?": { threads: [] } }, calls),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.ok(calls.length > 0);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("Beehiiv ignora o estado do Kit", async () => {
    const dir = makeEditionDir("fetch-test-email-10395-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "draft", test_mode: "ui" });
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "beehiiv", title: "T", waitSeconds: 0, timeoutSeconds: 1, pollSeconds: 5 },
        deps({ "threads?": { threads: [] } }),
      );
      assert.equal(s.status, "not_found_timeout");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("record-kit-review aceita --reason ui_test_not_marked", () => {
    assert.equal(isKitReviewReason("ui_test_not_marked"), true);
  });
});

// #9905: no Beehiiv, `test_email_sent_at` era gravado DEPOIS do clique em Send
// test. Usado como `--sent-after`, o corte (`sentAfterMs - 5s`) caía depois do
// `internalDate` do teste atual e o descartava (exit 3 a cada run). Desde o
// #11225 o §5f passo 0 só conhece o Kit, ancorado no `test_sent_at`.
describe("Stage 5 §5f passo 0: --sent-after só no Kit (#9905, #11225)", () => {
  const stage5 = readFileSync(resolve(import.meta.dirname, "../.claude/agents/orchestrator-stage-5.md"), "utf8");
  const line = stage5.split("\n").find((l) => l.includes("scripts/fetch-test-email.ts --edition-dir")) ?? "";

  it("não usa test_email_sent_at do Beehiiv como âncora", () => {
    assert.ok(line, "linha do fetch-test-email.ts não encontrada no orchestrator-stage-5.md");
    assert.doesNotMatch(line, /test_email_sent_at/);
    assert.match(line, /--platform kit/);
    assert.match(line, /`\{ISO\}` = `test_sent_at`/);
  });

  it("cenário do bug: âncora gravada depois do clique descarta o teste atual", () => {
    const received = [{ internalDate: String(Date.parse("2026-10-08T22:00:04Z")) }];
    const writtenAfterClick = Date.parse("2026-10-08T22:01:30Z");
    assert.equal(pickLatestMessage(received, writtenAfterClick - SENT_AFTER_SKEW_MS), null);
    assert.ok(pickLatestMessage(received, null), "sem âncora (caminho Beehiiv) o teste atual é lido");
  });
});

// #10411 itens 2-3: o modo UI do Kit tinha só o `--sent-after` passado pelo
// chamador como defesa — `buildTestEmailQueries` ignorava `test_mode` e o
// script não usava `test_sent_at` do estado como corte default. Sem a flag, um
// `[teste]` antigo do mesmo dia (fallback `--send-test` anterior) ganhava na 1ª
// query e era revisado no lugar do teste atual.
describe("fetchTestEmail: ordem de query e corte default do modo UI (#10411)", () => {
  const SENT_ISO = "2026-10-18T22:00:00.000Z";
  const SENT = Date.parse(SENT_ISO);
  const writeKitState = (dir: string, state: unknown) =>
    writeFileSync(resolve(dir, "_internal", "newsletter-kit-published.json"), JSON.stringify(state));
  const msg = (id: string, at: number, subject: string) => ({
    id,
    internalDate: String(at),
    payload: {
      mimeType: "text/html",
      headers: [{ name: "Subject", value: subject }],
      body: { data: b64url(`<p>${id}</p>`), size: 10 },
    },
  });
  const isPrefixed = (path: string) => decodeURIComponent(path.replace(/\+/g, " ")).includes("[teste]");

  it("buildTestEmailQueries: Kit com testMode ui tenta a query sem prefixo primeiro", () => {
    const [primeira, segunda] = buildTestEmailQueries("kit", "Manchete", { testMode: "ui" });
    assert.equal(primeira, 'subject:"Manchete" from:news.diar.ia.br newer_than:1d');
    assert.ok(segunda.includes('"[teste] Manchete"'));
    assert.ok(buildTestEmailQueries("kit", "Manchete", { testMode: "broadcast" })[0].includes("[teste]"));
    assert.ok(buildTestEmailQueries("kit", "Manchete")[0].includes("[teste]"), "sem modo = ordem antiga");
    assert.ok(buildTestEmailQueries("beehiiv", "X", { testMode: "ui" })[0].includes("[TEST]"), "Beehiiv não muda");
  });

  it("kitTestHints: lê modo e âncora válidos, ignora lixo", () => {
    assert.deepEqual(kitTestHints({ test_mode: "ui", test_sent_at: SENT_ISO }), { testMode: "ui", testSentAtMs: SENT });
    assert.deepEqual(kitTestHints({ test_mode: "x", test_sent_at: "ontem" }), {});
    assert.deepEqual(kitTestHints(null), {});
  });

  it("REGRESSÃO: sem --sent-after, modo ui com [teste] antigo do mesmo dia → lê o e-mail da UI (corte = test_sent_at, query sem prefixo 1º)", async () => {
    const dir = makeEditionDir("fetch-test-email-10411-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "test_sent", test_mode: "ui", test_sent_at: SENT_ISO });
      const calls: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete", waitSeconds: 0, timeoutSeconds: 10 },
        deps(
          {
            "threads?": (path: string) =>
              isPrefixed(path) ? { threads: [{ id: "t-velho" }] } : { threads: [{ id: "t-velho" }, { id: "t-ui" }] },
            "threads/t-velho": { id: "t-velho", messages: [msg("m-velho", SENT - 3 * 60 * 60_000, "[teste] Manchete")] },
            "threads/t-ui": { id: "t-ui", messages: [msg("m-ui", SENT + 30_000, "Manchete")] },
          },
          calls,
        ),
      );
      assert.equal(s.status, "found");
      assert.equal(s.message_id, "m-ui", "nunca o [teste] antigo do --send-test");
      assert.ok(!isPrefixed(calls[0]), "1ª busca é a sem prefixo no modo ui");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("modo broadcast sem --sent-after também usa test_sent_at como corte", async () => {
    const dir = makeEditionDir("fetch-test-email-10411-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "test_sent", test_mode: "broadcast", test_sent_at: SENT_ISO });
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "Manchete", waitSeconds: 0, timeoutSeconds: 10 },
        deps({
          "threads?": { threads: [{ id: "t-velho" }] },
          "threads/t-velho": { id: "t-velho", messages: [msg("m-velho", SENT - 60 * 60_000, "[teste] Manchete")] },
        }),
      );
      assert.equal(s.status, "not_found_timeout", "o teste antigo nunca é lido");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("--sent-after explícito vence o test_sent_at do estado", async () => {
    const dir = makeEditionDir("fetch-test-email-10411-");
    try {
      writeKitState(dir, { broadcast_id: 555, status: "test_sent", test_mode: "ui", test_sent_at: SENT_ISO });
      const s = await fetchTestEmail(
        {
          editionDir: dir,
          platform: "kit",
          title: "Manchete",
          waitSeconds: 0,
          timeoutSeconds: 10,
          sentAfterMs: SENT - 4 * 60 * 60_000,
        },
        deps({
          "threads?": { threads: [{ id: "t-velho" }] },
          "threads/t-velho": { id: "t-velho", messages: [msg("m-velho", SENT - 3 * 60 * 60_000, "Manchete")] },
        }),
      );
      assert.equal(s.message_id, "m-velho", "o corte do chamador (mais antigo) é o que vale");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("estado Kit com JSON inválido → warn explícito, busca segue sem corte (nunca silencioso)", async () => {
    const dir = makeEditionDir("fetch-test-email-10411-");
    try {
      writeFileSync(resolve(dir, "_internal", "newsletter-kit-published.json"), "{ quebrado");
      const warnings: string[] = [];
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", waitSeconds: 0, timeoutSeconds: 1, pollSeconds: 5 },
        { ...deps({ "threads?": { threads: [] } }), warn: (m) => warnings.push(m) },
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /newsletter-kit-published\.json ilegível/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// #14117: a espera inicial (20 s no Kit) contava da CHAMADA, não do envio do
// teste. Na 261119 o teste saiu 04:56:23 e o fetch rodou 05:05:55 — dormiu 20 s
// à toa. Agora conta do `test_sent_at`/`--sent-after` e só dorme o que falta.
describe("fetchTestEmail: espera inicial conta do envio do teste (#14117)", () => {
  const SENT_ISO = "2026-11-19T04:56:23.000Z";
  const SENT = Date.parse(SENT_ISO);

  it("initialWaitMs: enviado há 5 s → 15 s; há 60 s → 0; sem âncora → 20 s; futuro → no máximo 20 s", () => {
    assert.equal(initialWaitMs(20, SENT, SENT + 5_000), 15_000);
    assert.equal(initialWaitMs(20, SENT, SENT + 60_000), 0);
    assert.equal(initialWaitMs(20, SENT, SENT + 20_000), 0);
    assert.equal(initialWaitMs(20, undefined, SENT), 20_000);
    assert.equal(initialWaitMs(20, NaN, SENT), 20_000);
    assert.equal(initialWaitMs(20, SENT + 3_600_000, SENT), 20_000, "âncora no futuro nunca estica a espera");
    assert.equal(initialWaitMs(0, SENT, SENT), 0);
  });

  // Relógio injetado começando em `start`; `sleep` avança o relógio e registra cada espera.
  function clockDeps(start: number, sleeps: number[]): FetchDeps {
    let t = start;
    return {
      gmailGet: async (path) => {
        if (path.startsWith("threads?")) return { threads: [] };
        throw new Error(`rota não mockada: ${path}`);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    };
  }
  const writeKitState = (dir: string, state: unknown) =>
    writeFileSync(resolve(dir, "_internal", "newsletter-kit-published.json"), JSON.stringify(state));

  // timeoutSeconds: 0 → uma rodada de busca e sai, sem sleep de polling:
  // `sleeps` só registra a espera inicial.
  for (const [label, elapsedMs, expected] of [
    ["enviado há 5 s → dorme 15 s", 5_000, [15_000]],
    ["enviado há 60 s → não dorme", 60_000, []],
    ["relógio torto (envio 1 min no futuro) → dorme os 20 s, nunca mais", -60_000, [20_000]],
  ] as const) {
    it(`REGRESSÃO Kit, test_sent_at do estado: ${label}`, async () => {
      const dir = makeEditionDir("fetch-test-email-14117-");
      try {
        writeKitState(dir, { broadcast_id: 555, status: "test_sent", test_mode: "broadcast", test_sent_at: SENT_ISO });
        const sleeps: number[] = [];
        const s = await fetchTestEmail(
          { editionDir: dir, platform: "kit", title: "T", timeoutSeconds: 0 },
          clockDeps(SENT + elapsedMs, sleeps),
        );
        assert.equal(s.status, "not_found_timeout");
        assert.deepEqual(sleeps, [...expected]);
      } finally {
        rmSync(dir, { recursive: true });
      }
    });
  }

  it("sem test_sent_at (estado ausente) → espera cheia de 20 s, como antes", async () => {
    const dir = makeEditionDir("fetch-test-email-14117-");
    try {
      const sleeps: number[] = [];
      await fetchTestEmail({ editionDir: dir, platform: "kit", title: "T", timeoutSeconds: 0 }, clockDeps(SENT + 60_000, sleeps));
      assert.deepEqual(sleeps, [20_000]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("--sent-after explícito também ancora a espera; Beehiiv sem âncora segue 15 s", async () => {
    const dir = makeEditionDir("fetch-test-email-14117-");
    try {
      const sleeps: number[] = [];
      await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", timeoutSeconds: 0, sentAfterMs: SENT },
        clockDeps(SENT + 8_000, sleeps),
      );
      assert.deepEqual(sleeps, [12_000]);
      const sleepsB: number[] = [];
      await fetchTestEmail({ editionDir: dir, platform: "beehiiv", title: "T", timeoutSeconds: 0 }, clockDeps(SENT + 60_000, sleepsB));
      assert.deepEqual(sleepsB, [15_000]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
