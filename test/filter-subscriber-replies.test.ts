/**
 * filter-subscriber-replies.test.ts (#1797)
 *
 * Cobre a heurística determinística que decide quais threads do Gmail são
 * respostas de assinante (pra rascunhar resposta pessoal — nunca enviar).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  looksLikeSubscriberReply,
  filterSubscriberReplies,
  mergeCapturedReplies,
  selectProcessedThreads,
  extractEmail,
  stripQuotedAndSignature,
  isTrivialReply,
  normalizeSubject,
  isAutomatedSubject,
  partitionRepliesForDrafting,
  DROPPED_BY_TO_SAMPLE_MAX,
} from "../scripts/filter-subscriber-replies.ts";
import { collectBrevoDiariaSubjects, collectOnboardingSubjects } from "../scripts/lib/campaign-reply-subjects.ts";

describe("looksLikeSubscriberReply (#1797)", () => {
  it("Re: de pessoa real → true", () => {
    assert.ok(
      looksLikeSubscriberReply({ subject: "Re: Diar.ia de hoje", from: "leitor@empresa.com.br" }),
    );
  });

  it("assunto sem 'Re:' → false (não é resposta)", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Sugestão de pauta", from: "leitor@x.com" }));
  });

  it("remetente automático → false", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "no-reply@beehiiv.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "mailer-daemon@googlemail.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "notifications@github.com" }));
  });

  it("o próprio editor → false (não rascunhar resposta a si mesmo)", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "vjpixel@gmail.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "pixel@memelab.com.br" }));
  });

  it("#1969: variante Gmail do editor (ponto/+tag/case) também → false", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "vj.pixel@gmail.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "vjpixel+diaria@gmail.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: '"Pixel" <Vj.Pixel@googlemail.com>' }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "diaria.editor@gmail.com" }));
  });

  it("sem remetente → false", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x", from: "" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Re: x" }));
  });

  it("'RE:' / 're:' case-insensitive", () => {
    assert.ok(looksLikeSubscriberReply({ subject: "RE: edição", from: "a@b.com" }));
  });

  // ── review #1827: variantes de prefixo + header From com display-name ──

  it("variantes de prefixo: 'Res:', 'RE :', 'Re[2]:'", () => {
    assert.ok(looksLikeSubscriberReply({ subject: "Res: edição", from: "a@b.com" }), "Res: (Outlook PT)");
    assert.ok(looksLikeSubscriberReply({ subject: "RE : edição", from: "a@b.com" }), "espaço antes do :");
    assert.ok(looksLikeSubscriberReply({ subject: "Re[2]: edição", from: "a@b.com" }), "Re[N]:");
  });

  it("forward (Fwd:/Enc:) NÃO é resposta", () => {
    assert.ok(!looksLikeSubscriberReply({ subject: "Fwd: edição", from: "a@b.com" }));
    assert.ok(!looksLikeSubscriberReply({ subject: "Enc: edição", from: "a@b.com" }));
  });

  it("From com display-name: matcha o EMAIL, não o nome (review #1827)", () => {
    // nome 'Bounceiro' contém 'bounce' mas o EMAIL é humano → não excluir.
    assert.ok(
      looksLikeSubscriberReply({ subject: "Re: x", from: '"João Bounceiro" <joao@empresa.com>' }),
    );
    // automático identificado pelo EMAIL no header, mesmo com display-name.
    assert.ok(
      !looksLikeSubscriberReply({ subject: "Re: x", from: '"Diar.ia" <no-reply@beehiiv.com>' }),
    );
    // editor com display-name → excluído.
    assert.ok(
      !looksLikeSubscriberReply({ subject: "Re: x", from: '"Pixel" <vjpixel@gmail.com>' }),
    );
  });

  it("extractEmail extrai de '\"Nome\" <email>' e tolera email cru", () => {
    assert.equal(extractEmail('"João" <joao@x.com>'), "joao@x.com");
    assert.equal(extractEmail("joao@x.com"), "joao@x.com");
    assert.equal(extractEmail("  JOAO@X.COM  "), "joao@x.com");
  });

  // ── #8997: `to` restringe a domínio DEDICADO de envio ──────────────────

  it("#8997: `to: vjpixel@gmail.com` (caixa pessoal, catch-all) → false mesmo com Re: + remetente humano", () => {
    assert.ok(
      !looksLikeSubscriberReply({
        subject: "Re: dúvida sobre a fatura",
        from: "suporte@contabilizei.com.br",
        to: "vjpixel@gmail.com",
      }),
      "falso positivo real da edição 260929: chamado da Contabilizei endereçado à caixa pessoal do editor",
    );
  });

  it("#8997: `to: oi@news.diar.ia.br` (Kit, domínio dedicado) → true", () => {
    assert.ok(
      looksLikeSubscriberReply({
        subject: "Re: diar.ia.br — 29/09",
        from: "leitor@empresa.com",
        to: "oi@news.diar.ia.br",
      }),
    );
  });

  it("#8997: `to: oi@reativa.diar.ia.br` (Brevo diária, domínio dedicado) → true", () => {
    assert.ok(
      looksLikeSubscriberReply({
        subject: "Re: diar.ia.br — 29/09",
        from: "leitor@empresa.com",
        to: "oi@reativa.diar.ia.br",
      }),
    );
  });

  it("#8997: `to` ausente → checagem de domínio pulada (compat com callers/fixtures pré-#8997)", () => {
    assert.ok(
      looksLikeSubscriberReply({ subject: "Re: diar.ia.br — 29/09", from: "leitor@empresa.com" }),
    );
  });
});

describe("filterSubscriberReplies (#1797)", () => {
  it("filtra só as respostas de assinante, conta total", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Diar.ia", from: "leitor1@x.com" },
      { thread_id: "2", subject: "Re: Diar.ia", from: "no-reply@beehiiv.com" }, // automático
      { thread_id: "3", subject: "Nova pauta", from: "leitor2@x.com" }, // não é Re:
      { thread_id: "4", subject: "Re: edição de ontem", from: "leitor3@y.com.br" },
      { thread_id: "5", subject: "Re: teste", from: "vjpixel@gmail.com" }, // editor
    ];
    const { total, replies } = filterSubscriberReplies(threads);
    assert.equal(total, 5);
    assert.equal(replies.length, 2, "só thread 1 e 4 são respostas de assinante");
    assert.deepEqual(replies.map((r) => r.thread_id).sort(), ["1", "4"]);
  });

  it("nenhuma resposta → array vazio, total preservado", () => {
    const threads = [{ subject: "Re: x", from: "no-reply@x.com" }];
    const { total, replies } = filterSubscriberReplies(threads);
    assert.equal(total, 1);
    assert.equal(replies.length, 0);
  });

  // ── #8997: reprodução do achado da edição 260929 ────────────────────────

  it("#8997: reprodução reduzida do achado (25 threads/8 reais na edição real) — só as com `to` em domínio dedicado sobrevivem", () => {
    const threads = [
      // respostas de assinante de verdade, endereçadas ao domínio dedicado
      // (a edição real teve 8; 2 bastam aqui pra cobrir os 2 domínios dedicados).
      { thread_id: "sub-1", subject: "Re: diar.ia.br — 28/09", from: "leitor1@x.com", to: "oi@news.diar.ia.br" },
      { thread_id: "sub-2", subject: "Re: diar.ia.br — 27/09", from: "leitor2@y.com", to: "oi@reativa.diar.ia.br" },
      // falsos positivos reais citados na issue — todos endereçados à caixa
      // pessoal do editor (catch-all), remetente humano/não automático.
      { thread_id: "gh-1", subject: "Re: [org/repo] hermes comentou", from: "suporte@github-like.com", to: "vjpixel@gmail.com" },
      { thread_id: "contabilizei-1", subject: "Re: sua nota fiscal", from: "atendimento@contabilizei.com.br", to: "vjpixel@gmail.com" },
      { thread_id: "kit-support-1", subject: "Re: dúvida na conta Kit", from: "help@kit.com", to: "vjpixel@gmail.com" },
      { thread_id: "anthropic-support-1", subject: "Re: ticket de suporte", from: "support@anthropic.com", to: "vjpixel@gmail.com" },
    ];
    const { total, replies } = filterSubscriberReplies(threads);
    assert.equal(total, 6);
    assert.deepEqual(
      replies.map((r) => r.thread_id).sort(),
      ["sub-1", "sub-2"],
      "só as 2 endereçadas ao domínio dedicado sobrevivem — as 4 endereçadas à caixa pessoal são descartadas",
    );
  });

  // ── #9158: descarte pelo check de `to` é contado e reportado ────────────

  it("#9158: thread com `to` fora dos domínios dedicados é contada em droppedByToCount + amostra de remetentes", () => {
    const threads = [
      { thread_id: "sub-1", subject: "Re: diar.ia.br — 28/09", from: "leitor1@x.com", to: "oi@news.diar.ia.br" },
      // assinante real respondendo ao reply-to antigo da era Beehiiv
      { thread_id: "old-1", subject: "Re: Diar.ia — 10/07", from: "Leitora <Leitora@Z.com>", to: "vjpixel@gmail.com" },
      { thread_id: "old-2", subject: "Re: outra", from: "leitora@z.com", to: "vjpixel@gmail.com" },
      { thread_id: "gh-1", subject: "Re: [org/repo] x", from: "suporte@github-like.com", to: "vjpixel@gmail.com" },
      // não conta: automático (falha antes do check de `to`)
      { thread_id: "bot-1", subject: "Re: y", from: "no-reply@foo.com", to: "vjpixel@gmail.com" },
      // não conta: sem prefixo Re:
      { thread_id: "nore-1", subject: "Olá", from: "pessoa@foo.com", to: "vjpixel@gmail.com" },
      // não conta: `to` ausente pula o check (compat pré-#8997)
      { thread_id: "legacy-1", subject: "Re: z", from: "leitor3@x.com" },
    ];
    const r = filterSubscriberReplies(threads);
    assert.deepEqual(r.replies.map((x) => x.thread_id).sort(), ["legacy-1", "sub-1"]);
    assert.equal(r.droppedByToCount, 3);
    assert.deepEqual(r.droppedByToSenders, ["leitora@z.com", "suporte@github-like.com"], "remetentes únicos, e-mail extraído");
  });

  it("#9158: nenhum descarte por `to` → droppedByToCount 0 e amostra vazia", () => {
    const r = filterSubscriberReplies([{ thread_id: "1", subject: "Re: x", from: "a@b.com", to: "oi@news.diar.ia.br" }]);
    assert.equal(r.droppedByToCount, 0);
    assert.deepEqual(r.droppedByToSenders, []);
  });

  it("#9158: amostra de remetentes é limitada a DROPPED_BY_TO_SAMPLE_MAX, contagem não", () => {
    const threads = Array.from({ length: DROPPED_BY_TO_SAMPLE_MAX + 5 }, (_, i) => ({
      thread_id: String(i),
      subject: "Re: x",
      from: `p${i}@x.com`,
      to: "vjpixel@gmail.com",
    }));
    const r = filterSubscriberReplies(threads);
    assert.equal(r.droppedByToCount, DROPPED_BY_TO_SAMPLE_MAX + 5);
    assert.equal(r.droppedByToSenders.length, DROPPED_BY_TO_SAMPLE_MAX);
  });

  it("#9158: CLI imprime a linha de descarte por `to` no stderr mesmo com replies[] vazio", () => {
    const dir = mkdtempSync(join(tmpdir(), "fsr-9158-"));
    const inPath = join(dir, "in.json");
    writeFileSync(
      inPath,
      JSON.stringify([
        { thread_id: "a", subject: "Re: x", from: "leitora@z.com", to: "vjpixel@gmail.com" },
        { thread_id: "b", subject: "Re: y", from: "leitora@z.com", to: "vjpixel@gmail.com" },
      ]),
    );
    const res = spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath], {
      encoding: "utf8", env: { ...process.env, KIT_API_KEY: "" },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).replies.length, 0);
    assert.match(res.stderr, /🚫 2 thread\(s\)/);
    assert.match(res.stderr, /leitora@z\.com$/m, "sem sufixo de truncamento: 1 remetente único, amostra não cheia");
  });

  // ── #8997: `alreadyRepliedByEditor` passthrough (thread já respondida) ──

  it("#8997: alreadyRepliedByEditor é preservado em replies[] (passthrough, não remove)", () => {
    const threads = [
      { thread_id: "1", subject: "Re: x", from: "leitor@x.com", body: "Valeu pela resposta!", alreadyRepliedByEditor: true },
      { thread_id: "2", subject: "Re: y", from: "leitor2@x.com", body: "Nova pergunta.", alreadyRepliedByEditor: false },
    ];
    const { replies } = filterSubscriberReplies(threads);
    assert.equal(replies.length, 2, "não remove do array — só sinaliza, análogo a trivial");
    assert.equal(replies.find((r) => r.thread_id === "1")?.alreadyRepliedByEditor, true);
    assert.equal(replies.find((r) => r.thread_id === "2")?.alreadyRepliedByEditor, false);
  });

  // ── #15130: thread com rascunho não enviado não ganha outro rascunho ──

  it("#15130: thread com hasPendingDraft sai de draftable (execuções sucessivas não acumulam rascunho)", () => {
    const threads = [
      { thread_id: "viu", subject: "Re: Viu meu pedido?", from: "leitor@x.com", body: "Viu meu pedido? Preciso da resposta.", hasPendingDraft: true },
      { thread_id: "nova", subject: "Re: y", from: "leitor2@x.com", body: "Tenho uma pergunta sobre o D1." },
    ];
    const p = partitionRepliesForDrafting(filterSubscriberReplies(threads).replies);
    assert.deepEqual(p.draftable.map((r) => r.thread_id), ["nova"]);
    assert.deepEqual(p.pendingDraft.map((r) => r.thread_id), ["viu"]);
  });

  it("#15130: grupos mutuamente exclusivos — rascunho pendente > trivial > SENT > rascunhável", () => {
    const p = partitionRepliesForDrafting([
      { thread_id: "a", from: "a@x.com", trivial: true, alreadyRepliedByEditor: true, hasPendingDraft: true },
      { thread_id: "b", from: "b@x.com", trivial: true, alreadyRepliedByEditor: true },
      { thread_id: "c", from: "c@x.com", trivial: false, alreadyRepliedByEditor: true },
      { thread_id: "d", from: "d@x.com", trivial: false, hasPendingDraft: false },
    ]);
    assert.deepEqual(
      [p.pendingDraft, p.trivial, p.alreadyReplied, p.draftable].map((g) => g.map((r) => r.thread_id)),
      [["a"], ["b"], ["c"], ["d"]],
    );
  });

  it("#15130: acerto do sorteio trivial/já respondido com rascunho pendente cai em pendingDraft (sem 2º rascunho)", () => {
    // O playbook cria rascunho para quem acertou o erro mesmo sendo trivial
    // ou SENT. Na passada seguinte a thread tem esse rascunho: tem que sair
    // como pendingDraft, nunca como trivial/alreadyReplied, senão a exceção
    // do sorteio cria outro.
    const { replies } = filterSubscriberReplies([
      { thread_id: "ok", subject: "Re: diar.ia.br — 29/06", from: "leitor@x.com", body: "Obrigado!", hasPendingDraft: true },
      { thread_id: "sent", subject: "Re: diar.ia.br — 29/06", from: "leitor2@x.com", body: "O erro era Macrosoft no D2.", alreadyRepliedByEditor: true, hasPendingDraft: true },
    ]);
    assert.equal(replies.find((r) => r.thread_id === "ok")?.trivial, true, "premissa: corpo trivial");
    const p = partitionRepliesForDrafting(replies);
    assert.deepEqual(p.pendingDraft.map((r) => r.thread_id).sort(), ["ok", "sent"]);
    assert.equal(p.trivial.length + p.alreadyReplied.length + p.draftable.length, 0);
  });

  it("#15130: CLI não lista a thread com rascunho como rascunhável e a nomeia no resumo", () => {
    const dir = mkdtempSync(join(tmpdir(), "fsr-15130-"));
    const inPath = join(dir, "in.json");
    writeFileSync(
      inPath,
      JSON.stringify([
        { thread_id: "viu", subject: "Re: Viu meu pedido?", from: "leitor@x.com", body: "Viu meu pedido? Preciso da resposta.", hasPendingDraft: true },
      ]),
    );
    const res = spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath], {
      encoding: "utf8", env: { ...process.env, KIT_API_KEY: "" },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).replies[0].hasPendingDraft, true, "passthrough no JSON");
    assert.match(res.stderr, /🗂️ 1 thread\(s\) com rascunho já existente .*leitor@x\.com — "Re: Viu meu pedido\?"/);
    assert.doesNotMatch(res.stderr, /^  leitor@x\.com — /m, "não aparece na lista de rascunháveis");
  });
});

// ── #4095: stripQuotedAndSignature — limpeza de citação/assinatura ─────────

describe("stripQuotedAndSignature (#4095)", () => {
  it("ausente/vazio → string vazia, nunca lança", () => {
    assert.equal(stripQuotedAndSignature(undefined), "");
    assert.equal(stripQuotedAndSignature(null), "");
    assert.equal(stripQuotedAndSignature(""), "");
  });

  it("sem citação nenhuma → texto preservado (trim)", () => {
    assert.equal(stripQuotedAndSignature("  Gostei muito da edição de hoje!  "), "Gostei muito da edição de hoje!");
  });

  it("remove bloco citado prefixado com '>' preservando o texto novo acima", () => {
    const body = [
      "Show, adorei a matéria sobre o Karpathy!",
      "",
      "> Diar.ia — 27/07",
      "> Destaque 1: ...",
      "> Destaque 2: ...",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Show, adorei a matéria sobre o Karpathy!");
  });

  it("remove citação aninhada ('>>') também", () => {
    const body = ["oi", "", ">> texto citado duplamente aninhado", "> outro nível"].join("\n");
    assert.equal(stripQuotedAndSignature(body), "oi");
  });

  it("corta no header 'Em {data}, {nome} escreveu:' (single-line) e tudo que vem depois (mesmo sem '>')", () => {
    const body = [
      "Qual foi o erro de hoje? Achei que era a data do lançamento.",
      "",
      "Em qui., 27 de jul. de 2026 às 08:00, Pixel <diariaeditor@gmail.com> escreveu:",
      "",
      "Diar.ia — 27/07",
      "",
      "Destaque 1: O agente que atacou sozinho",
      "https://diar.ia.br/p/destaque-1",
      "",
      "Destaque 2: ...",
    ].join("\n");
    const cleaned = stripQuotedAndSignature(body);
    assert.equal(cleaned, "Qual foi o erro de hoje? Achei que era a data do lançamento.");
    assert.ok(!cleaned.includes("Destaque"), "newsletter citada não deve sobreviver");
  });

  it("variante EN 'On ..., X wrote:' também corta", () => {
    const body = [
      "Thanks for the edition!",
      "",
      "On Sun, Jul 27, 2026 at 8:00 AM Pixel <diariaeditor@gmail.com> wrote:",
      "",
      "Diar.ia — 27/07 full newsletter content here",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Thanks for the edition!");
  });

  it("remove assinatura mobile ('Enviado do meu iPhone') e tudo depois", () => {
    const body = [
      "Adorei, parabéns pelo trabalho!",
      "",
      "Enviado do meu iPhone",
      "",
      "> Diar.ia — 27/07",
      "> conteúdo citado",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Adorei, parabéns pelo trabalho!");
  });

  it("remove assinatura plain-text delimitada por '--' isolado", () => {
    const body = [
      "Valeu pela dica de hoje.",
      "",
      "--",
      "Fulano de Tal",
      "Cargo na Empresa X",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Valeu pela dica de hoje.");
  });

  it("#8952: corta bloco de citação do Outlook (PT, 'De:'/'Enviado:') sem prefixo '>'", () => {
    const body = [
      "Obrigado!",
      "",
      "De: Pixel <diariaeditor@gmail.com>",
      "Enviado: quinta-feira, 24 de setembro de 2026 08:00",
      "Para: Leitor <leitor@example.com>",
      "Assunto: Diar.ia — 27/07",
      "",
      "Destaque 1: OppenAI lança novo modelo",
      "https://diar.ia.br/p/destaque-1",
    ].join("\n");
    const cleaned = stripQuotedAndSignature(body);
    assert.equal(cleaned, "Obrigado!");
    assert.ok(!cleaned.includes("OppenAI"), "newsletter citada (com o erro plantado) não deve sobreviver");
  });

  it("#8952: corta bloco de citação do Outlook (EN, 'From:'/'Sent:')", () => {
    const body = [
      "Thanks!",
      "",
      "From: Pixel <diariaeditor@gmail.com>",
      "Sent: Thursday, September 24, 2026 8:00 AM",
      "To: Reader <leitor@example.com>",
      "Subject: diar.ia.br — 09/24",
      "",
      "Highlight 1: OppenAI launches new model",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Thanks!");
  });

  it("#8952: corta no separador de underscores do Outlook mesmo sem bloco De:/Enviado:", () => {
    const body = [
      "Valeu pela edição!",
      "",
      "________________________________",
      "",
      "Destaque 1: OppenAI lança novo modelo",
    ].join("\n");
    assert.equal(stripQuotedAndSignature(body), "Valeu pela edição!");
  });

  it("#8952: corta em '-----Original Message-----' / '-----Mensagem original-----'", () => {
    const bodyEn = ["Got it, thanks.", "", "-----Original Message-----", "OppenAI content here"].join("\n");
    assert.equal(stripQuotedAndSignature(bodyEn), "Got it, thanks.");
    const bodyPt = ["Entendido, valeu.", "", "-----Mensagem original-----", "Conteúdo com OppenAI"].join("\n");
    assert.equal(stripQuotedAndSignature(bodyPt), "Entendido, valeu.");
  });

  it("regressão do caso da issue: reply 'oi' inteiro some sob a newsletter citada sem a limpeza", () => {
    // Reprodução do problema descrito no #4095: sem stripQuotedAndSignature,
    // o corpo bruto (texto novo + newsletter inteira citada) tem milhares de
    // caracteres — qualquer heurística de TAMANHO classificaria como "tem
    // conteúdo". Com a limpeza, sobra só o "oi" real.
    const newsletterQuoted = Array.from({ length: 50 }, (_, i) => `> Parágrafo ${i} da newsletter citada.`).join("\n");
    const body = `oi\n\nEm qui., 27 de jul. de 2026 às 08:00, Pixel <diariaeditor@gmail.com> escreveu:\n\n${newsletterQuoted}`;
    const cleaned = stripQuotedAndSignature(body);
    assert.equal(cleaned, "oi");
    assert.ok(cleaned.length < 10, "corpo limpo deve ser curto, não milhares de caracteres");
  });
});

// ── #4095: isTrivialReply — classificação de conteúdo trivial ───────────────

describe("isTrivialReply (#4095)", () => {
  it("corpo vazio/whitespace → true", () => {
    assert.equal(isTrivialReply(""), true);
    assert.equal(isTrivialReply("   \n  "), true);
    assert.equal(isTrivialReply(undefined), true);
    assert.equal(isTrivialReply(null), true);
  });

  it("saudação isolada → true ('oi', 'olá', 'e aí')", () => {
    assert.equal(isTrivialReply("oi"), true);
    assert.equal(isTrivialReply("Oi!"), true);
    assert.equal(isTrivialReply("olá"), true);
    assert.equal(isTrivialReply("Olá!"), true);
    assert.equal(isTrivialReply("e aí"), true);
    assert.equal(isTrivialReply("bom dia"), true);
  });

  it("agradecimento isolado → true ('obrigado', 'vlw', 'show', 'top')", () => {
    assert.equal(isTrivialReply("Obrigado!"), true);
    assert.equal(isTrivialReply("obrigada"), true);
    assert.equal(isTrivialReply("vlw"), true);
    assert.equal(isTrivialReply("valeu"), true);
    assert.equal(isTrivialReply("show"), true);
    assert.equal(isTrivialReply("top"), true);
  });

  it("só emoji → true ('👏👏')", () => {
    assert.equal(isTrivialReply("👏👏"), true);
    assert.equal(isTrivialReply("🙏"), true);
    assert.equal(isTrivialReply("😂😂😂"), true);
  });

  it("só pontuação → true ('...', '!!!')", () => {
    assert.equal(isTrivialReply("..."), true);
    assert.equal(isTrivialReply("!!!"), true);
  });

  it("pergunta curta de uma linha → false (não é trivial, mesmo curta)", () => {
    assert.equal(isTrivialReply("Qual foi o erro de hoje?"), false);
    assert.equal(isTrivialReply("Isso é verdade mesmo?"), false);
  });

  it("saudação/agradecimento SEGUIDO de conteúdo real → false (não trunca substância)", () => {
    assert.equal(
      isTrivialReply("Oi, tudo bem? Queria saber se o destaque de hoje tem fonte oficial."),
      false,
    );
    assert.equal(
      isTrivialReply("Valeu pela indicação do livro, vou comprar."),
      false,
    );
  });

  it("resposta de conteúdo normal → false", () => {
    assert.equal(
      isTrivialReply("Acho que o correto era 1998, não 1990 — conferi na Wikipedia."),
      false,
    );
  });
});

// ── #4095: filterSubscriberReplies marca trivial sem remover do array ──────

describe("filterSubscriberReplies — marcação trivial (#4095)", () => {
  it("reply trivial ganha trivial:true mas continua no array (crédito de erro intencional não pode pular)", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Diar.ia", from: "leitor1@x.com", body: "oi" },
      {
        thread_id: "2",
        subject: "Re: Diar.ia",
        from: "leitor2@x.com",
        body: "Acho que o erro foi a data do lançamento, 1998 e não 1990.",
      },
    ];
    const { replies } = filterSubscriberReplies(threads);
    assert.equal(replies.length, 2, "ambas continuam no array — trivial não remove");
    const r1 = replies.find((r) => r.thread_id === "1");
    const r2 = replies.find((r) => r.thread_id === "2");
    assert.equal(r1?.trivial, true);
    assert.equal(r2?.trivial, false);
  });

  it("reply sem body (undefined) → trivial:true (corpo vazio)", () => {
    const threads = [{ thread_id: "1", subject: "Re: x", from: "leitor@x.com" }];
    const { replies } = filterSubscriberReplies(threads);
    assert.equal(replies[0].trivial, true);
  });

  it("reply real com newsletter inteira citada abaixo do 'oi' ainda é detectada como trivial (limpeza aplicada antes de julgar)", () => {
    const newsletterQuoted = Array.from({ length: 30 }, (_, i) => `> Parágrafo ${i} da newsletter.`).join("\n");
    const body = `oi\n\nEm qui., 27 de jul. de 2026 às 08:00, Pixel <diariaeditor@gmail.com> escreveu:\n\n${newsletterQuoted}`;
    const threads = [{ thread_id: "1", subject: "Re: x", from: "leitor@x.com", body }];
    const { replies } = filterSubscriberReplies(threads);
    assert.equal(replies[0].trivial, true, "sem a limpeza, o corpo de milhares de chars pareceria substancial");
  });
});

// ── #4324: normalizeSubject — normalização de assunto ───────────────────────

describe("normalizeSubject (#4324)", () => {
  it("ausente/vazio → string vazia, nunca lança", () => {
    assert.equal(normalizeSubject(undefined), "");
    assert.equal(normalizeSubject(null), "");
    assert.equal(normalizeSubject(""), "");
  });

  it("remove prefixo Re:/Res:/Fwd:/Enc: (1x)", () => {
    assert.equal(normalizeSubject("Re: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
    assert.equal(normalizeSubject("Res: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
    assert.equal(normalizeSubject("Fwd: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
    assert.equal(normalizeSubject("Enc: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
  });

  it("remove prefixos repetidos (Re: Re: / Fwd: Res: / Re[2]:)", () => {
    assert.equal(normalizeSubject("Re: Re: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
    assert.equal(normalizeSubject("Fwd: Res: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
    assert.equal(normalizeSubject("Re[2]: Bem-vindo à Diar.ia!"), "bem-vindo a diar.ia!");
  });

  it("minúsculas + sem acento + espaços colapsados", () => {
    assert.equal(normalizeSubject("BEM-VINDO(A)   À   DIAR.IA!"), "bem-vindo(a) a diar.ia!");
  });
});

// ── #4324: isAutomatedSubject / exclusão total em filterSubscriberReplies ──

describe("isAutomatedSubject (#4324)", () => {
  it("as duas variantes de boas-vindas → true, com prefixo Re:", () => {
    assert.ok(isAutomatedSubject("Re: Bem-vindo(a) à Diar.ia!"), "variante atual (com '(a)')");
    assert.ok(isAutomatedSubject("Re: Bem-vindo à Diar.ia!"), "variante antiga (sem '(a)', até ~2026-07-09)");
  });

  it("caixa/acento/prefixo variando ainda casa", () => {
    assert.ok(isAutomatedSubject("RES: bem-vindo(a) à diar.ia!"));
    assert.ok(isAutomatedSubject("re: BEM-VINDO À DIAR.IA!"));
  });

  it("'Re: Bem-vindo ao AYA Books' (outra newsletter, mesma caixa) → false", () => {
    assert.ok(!isAutomatedSubject("Re: Bem-vindo ao AYA Books"));
  });

  it("reply a edição de verdade → false", () => {
    assert.ok(!isAutomatedSubject("Re: Diar.ia — 27/07"));
  });

  it("ausente → false", () => {
    assert.ok(!isAutomatedSubject(undefined));
    assert.ok(!isAutomatedSubject(""));
  });
});

describe("filterSubscriberReplies — exclusão de automação (#4324)", () => {
  it("reply ao boas-vindas (ambas variantes) não entra em replies[]; automatedSubjectCount reporta a contagem", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Bem-vindo(a) à Diar.ia!", from: "leitor1@x.com", body: "oi" },
      { thread_id: "2", subject: "Re: Bem-vindo à Diar.ia!", from: "leitor2@x.com", body: "Oi!" },
      { thread_id: "3", subject: "Re: Diar.ia — 27/07", from: "leitor3@x.com", body: "Gostei muito!" },
    ];
    const { total, replies, automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(total, 3);
    assert.equal(automatedSubjectCount, 2, "as duas replies de boas-vindas foram excluídas");
    assert.equal(replies.length, 1, "só a reply a uma edição de verdade continua entrando");
    assert.equal(replies[0].thread_id, "3");
  });

  it("'Re: Bem-vindo ao AYA Books' (outra newsletter, mesma caixa) NÃO é afetado", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Bem-vindo ao AYA Books", from: "leitor@x.com", body: "Legal, obrigado!" },
    ];
    const { replies, automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 0);
    assert.equal(replies.length, 1, "AYA Books não é automação da Diar.ia — continua elegível");
    assert.equal(replies[0].thread_id, "1");
  });

  it("reply a uma edição de verdade continua entrando (regressão)", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Diar.ia — 27/07", from: "leitor@x.com", body: "Qual foi o erro de hoje?" },
    ];
    const { replies, automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 0);
    assert.equal(replies.length, 1);
  });

  it("nenhuma automação → automatedSubjectCount 0", () => {
    const threads = [{ thread_id: "1", subject: "Re: Diar.ia — 27/07", from: "leitor@x.com" }];
    const { automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 0);
  });

  // ── #7652: boas-vindas do Kit (sequence 2876508, email id 10248813) ──────

  it("#7652: reply ao boas-vindas do Kit (assunto vigente) → automatedSubjectCount 1 e fora de replies[]", () => {
    const threads = [
      {
        thread_id: "kit-1",
        subject: "Re: Bem-vindo à diar.ia.br: isto é o que vem a seguir",
        from: "assinante@exemplo.com",
        body: "Oi",
      },
    ];
    const { total, replies, automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(total, 1);
    assert.equal(automatedSubjectCount, 1, "o assunto do Kit bate a blacklist atualizada");
    assert.equal(replies.length, 0, "a reply do boas-vindas sai de replies[] por completo");
  });

  // #7652: a série de boas-vindas do Kit tem 3 e-mails (10248813/10248814/
  // 10248815) e os outros dois também são automação — responder a qualquer um
  // deles entrava como reply legítima (falso rascunho), exatamente o mesmo
  // bug do e-mail 1.
  it("#7652: replies aos e-mails 2 e 3 da sequência do Kit também são ignoradas", () => {
    const threads = [
      {
        thread_id: "kit-2",
        subject: "Re: Você consegue diferenciar imagem real de imagem gerada?",
        from: "assinante@exemplo.com",
        body: "Não, qualify!",
      },
      {
        thread_id: "kit-3",
        subject: "Re: Por que a diar.ia.br pede apoio (e o que isso muda)",
        from: "assinante@exemplo.com",
        body: "Vou apoiar, como funciona?",
      },
    ];
    const { total, replies, automatedSubjectCount } = filterSubscriberReplies(threads);
    assert.equal(total, 2);
    assert.equal(automatedSubjectCount, 2, "os 3 e-mails da sequência do Kit batem a blacklist");
    assert.equal(replies.length, 0, "nenhuma reply da sequência vira rascunho");
  });

  it("#7652: variantes de caixa/acento/prefixo do assunto do Kit também batem", () => {
    for (const subject of [
      "Bem-vindo à diar.ia.br: isto é o que vem a seguir",
      "RES: BEM-VINDO À DIAR.IA.BR: ISTO É O QUE VEM A SEGUIR",
      "Fwd: Re: Bem-vindo à diar.ia.br: isto é o que vem a seguir",
      "Você consegue diferenciar imagem real de imagem gerada?",
      "fwd: res: por que a diar.ia.br pede apoio (e o que isso muda)",
    ]) {
      assert.ok(isAutomatedSubject(subject), `casou: "${subject}"`);
    }
  });

  // #7652: invariante — a blacklist do Kit não pode sumir sem quebrar um teste.
  // Se alguém remover uma entrada de AUTOMATED_SUBJECTS, todos os testes
  // ainda passam; estes assertions âncoram as entradas exatas pra a
  // regressão não ser silenciosa.
  it("#7652: invariante — as três entradas da sequência do Kit continuam na blacklist", () => {
    for (const subject of [
      "Bem-vindo à diar.ia.br: isto é o que vem a seguir",
      "Você consegue diferenciar imagem real de imagem gerada?",
      "Por que a diar.ia.br pede apoio (e o que isso muda)",
    ]) {
      assert.ok(isAutomatedSubject(subject), `a entrada do Kit sumiu em AUTOMATED_SUBJECTS: "${subject}"`);
    }
  });
});

// ── #4509: near-miss (possibleStaleAutomatedSubjects) ──────────────────────

describe("filterSubscriberReplies — near-miss de boas-vindas pós-rename (#4509)", () => {
  it("assunto 'bem-vindo' + marca renomeada (diar.ia.br) que NÃO bate a blacklist exata vira near-miss", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Bem-vindo(a) à diar.ia.br!", from: "leitor@x.com", body: "oi" },
    ];
    const { automatedSubjectCount, possibleStaleAutomatedSubjects, replies } = filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 0, "não bate a blacklist EXATA (marca mudou)");
    assert.equal(possibleStaleAutomatedSubjects.length, 1, "mas deveria acender o sinal de near-miss");
    assert.equal(possibleStaleAutomatedSubjects[0], "Re: Bem-vindo(a) à diar.ia.br!");
    // Near-miss é só um WARNING — nunca exclui a reply de verdade.
    assert.equal(replies.length, 1, "near-miss não deve excluir a reply de replies[]");
  });

  it("boas-vindas de OUTRA newsletter na mesma caixa (AYA Books) NÃO vira near-miss (sem fragmento de marca)", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Bem-vindo ao AYA Books", from: "leitor@x.com", body: "Legal, obrigado!" },
    ];
    const { possibleStaleAutomatedSubjects } = filterSubscriberReplies(threads);
    assert.deepEqual(possibleStaleAutomatedSubjects, []);
  });

  it("assunto que já bate a blacklist EXATA não duplica como near-miss", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Bem-vindo(a) à Diar.ia!", from: "leitor@x.com", body: "oi" },
    ];
    const { automatedSubjectCount, possibleStaleAutomatedSubjects } = filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 1);
    assert.deepEqual(possibleStaleAutomatedSubjects, [], "já excluído pela blacklist exata — não é 'near-miss'");
  });

  it("reply de edição normal (sem 'bem-vindo' no assunto) nunca vira near-miss", () => {
    const threads = [
      { thread_id: "1", subject: "Re: Diar.ia — 27/07", from: "leitor@x.com", body: "Gostei da edição!" },
    ];
    const { possibleStaleAutomatedSubjects } = filterSubscriberReplies(threads);
    assert.deepEqual(possibleStaleAutomatedSubjects, []);
  });

  it("#7652: assunto do Kit que JÁ bate a blacklist não vira near-miss (não duplica)", () => {
    const threads = [
      {
        thread_id: "1",
        subject: "Re: Bem-vindo à diar.ia.br: isto é o que vem a seguir",
        from: "leitor@x.com",
        body: "oi",
      },
    ];
    const { automatedSubjectCount, possibleStaleAutomatedSubjects, replies } =
      filterSubscriberReplies(threads);
    assert.equal(automatedSubjectCount, 1, "bate a blacklist atualizada — não é mais near-miss");
    assert.deepEqual(possibleStaleAutomatedSubjects, [], "já excluído pela blacklist exata");
    assert.equal(replies.length, 0, "fora de replies[]");
  });
});

// ── #9313: reply-to de campanha `pixel@diar.ia.br` ─────────────────────────

describe("filterSubscriberReplies — reply-to de campanha pixel@diar.ia.br (#9313)", () => {
  const campaignSubjects = ["OpenAI lança modelo que lê planilhas"];

  it("resposta de assinante da Brevo diária (to pixel@, assunto = campanha) → mantida", () => {
    const threads = [
      {
        thread_id: "1",
        subject: "Re: OpenAI lança modelo que lê planilhas",
        from: "leitora@empresa.com.br",
        to: "diar.ia.br <pixel@diar.ia.br>",
        body: "Gostei muito do destaque de hoje, obrigada pela curadoria.",
      },
    ];
    const r = filterSubscriberReplies(threads, { campaignSubjects });
    assert.equal(r.replies.length, 1);
    assert.equal(r.droppedByToCount, 0);
  });

  it("assunto com variação de prefixo/caixa/acento ainda casa (normalizeSubject)", () => {
    assert.ok(
      looksLikeSubscriberReply(
        { subject: "RES: Re: openai LANÇA modelo que lê planilhas", from: "x@y.com", to: "pixel@diar.ia.br" },
        { campaignSubjects },
      ),
    );
  });

  it("to pixel@ com assunto que NÃO é de campanha (correspondência pessoal) → descartada", () => {
    const r = filterSubscriberReplies(
      [{ thread_id: "2", subject: "Re: proposta de parceria", from: "comercial@agencia.com", to: "pixel@diar.ia.br" }],
      { campaignSubjects },
    );
    assert.equal(r.replies.length, 0);
    assert.equal(r.droppedByToCount, 1);
  });

  it("sem campaignSubjects, to pixel@ segue descartado (comportamento pré-#9313 preservado)", () => {
    const r = filterSubscriberReplies([
      { thread_id: "3", subject: "Re: OpenAI lança modelo que lê planilhas", from: "x@y.com", to: "pixel@diar.ia.br" },
    ]);
    assert.equal(r.droppedByToCount, 1);
  });

  it("assunto de campanha não libera to vjpixel@gmail.com (só reply-to de campanha)", () => {
    const r = filterSubscriberReplies(
      [{ thread_id: "4", subject: "Re: OpenAI lança modelo que lê planilhas", from: "x@y.com", to: "vjpixel@gmail.com" }],
      { campaignSubjects },
    );
    assert.equal(r.droppedByToCount, 1);
  });

  it("assunto de campanha vazio é ignorado (não libera thread com assunto só 'Re:')", () => {
    const r = filterSubscriberReplies(
      [{ thread_id: "5", subject: "Re:", from: "x@y.com", to: "pixel@diar.ia.br" }],
      { campaignSubjects: [""] },
    );
    assert.equal(r.droppedByToCount, 1);
  });
});

describe("campaign-reply-subjects (#9313)", () => {
  it("collectBrevoDiariaSubjects lê subject de _internal/brevo-diaria-published.json (nested), fail-soft", () => {
    const root = mkdtempSync(join(tmpdir(), "crs-9313-"));
    const ok = join(root, "2610", "261001", "_internal");
    mkdirSync(ok, { recursive: true });
    writeFileSync(join(ok, "brevo-diaria-published.json"), JSON.stringify({ campaign_id: 1, subject: "Assunto A" }));
    const bad = join(root, "2610", "261002", "_internal");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "brevo-diaria-published.json"), "{corrompido");
    mkdirSync(join(root, "2610", "261003"), { recursive: true }); // sem state
    assert.deepEqual(collectBrevoDiariaSubjects(root), ["Assunto A"]);
    assert.deepEqual(collectBrevoDiariaSubjects(join(root, "nao-existe")), []);
  });

  it("collectBrevoDiariaSubjects respeita maxEditions (mais recentes primeiro)", () => {
    const root = mkdtempSync(join(tmpdir(), "crs-9313-max-"));
    for (const [d, subj] of [["261001", "Velho"], ["261005", "Novo"]] as const) {
      const dir = join(root, "2610", d, "_internal");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "brevo-diaria-published.json"), JSON.stringify({ subject: subj }));
    }
    assert.deepEqual(collectBrevoDiariaSubjects(root, 1), ["Novo"]);
  });

  it("collectOnboardingSubjects lê `assunto:` dos snippets onboarding-{1,2,3}.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "crs-9313-onb-"));
    writeFileSync(join(dir, "onboarding-1.md"), '<!--\nassunto: "Bem-vinda à diar.ia.br"\n-->\n<p>oi</p>');
    writeFileSync(join(dir, "onboarding-3.md"), "<!-- sem assunto -->\n<p>x</p>");
    assert.deepEqual(collectOnboardingSubjects(dir), ["Bem-vinda à diar.ia.br"]);
  });

  it("CLI aceita --campaign-subjects e mantém a resposta endereçada a pixel@", () => {
    const dir = mkdtempSync(join(tmpdir(), "fsr-9313-cli-"));
    const inPath = join(dir, "in.json");
    const subjPath = join(dir, "subjects.json");
    writeFileSync(
      inPath,
      JSON.stringify([
        { thread_id: "a", subject: "Re: Clarice News de outubro", from: "leitora@z.com", to: "pixel@diar.ia.br", body: "Adorei a edição." },
      ]),
    );
    writeFileSync(subjPath, JSON.stringify(["Clarice News de outubro"]));
    const res = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath, "--campaign-subjects", subjPath],
      { encoding: "utf8", env: { ...process.env, KIT_API_KEY: "" } },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.replies.length, 1);
    assert.equal(out.droppedByToCount, 0);
  });
});

describe("#9792: --exclude-captured / previouslyCaptured (2ª passada de §0-replies no Stage 6)", () => {
  const morning = {
    thread_id: "t-manha",
    from: "Leitor <leitor@x.com>",
    to: "oi@news.diar.ia.br",
    subject: "Re: diar.ia.br — 06/10",
    date: "2026-10-06T10:00:00Z",
    body: "Achei o erro: Hugging Race",
  };
  const evening = {
    thread_id: "t-noite",
    from: "Noturno <nocturno@example.com>",
    to: "oi@news.diar.ia.br",
    subject: "Re: diar.ia.br — 06/10",
    date: "2026-10-06T22:00:00Z",
    body: 'O erro na edição de hoje é "Hugging Race" quando deveria ser "Hugging Face", na seção de Segurança.',
  };

  it("exclui a thread já processada (mesma thread_id + date) e mantém a que chegou depois", () => {
    const r = filterSubscriberReplies([morning, evening], { previouslyCaptured: [morning] });
    assert.deepEqual(
      r.replies.map((x) => x.thread_id),
      ["t-noite"],
    );
    assert.equal(r.alreadyProcessedCount, 1);
  });

  it("mesma thread com mensagem NOVA (date diferente) volta a ser processada", () => {
    const r = filterSubscriberReplies([{ ...morning, date: "2026-10-06T21:00:00Z" }], {
      previouslyCaptured: [morning],
    });
    assert.equal(r.replies.length, 1);
    assert.equal(r.alreadyProcessedCount, 0);
  });

  it("sem previouslyCaptured, alreadyProcessedCount = 0 e nada muda", () => {
    const r = filterSubscriberReplies([morning, evening]);
    assert.equal(r.replies.length, 2);
    assert.equal(r.alreadyProcessedCount, 0);
  });

  it("CLI: --exclude-captured lê a captura anterior; arquivo ausente não exclui nada", () => {
    const dir = mkdtempSync(join(tmpdir(), "fsr-9792-"));
    const inPath = join(dir, "late.json");
    const prevPath = join(dir, "early.json");
    writeFileSync(inPath, JSON.stringify([morning, evening]));
    writeFileSync(prevPath, JSON.stringify([morning]));
    const run = (prev: string) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath, "--exclude-captured", prev],
        { encoding: "utf8", env: { ...process.env, KIT_API_KEY: "" } },
      );
    const res = run(prevPath);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.replies.length, 1);
    assert.equal(out.alreadyProcessedCount, 1);
    assert.match(res.stderr, /🔁 1 thread\(s\) já processada\(s\)/);

    const res2 = run(join(dir, "nao-existe.json"));
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(JSON.parse(res2.stdout).replies.length, 2);
  });

  it("date em formatos diferentes (ISO vs RFC 2822) da mesma mensagem ainda casa", () => {
    const r = filterSubscriberReplies([{ ...morning, date: "Tue, 06 Oct 2026 10:00:00 +0000" }], {
      previouslyCaptured: [morning],
    });
    assert.equal(r.replies.length, 0);
    assert.equal(r.alreadyProcessedCount, 1);
  });

  it("mergeCapturedReplies une sem duplicar e preserva o que já estava no ledger", () => {
    const merged = mergeCapturedReplies([morning], [morning, evening]);
    assert.deepEqual(
      merged.map((x) => x.thread_id),
      ["t-manha", "t-noite"],
    );
  });

  // #9807: o ledger só é gravado DEPOIS do draft, num modo separado
  // (`--record-processed`) — nunca na hora do filtro.
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", ...args], {
      encoding: "utf8", env: { ...process.env, KIT_API_KEY: "" },
    });
  const setupStage6 = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const early = join(dir, "captured-replies.json");
    const pass = join(dir, "captured-replies-late-pass.json");
    const ledger = join(dir, "captured-replies-late.json");
    writeFileSync(early, JSON.stringify([morning]));
    const filter = () => runCli(["--in", pass, "--exclude-captured", `${early},${ledger}`]);
    const record = (extra: string[] = []) => runCli(["--in", pass, "--record-processed", ledger, ...extra]);
    const ids = (res: ReturnType<typeof runCli>) =>
      JSON.parse(res.stdout).replies.map((x: { thread_id: string }) => x.thread_id);
    return { pass, ledger, filter, record, ids };
  };

  it("#9807 regressão: filtro sem drafting não grava o ledger — na retomada a reply volta", () => {
    const { pass, ledger, filter, ids } = setupStage6("fsr-9807-crash-");
    writeFileSync(pass, JSON.stringify([morning, evening]));
    // 1ª execução: filtro roda, a sessão cai antes do passo 4 (sem --record-processed).
    const r1 = filter();
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(ids(r1), ["t-noite"]);
    assert.equal(existsSync(ledger), false, "o filtro não pode gravar o ledger antes do draft");
    // Retomada: a reply tardia tem que voltar.
    const r2 = filter();
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(ids(r2), ["t-noite"]);
    assert.equal(JSON.parse(r2.stdout).alreadyProcessedCount, 1);
  });

  it("#9807 regressão: o filtro do §6b-replies no playbook não grava ledger; o registro vem depois do passo 4", () => {
    const md = readFileSync(".claude/agents/orchestrator-stage-6.md", "utf8");
    const start = md.indexOf("### 6b-replies.");
    const end = md.indexOf("### 6b-site.");
    assert.ok(start >= 0 && end > start, "seção §6b-replies não encontrada");
    const section = md.slice(start, end);
    const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
    const filterBlock = blocks.find((b) => b.includes("--exclude-captured"));
    const recordBlock = blocks.find((b) => b.includes("--record-processed"));
    assert.ok(filterBlock, "comando de filtro ausente");
    assert.ok(recordBlock, "comando --record-processed ausente");
    assert.doesNotMatch(filterBlock, /--accumulate-into|--record-processed/);
    assert.match(recordBlock, /--record-processed \{EDITION_DIR\}\/_internal\/captured-replies-late\.json/);
    assert.ok(section.indexOf(filterBlock) < section.indexOf(recordBlock));
    assert.match(section, /DEPOIS do passo 4/);
  });

  it("CLI: re-execução do Stage 6 não re-rascunha a captura tardia registrada após o draft (--record-processed)", () => {
    const { pass, ledger, filter, record, ids } = setupStage6("fsr-9807-rerun-");
    // 1ª execução do Stage 6: chega a reply da noite, é rascunhada e registrada.
    writeFileSync(pass, JSON.stringify([morning, evening]));
    const r1 = filter();
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(ids(r1), ["t-noite"]);
    const rec1 = record();
    assert.equal(rec1.status, 0, rec1.stderr);
    assert.equal(rec1.stdout, "", "--record-processed não imprime o resultado do filtro");
    // 2ª execução (retomada): a mesma captura + uma reply nova.
    const later = { ...evening, thread_id: "t-madrugada", date: "2026-10-07T02:00:00Z" };
    writeFileSync(pass, JSON.stringify([morning, evening, later]));
    const r2 = filter();
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(ids(r2), ["t-madrugada"]);
    assert.equal(JSON.parse(r2.stdout).alreadyProcessedCount, 2);
    assert.equal(record().status, 0);
    assert.deepEqual(
      JSON.parse(readFileSync(ledger, "utf8")).map((x: { thread_id: string }) => x.thread_id),
      ["t-manha", "t-noite", "t-madrugada"],
    );
  });

  it("CLI: --thread-ids registra só as threads tratadas; a não tratada volta na retomada", () => {
    const { pass, ledger, filter, record, ids } = setupStage6("fsr-9807-ids-");
    const other = { ...evening, thread_id: "t-outra", date: "2026-10-06T23:00:00Z" };
    writeFileSync(pass, JSON.stringify([evening, other]));
    // draft de t-outra falhou: só t-noite foi tratada.
    const rec = record(["--thread-ids", "t-noite,t-inexistente"]);
    assert.equal(rec.status, 0, rec.stderr);
    assert.match(rec.stderr, /t-inexistente/);
    assert.deepEqual(
      JSON.parse(readFileSync(ledger, "utf8")).map((x: { thread_id: string }) => x.thread_id),
      ["t-noite"],
    );
    assert.deepEqual(ids(filter()), ["t-outra"]);
  });

  it("CLI: --accumulate-into (gravava o ledger antes do draft) aborta com exit 2 e não grava nada", () => {
    const { pass, ledger } = setupStage6("fsr-9807-legacy-");
    writeFileSync(pass, JSON.stringify([evening]));
    const res = runCli(["--in", pass, "--accumulate-into", ledger]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--record-processed/);
    assert.equal(existsSync(ledger), false);
  });

  it("selectProcessedThreads: sem ids devolve a passada inteira; com ids filtra por thread_id", () => {
    assert.deepEqual(selectProcessedThreads([morning, evening]), [morning, evening]);
    assert.deepEqual(selectProcessedThreads([morning, evening, { from: "x" }], ["t-noite"]), [evening]);
    assert.deepEqual(selectProcessedThreads([morning], []), []);
  });
});
