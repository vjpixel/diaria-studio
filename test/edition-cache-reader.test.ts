/**
 * test/edition-cache-reader.test.ts (#6187 item 3)
 *
 * Cobre a camada de leitura unificada Beehiiv → Kit: normalização de cada
 * origem pro shape comum, merge ordenado por data (inclusive quando as duas
 * origens têm edições no mesmo dia — determinismo, não uma "ordem certa"
 * que não existe), e os dois modos de diretório ausente (Beehiiv = erro
 * real; Kit = `[]`, estado esperado hoje).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  normalizeBeehiivPost,
  normalizeKitBroadcast,
  normalizeKitClick,
  mergeEditionsByDate,
  loadBeehiivCache,
  loadKitCache,
  loadUnifiedEditionCache,
  editorialDate,
  isPublicEdition,
  filterPublicEditionsWithWarning,
  nonPublicEditionReason,
  KIT_STATUS_TO_BEEHIIV_STATUS,
  DEFAULT_BEEHIIV_POSTS_DIR,
  type UnifiedCachedPost,
  type UnifiedClickStats,
} from "../scripts/lib/shared/edition-cache-reader.ts";

describe("normalizeBeehiivPost", () => {
  it("passthrough dos campos já no vocabulário certo + origin", () => {
    const raw = {
      slug: "post-x",
      title: "Título",
      subtitle: "Sub",
      subject: "Assunto",
      web_url: "https://diar.ia.br/p/post-x",
      publish_date: 1_700_000_000,
      status: "confirmed",
      thumbnail_url: "https://img/x.jpg",
      content: { free: { web: "<p>corpo</p>" } },
    };
    const got = normalizeBeehiivPost(raw);
    // `displayed_date` entrou no shape em #7569 (passthrough, ausente aqui).
    assert.deepEqual(got, { origin: "beehiiv", ...raw, displayed_date: undefined, stats: undefined });
  });

  it("passa `displayed_date` adiante (#7569) — data editorial das edições importadas", () => {
    const got = normalizeBeehiivPost({
      slug: "post-x",
      publish_date: 1_756_944_000, // 04/09/2025, o dia da importação em bloco
      displayed_date: 1_756_252_800, // 27/08/2025, a data editorial real
    });
    assert.equal(got.displayed_date, 1_756_252_800);
  });

  it("editorialDate prefere displayed_date; sem ele, cai em publish_date (#7569)", () => {
    assert.equal(editorialDate({ displayed_date: 10, publish_date: 20 }), 10);
    assert.equal(editorialDate({ publish_date: 20 }), 20);
    assert.equal(editorialDate({ displayed_date: null, publish_date: 20 }), 20);
    assert.equal(editorialDate({}), undefined, "rascunho sem data nenhuma nunca vira uma data inventada");
  });

  it("passa `stats.clicks` adiante sem transformação (#6185) — Beehiiv já escreve no vocabulário certo", () => {
    const stats = {
      email: { unique_opens: 500 },
      clicks: [
        { url: "https://exemplo.com/x", email: { unique_clicks: 3, unique_verified_clicks: 2, verified_clicks: 2 } },
      ],
      enrichment_state: "enriched_n",
    };
    const got = normalizeBeehiivPost({ slug: "post-x", stats });
    assert.deepEqual(got.stats, stats);
  });

  it("campos ausentes viram undefined, não lança", () => {
    const got = normalizeBeehiivPost({});
    assert.equal(got.origin, "beehiiv");
    assert.equal(got.slug, undefined);
    assert.equal(got.publish_date, undefined);
  });
});

describe("normalizeKitBroadcast", () => {
  const baseSummary = {
    id: 42,
    subject: "Assunto Kit",
    send_at: null,
    status: "completed" as const,
    public: true,
    published_at: "2026-08-20T09:00:00Z",
    created_at: "2026-08-20T08:00:00Z",
    preview_text: null,
    description: "Prévia curta",
    thumbnail_alt: null,
    thumbnail_url: "https://img/kit.jpg",
    publication_id: 1,
  };

  it("popula `title` com o subject — consumidor de hub lê post.title SEM fallback", () => {
    // Regressão do achado do self-review no PR #6228 (rodada overnight
    // 260826): a versão original deixava `title: undefined` assumindo que os
    // consumidores fazem `title ?? subject`. `collectHubSources` não faz —
    // monta `[post.title, ...].filter(Boolean)`, então `undefined` some e a
    // edição inteira fica fora do matching de hub/entidade, em silêncio.
    const got = normalizeKitBroadcast(baseSummary);
    assert.equal(got.title, "Assunto Kit");
    assert.ok(got.title, "title nunca pode ser vazio/undefined pra post do Kit");
  });

  it("o par (title, subject) sobrevive ao filter(Boolean) que o consumidor aplica", () => {
    // Reproduz literalmente a expressão de `collectHubSources`, pra que este
    // teste quebre se o consumidor OU a normalização mudarem de forma
    // incompatível — e não só se este campo mudar.
    const got = normalizeKitBroadcast(baseSummary);
    const destaques = [got.title, ...(got.subtitle ? got.subtitle.split("|").map((x) => x.trim()) : [])].filter(
      (x): x is string => Boolean(x),
    );
    assert.ok(destaques.length > 0, "edição de origem Kit não pode sair com zero destaques");
    assert.equal(destaques[0], "Assunto Kit");
  });

  it("mapeia status completed -> confirmed (achado central da normalização)", () => {
    const got = normalizeKitBroadcast(baseSummary);
    assert.equal(got.status, "confirmed");
  });

  it("preserva status não-completed sem alterar", () => {
    for (const s of ["draft", "scheduled", "sending", "aborted"] as const) {
      const got = normalizeKitBroadcast({ ...baseSummary, status: s });
      assert.equal(got.status, s);
    }
  });

  it("public_url presente vira web_url + slug derivado do path", () => {
    const got = normalizeKitBroadcast({ ...baseSummary, public_url: "https://diar.ia.br/kit/algum-slug" });
    assert.equal(got.web_url, "https://diar.ia.br/kit/algum-slug");
    assert.equal(got.slug, "algum-slug");
  });

  it("public_url AUSENTE nunca lança e deixa web_url/slug undefined (#6096)", () => {
    const got = normalizeKitBroadcast(baseSummary); // sem public_url
    assert.equal(got.web_url, undefined);
    assert.equal(got.slug, undefined);
  });

  it("public_url vazio/inválido não lança, slug fica undefined", () => {
    const got = normalizeKitBroadcast({ ...baseSummary, public_url: "" });
    assert.equal(got.slug, undefined);
    const got2 = normalizeKitBroadcast({ ...baseSummary, public_url: "not a url" });
    assert.equal(got2.slug, undefined);
  });

  it("published_at ISO vira publish_date em Unix seconds", () => {
    const got = normalizeKitBroadcast(baseSummary);
    assert.equal(got.publish_date, Math.floor(Date.parse("2026-08-20T09:00:00Z") / 1000));
  });

  it("published_at ausente cai pro send_at", () => {
    const got = normalizeKitBroadcast({ ...baseSummary, published_at: null, send_at: "2026-08-21T12:00:00Z" });
    assert.equal(got.publish_date, Math.floor(Date.parse("2026-08-21T12:00:00Z") / 1000));
  });

  it("published_at e send_at ausentes -> publish_date undefined, nunca NaN", () => {
    const got = normalizeKitBroadcast({ ...baseSummary, published_at: null, send_at: null });
    assert.equal(got.publish_date, undefined);
  });

  it("content string vira content.free.web; content null/ausente vira undefined", () => {
    const got = normalizeKitBroadcast({ ...baseSummary, content: "<p>oi</p>" });
    assert.equal(got.content?.free?.web, "<p>oi</p>");
    const got2 = normalizeKitBroadcast({ ...baseSummary, content: null });
    assert.equal(got2.content, undefined);
  });

  it("KIT_STATUS_TO_BEEHIIV_STATUS cobre os 5 status documentados da API", () => {
    assert.deepEqual(Object.keys(KIT_STATUS_TO_BEEHIIV_STATUS).sort(), [
      "aborted",
      "completed",
      "draft",
      "scheduled",
      "sending",
    ]);
  });

  it("sem `clicks` no raw file, stats fica undefined (nenhum escritor do cache Kit existe ainda)", () => {
    const got = normalizeKitBroadcast(baseSummary);
    assert.equal(got.stats, undefined);
  });

  it("propaga `public` sem transformação (#6184 — discriminador de edição real vs probe/teste)", () => {
    // gen-archive-pages.ts (#6184) filtra sobre este campo antes de gerar
    // página de acervo pra um broadcast Kit — se este passthrough quebrar,
    // probe/piloto/test-send voltariam a ficar indistinguíveis de edição
    // real neste módulo (mesmo risco que #6362 item 2 já documentou pro
    // lado da leitura REST ao vivo).
    assert.equal(normalizeKitBroadcast({ ...baseSummary, public: true }).public, true);
    assert.equal(normalizeKitBroadcast({ ...baseSummary, public: false }).public, false);
  });

  it("com `stats.emails_opened` no raw file, stats.email.unique_opens é populado (#6344)", () => {
    const got = normalizeKitBroadcast({
      ...baseSummary,
      stats: {
        recipients: 100,
        open_rate: 40,
        emails_opened: 40,
        click_rate: 10,
        unsubscribe_rate: 0,
        unsubscribes: 0,
        total_clicks: 12,
        show_total_clicks: true,
        status: "completed",
        progress: 100,
        open_tracking_disabled: false,
        click_tracking_disabled: false,
      },
    });
    assert.deepEqual(got.stats, { email: { unique_opens: 40, recipients: 100, ctr_pct: 10, unsubscribes: 0 } });
  });

  it("com `stats` E `clicks` no raw file, os dois convivem no mesmo objeto stats (#6344)", () => {
    const got = normalizeKitBroadcast({
      ...baseSummary,
      stats: {
        recipients: 100,
        open_rate: 40,
        emails_opened: 40,
        click_rate: 10,
        unsubscribe_rate: 0,
        unsubscribes: 0,
        total_clicks: 12,
        show_total_clicks: true,
        status: "completed",
        progress: 100,
        open_tracking_disabled: false,
        click_tracking_disabled: false,
      },
      clicks: [
        { id: 1, url: "https://exemplo.com/a", unique_clicks: 5, click_to_delivery_rate: 0.1, click_to_open_rate: 0.4 },
      ],
    });
    assert.deepEqual(got.stats, {
      email: { unique_opens: 40, recipients: 100, ctr_pct: 10, unsubscribes: 0 },
      clicks: [
        {
          url: "https://exemplo.com/a",
          email: {
            unique_clicks: 5,
            unique_verified_clicks: 5,
            verified_clicks: 5,
            click_rate: 0.4,
            click_rate_verified: 0.4,
          },
        },
      ],
    });
  });

  it("emails_opened=0 (broadcast sem nenhuma abertura) ainda populate unique_opens=0, não omite o campo", () => {
    const got = normalizeKitBroadcast({
      ...baseSummary,
      stats: {
        recipients: 5,
        open_rate: 0,
        emails_opened: 0,
        click_rate: 0,
        unsubscribe_rate: 0,
        unsubscribes: 0,
        total_clicks: 0,
        show_total_clicks: true,
        status: "completed",
        progress: 100,
        open_tracking_disabled: false,
        click_tracking_disabled: false,
      },
    });
    assert.deepEqual(got.stats, { email: { unique_opens: 0, recipients: 5, ctr_pct: 0, unsubscribes: 0 } });
  });

  it("com `clicks` no raw file, stats.clicks normaliza cada item (#6185)", () => {
    const got = normalizeKitBroadcast({
      ...baseSummary,
      clicks: [
        { id: 1, url: "https://exemplo.com/a", unique_clicks: 5, click_to_delivery_rate: 0.1, click_to_open_rate: 0.4 },
      ],
    });
    assert.deepEqual(got.stats, {
      clicks: [
        {
          url: "https://exemplo.com/a",
          email: {
            unique_clicks: 5,
            unique_verified_clicks: 5,
            verified_clicks: 5,
            click_rate: 0.4,
            click_rate_verified: 0.4,
          },
        },
      ],
    });
  });
});

describe("normalizeKitBroadcast — stats agregado (recipients/ctr_pct/unsubscribes, #6186)", () => {
  const baseSummary = {
    id: 42,
    subject: "Assunto Kit",
    send_at: null,
    status: "completed" as const,
    public: true,
    published_at: "2026-08-20T09:00:00Z",
    created_at: "2026-08-20T08:00:00Z",
    preview_text: null,
    description: "Prévia curta",
    thumbnail_alt: null,
    thumbnail_url: "https://img/kit.jpg",
    publication_id: 1,
  };

  it("recipients/unsubscribes são passthrough direto de b.stats", () => {
    const got = normalizeKitBroadcast({
      ...baseSummary,
      stats: {
        recipients: 585,
        open_rate: 40,
        emails_opened: 234,
        click_rate: 12.5,
        unsubscribe_rate: 0.5,
        unsubscribes: 3,
        total_clicks: 90,
        show_total_clicks: true,
        status: "completed",
        progress: 100,
        open_tracking_disabled: false,
        click_tracking_disabled: false,
      },
    });
    assert.equal(got.stats?.email?.recipients, 585);
    assert.equal(got.stats?.email?.unsubscribes, 3);
  });

  it("ctr_pct usa kitBroadcastCtrPct (click_rate do Kit), nunca recalcula a partir de total_clicks/recipients", () => {
    // Fixture medida ao vivo (kit-client.ts docstring, broadcast 25609304,
    // piloto Patronos 26/08/2026): recipients=5, emails_opened=3,
    // total_clicks=3, click_rate=40.0. As duas fórmulas ingênuas
    // (total_clicks/recipients=60, total_clicks/emails_opened=100) NÃO
    // batem — só `click_rate` cru (via kitBroadcastCtrPct) é o valor certo.
    const got = normalizeKitBroadcast({
      ...baseSummary,
      stats: {
        recipients: 5,
        open_rate: 60,
        emails_opened: 3,
        click_rate: 40.0,
        unsubscribe_rate: 0,
        unsubscribes: 0,
        total_clicks: 3,
        show_total_clicks: true,
        status: "completed",
        progress: 100,
        open_tracking_disabled: false,
        click_tracking_disabled: false,
      },
    });
    assert.equal(got.stats?.email?.ctr_pct, 40.0);
    assert.notEqual(got.stats?.email?.ctr_pct, (3 / 5) * 100, "não pode bater com total_clicks/recipients (60)");
    assert.notEqual(
      got.stats?.email?.ctr_pct,
      (3 / 3) * 100,
      "não pode bater com total_clicks/emails_opened (click-to-open, 100)",
    );
  });

  it("Proxy que lança ao acessar click_rate direto — normalizeKitBroadcast só o lê via kitBroadcastCtrPct", () => {
    // kitBroadcastCtrPct É a função que lê click_rate — o objetivo aqui é
    // provar que normalizeKitBroadcast não tem uma 2ª leitura solta da
    // chave em paralelo (ex: pra recalcular algo diferente de ctr_pct).
    let accessCount = 0;
    const rawStats = {
      recipients: 100,
      open_rate: 40,
      emails_opened: 40,
      unsubscribe_rate: 0,
      unsubscribes: 0,
      total_clicks: 10,
      show_total_clicks: true,
      status: "completed",
      progress: 100,
      open_tracking_disabled: false,
      click_tracking_disabled: false,
    };
    const statsProxy = new Proxy(
      { ...rawStats, click_rate: 10 },
      {
        get(target, prop, receiver) {
          if (prop === "click_rate") accessCount++;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const got = normalizeKitBroadcast({ ...baseSummary, stats: statsProxy as unknown as typeof rawStats & { click_rate: number } });
    assert.equal(accessCount, 1, "click_rate deveria ser lido exatamente 1x, dentro de kitBroadcastCtrPct");
    assert.equal(got.stats?.email?.ctr_pct, 10);
  });

  it("sem `stats` no raw file, recipients/ctr_pct/unsubscribes ficam ausentes (não 0 inventado)", () => {
    const got = normalizeKitBroadcast(baseSummary);
    assert.equal(got.stats, undefined);
  });
});

describe("normalizeKitClick (#6185 — clique real confirmado contra broadcast 25609304)", () => {
  it("mapeia url/unique_clicks direto; sem distinção verified/unverified, usa unique_clicks pros 3 campos", () => {
    // Amostra real — test/fixtures/kit-broadcast-click-6185.json
    const got = normalizeKitClick({
      id: 1881132950,
      url: "https://www.beehiiv.com?via=Diaria",
      unique_clicks: 1,
      click_to_delivery_rate: 0.2,
      click_to_open_rate: 0.5,
    });
    assert.deepEqual(got, {
      url: "https://www.beehiiv.com?via=Diaria",
      email: {
        unique_clicks: 1,
        unique_verified_clicks: 1,
        verified_clicks: 1,
        click_rate: 0.5,
        click_rate_verified: 0.5,
      },
    });
  });

  it("unique_clicks=0 (link sem clique) não vira undefined/NaN em nenhum campo", () => {
    const got = normalizeKitClick({
      id: 2,
      url: "https://exemplo.com/sem-clique",
      unique_clicks: 0,
      click_to_delivery_rate: 0,
      click_to_open_rate: 0,
    });
    assert.equal(got.email.unique_clicks, 0);
    assert.equal(got.email.unique_verified_clicks, 0);
    assert.equal(got.email.verified_clicks, 0);
  });
});

describe("mergeEditionsByDate", () => {
  const p = (over: Partial<UnifiedCachedPost>): UnifiedCachedPost => ({ origin: "beehiiv", ...over });

  it("ordena por publish_date descendente, cruzando as duas origens", () => {
    const beehiiv = [p({ slug: "b-old", publish_date: 1000 }), p({ slug: "b-new", publish_date: 3000 })];
    const kit = [p({ origin: "kit", slug: "k-mid", publish_date: 2000 })];
    const merged = mergeEditionsByDate(beehiiv, kit);
    assert.deepEqual(
      merged.map((e) => e.slug),
      ["b-new", "k-mid", "b-old"],
    );
  });

  it("mesmo dia, origens diferentes: determinístico independente da ordem de input", () => {
    const beehiiv = [p({ slug: "same-day", publish_date: 5000 })];
    const kit = [p({ origin: "kit", slug: "same-day", publish_date: 5000 })];
    const a = mergeEditionsByDate(beehiiv, kit);
    const b = mergeEditionsByDate([...beehiiv], [...kit]); // mesma entrada, novo array
    assert.deepEqual(
      a.map((e) => e.origin),
      b.map((e) => e.origin),
    );
    // beehiiv antes de kit no desempate alfabético declarado
    assert.deepEqual(
      a.map((e) => e.origin),
      ["beehiiv", "kit"],
    );
  });

  it("publish_date ausente vai sempre por último, nunca tratado como 0/mais recente", () => {
    const beehiiv = [p({ slug: "sem-data" }), p({ slug: "antiga", publish_date: 1 })];
    const merged = mergeEditionsByDate(beehiiv, []);
    assert.deepEqual(
      merged.map((e) => e.slug),
      ["antiga", "sem-data"],
    );
  });

  it("array vazio de um dos lados não quebra o merge", () => {
    const merged = mergeEditionsByDate([p({ slug: "x", publish_date: 1 })], []);
    assert.equal(merged.length, 1);
  });
});

describe("isPublicEdition (#8233 — consumidores de loadUnifiedEditionCache que precisam filtrar)", () => {
  it("slug ausente/vazio nunca é público", () => {
    assert.equal(isPublicEdition({ slug: undefined }), false);
    assert.equal(isPublicEdition({ slug: "" }), false);
  });

  it("envio de teste do Stage 5 (prefixo teste-) não é público", () => {
    assert.equal(isPublicEdition({ slug: "teste-260715" }), false);
  });

  it("variante Patronos (sufixo -patronos) não é público", () => {
    assert.equal(isPublicEdition({ slug: "260715-uma-edicao-patronos" }), false);
  });

  it("edição normal é pública", () => {
    assert.equal(isPublicEdition({ slug: "260715-uma-edicao-normal" }), true);
  });

  it("'patronos' no MEIO do slug (não como sufixo) continua público — só sufixo exato exclui", () => {
    assert.equal(isPublicEdition({ slug: "260715-sobre-patronos-de-ia" }), true);
  });

  it("prefixo 'teste' que não é seguido de hífen (edição real cujo título começa com Teste) continua público", () => {
    // Achado documentado na própria docstring de isPublicEdition/#8233: o
    // filtro é por PREFIXO `teste-`, não por qualquer ocorrência de "teste"
    // — um slug como "testemunhas-de-ia" não bate a regex `^teste-`.
    assert.equal(isPublicEdition({ slug: "testemunhas-de-ia-260715" }), true);
  });
});

describe("filterPublicEditionsWithWarning (#8233 — isPublicEdition + aviso agregado no stderr, réplica do padrão de generate-hub-sources.ts)", () => {
  it("filtra teste-*/-patronos, mantém edição normal, e imprime 1 warning agregado no stderr", () => {
    const posts = [
      { slug: "260715-normal" },
      { slug: "teste-260715" },
      { slug: "260715-normal-patronos" },
    ];
    const originalWrite = process.stderr.write;
    const written: string[] = [];
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const kept = filterPublicEditionsWithWarning(posts, "teste-label");
      assert.deepEqual(kept.map((p) => p.slug), ["260715-normal"]);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(written.length, 1);
    assert.match(written[0], /\[teste-label\]/);
    assert.match(written[0], /teste-260715/);
    assert.match(written[0], /260715-normal-patronos/);
  });

  it("#12469: post sem slug não é rotulado como teste/Patronos — separa kit-nao-publico (contagem + amostra) de sem-slug (listado por data + título)", () => {
    const kitNaoPublico = Array.from({ length: 5 }, (_, i) => ({
      slug: undefined,
      public: false,
      subject: `Você está dentro ${i}`,
      publish_date: Date.UTC(2026, 10, 1 + i, 12) / 1000,
    }));
    const posts = [
      { slug: "260715-normal" },
      { slug: "teste-260715" },
      { slug: undefined, title: "Edição real sem slug", publish_date: Date.UTC(2026, 10, 3, 9) / 1000 },
      ...kitNaoPublico,
    ];
    const originalWrite = process.stderr.write;
    const written: string[] = [];
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let kept: typeof posts;
    try {
      kept = filterPublicEditionsWithWarning(posts, "teste-label");
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.deepEqual(kept.map((p) => p.slug), ["260715-normal"]);
    assert.equal(written.length, 1);
    const msg = written[0];
    assert.match(msg, /7 edição\(ões\) excluída\(s\)/);
    assert.match(msg, /1 envio\(s\) de teste do Stage 5 \/ variante Patronos: teste-260715/);
    assert.match(msg, /1 post\(s\) SEM SLUG e sem public:false que explique: 2026-11-03 "Edição real sem slug"/);
    assert.match(msg, /5 broadcast\(s\) Kit sem página pública/);
    assert.match(msg, /2026-11-01 "Você está dentro 0"/);
    assert.match(msg, /\(\+2\)/);
    // A amostra é capada: o 4º/5º broadcast não aparecem pelo nome.
    assert.doesNotMatch(msg, /Você está dentro 3/);
    assert.doesNotMatch(msg, /\(sem slug\)/);
  });

  it("#12469: nonPublicEditionReason nomeia o motivo e é a mesma decisão de isPublicEdition", () => {
    assert.equal(nonPublicEditionReason({ slug: undefined, public: false }), "kit-nao-publico");
    assert.equal(nonPublicEditionReason({ slug: "" }), "sem-slug");
    assert.equal(nonPublicEditionReason({ slug: undefined, public: true }), "sem-slug");
    assert.equal(nonPublicEditionReason({ slug: "teste-260715" }), "teste");
    assert.equal(nonPublicEditionReason({ slug: "260715-x-patronos" }), "patronos");
    assert.equal(nonPublicEditionReason({ slug: "260715-normal" }), null);
    for (const p of [{ slug: undefined, public: false }, { slug: "teste-1" }, { slug: "260715-normal" }]) {
      assert.equal(isPublicEdition(p), nonPublicEditionReason(p) === null);
    }
  });

  it("#17145: edição real com título começando em 'Teste' é pública; envio de teste segue fora", () => {
    const normalize = (subject: string, slug: string, isPublic: boolean) =>
      normalizeKitBroadcast({
        id: 1,
        subject,
        status: "completed",
        published_at: "2026-12-23T09:00:00Z",
        public: isPublic,
        public_url: `https://diar.ia.br/p/${slug}`,
      } as Parameters<typeof normalizeKitBroadcast>[0]);

    // 261223
    const real = normalize(
      "Teste: chatbot elogia segredo de falsa adolescente",
      "teste-chatbot-elogia-segredo-de-falsa-adolescente",
      true,
    );
    assert.equal(nonPublicEditionReason(real), null);

    // Envio de teste real do cache (26/08/2026).
    const teste = normalize(
      "[teste] Seu chatbot pode ter lido propaganda israelense",
      "teste-seu-chatbot-pode-ter-lido-propaganda-israele",
      false,
    );
    assert.equal(nonPublicEditionReason(teste), "teste");

    // Qualquer um dos dois sinais sozinho já barra.
    assert.equal(nonPublicEditionReason({ ...teste, public: true }), "teste");
    assert.equal(nonPublicEditionReason({ ...real, public: false }), "teste");
    // Sem assunto/título não há como confirmar que é edição.
    assert.equal(nonPublicEditionReason({ slug: real.slug, public: true }), "teste");
  });

  it("sem nada a excluir, não imprime warning nenhum", () => {
    const posts = [{ slug: "260715-normal" }];
    const originalWrite = process.stderr.write;
    let called = false;
    process.stderr.write = ((chunk: string) => {
      called = true;
      return true;
    }) as typeof process.stderr.write;
    try {
      const kept = filterPublicEditionsWithWarning(posts, "teste-label");
      assert.equal(kept.length, 1);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(called, false);
  });
});

describe("loadBeehiivCache / loadKitCache / loadUnifiedEditionCache (I/O real, dirs temporárias)", () => {
  it("loadBeehiivCache lança se o diretório não existir (fonte primária, erro real)", () => {
    const missing = join(tmpdir(), "diaria-6187-missing-beehiiv-never-created");
    assert.throws(() => loadBeehiivCache(missing), /ausente/);
  });

  it("loadKitCache devolve [] se o diretório não existir (Kit ainda não populado, não é erro)", () => {
    const missing = join(tmpdir(), "diaria-6187-missing-kit-never-created");
    assert.deepEqual(loadKitCache(missing), []);
  });

  it("loadBeehiivCache lê e normaliza os arquivos do diretório, ignora index.json, isola falha por-arquivo", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-6187-beehiiv-"));
    try {
      writeFileSync(
        join(dir, "post_1.json"),
        JSON.stringify({ slug: "a", publish_date: 100, status: "confirmed" }),
      );
      writeFileSync(join(dir, "post_2.json"), "{ isto não é json válido");
      writeFileSync(join(dir, "index.json"), JSON.stringify([{ id: "x" }])); // deve ser ignorado
      const posts = loadBeehiivCache(dir);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].slug, "a");
      assert.equal(posts[0].origin, "beehiiv");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadBeehiivCache ignora cópias de conflito -safeBackup- do OneDrive (#7101/#7103 — sem isso, o post conta 2x)", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-7101-beehiiv-safebackup-"));
    try {
      writeFileSync(
        join(dir, "post_78ed9837.json"),
        JSON.stringify({ slug: "a", publish_date: 100, status: "confirmed" }),
      );
      writeFileSync(
        join(dir, "post_78ed9837-300-safeBackup-0001.json"),
        JSON.stringify({ slug: "a", publish_date: 100, status: "confirmed" }),
      );
      const posts = loadBeehiivCache(dir);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].slug, "a");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadKitCache ignora cópias de conflito -safeBackup- do OneDrive (mesmo guard do lado Beehiiv)", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-7101-kit-safebackup-"));
    try {
      const raw = {
        id: 1,
        subject: "Edição Kit",
        status: "completed",
        published_at: "2026-08-25T09:00:00Z",
        public_url: "https://diar.ia.br/kit/edicao-kit",
      };
      writeFileSync(join(dir, "broadcast_1.json"), JSON.stringify(raw));
      writeFileSync(join(dir, "broadcast_1-neo-safeBackup-0001.json"), JSON.stringify(raw));
      const posts = loadKitCache(dir);
      assert.equal(posts.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadKitCache lê e normaliza os arquivos do diretório", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-6187-kit-"));
    try {
      writeFileSync(
        join(dir, "broadcast_1.json"),
        JSON.stringify({
          id: 1,
          subject: "Edição Kit",
          status: "completed",
          published_at: "2026-08-25T09:00:00Z",
          public_url: "https://diar.ia.br/kit/edicao-kit",
        }),
      );
      const posts = loadKitCache(dir);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].origin, "kit");
      assert.equal(posts[0].status, "confirmed");
      assert.equal(posts[0].slug, "edicao-kit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadUnifiedEditionCache funde os dois caches reais e ordena por data cruzando o cutover", () => {
    const beehiivDir = mkdtempSync(join(tmpdir(), "diaria-6187-unified-beehiiv-"));
    const kitDir = mkdtempSync(join(tmpdir(), "diaria-6187-unified-kit-"));
    try {
      // 3 edições Beehiiv "antigas" (pré-cutover)
      writeFileSync(
        join(beehiivDir, "post_1.json"),
        JSON.stringify({ slug: "beehiiv-antiga-1", publish_date: 1_690_000_000, status: "confirmed" }),
      );
      writeFileSync(
        join(beehiivDir, "post_2.json"),
        JSON.stringify({ slug: "beehiiv-antiga-2", publish_date: 1_695_000_000, status: "confirmed" }),
      );
      // 1 edição Kit "nova" (pós-cutover), mais recente que as duas Beehiiv
      writeFileSync(
        join(kitDir, "broadcast_1.json"),
        JSON.stringify({
          id: 9,
          subject: "Edição pós-cutover",
          status: "completed",
          published_at: "2026-08-25T09:00:00Z",
          public_url: "https://diar.ia.br/kit/pos-cutover",
        }),
      );
      const merged = loadUnifiedEditionCache({ beehiivPostsDir: beehiivDir, kitBroadcastsDir: kitDir });
      assert.deepEqual(
        merged.map((e) => e.slug),
        ["pos-cutover", "beehiiv-antiga-2", "beehiiv-antiga-1"],
      );
      assert.deepEqual(
        merged.map((e) => e.origin),
        ["kit", "beehiiv", "beehiiv"],
      );
      // todas confirmadas — nenhum consumidor filtrando status==="confirmed" perde a edição Kit
      assert.ok(merged.every((e) => e.status === "confirmed"));
    } finally {
      rmSync(beehiivDir, { recursive: true, force: true });
      rmSync(kitDir, { recursive: true, force: true });
    }
  });

  it("loadUnifiedEditionCache com só Beehiiv (Kit ainda não populado) devolve só as edições Beehiiv, sem erro", () => {
    const beehiivDir = mkdtempSync(join(tmpdir(), "diaria-6187-unified-beehiiv-only-"));
    const kitDirNeverCreated = join(tmpdir(), "diaria-6187-kit-never-created-for-this-test");
    try {
      writeFileSync(
        join(beehiivDir, "post_1.json"),
        JSON.stringify({ slug: "x", publish_date: 1, status: "confirmed" }),
      );
      const merged = loadUnifiedEditionCache({
        beehiivPostsDir: beehiivDir,
        kitBroadcastsDir: kitDirNeverCreated,
      });
      assert.equal(merged.length, 1);
      assert.equal(merged[0].origin, "beehiiv");
    } finally {
      rmSync(beehiivDir, { recursive: true, force: true });
    }
  });
});

describe("UnifiedClickStats.email.spam_reports (#7182)", () => {
  it("fixture Beehiiv com stats.email.spam_reports sai TIPADA — antes do fix, este literal não compilava (excess property em UnifiedClickStats)", () => {
    const stats: UnifiedClickStats = {
      email: { unique_opens: 500, recipients: 1000, unsubscribes: 3, spam_reports: 1 },
    };
    const got = normalizeBeehiivPost({ slug: "post-x", stats });
    // passthrough — o campo novo não é descartado nem transformado.
    assert.deepEqual(got.stats, stats);
    assert.equal(got.stats?.email?.spam_reports, 1);
  });

  it("documentação: um arquivo real de data/beehiiv-cache/posts/ tem recipients/unsubscribes/spam_reports em stats.email (#7182 — a docstring anterior negava recipients e unsubscribes)", () => {
    // `data/` é a junction OneDrive (ver CLAUDE.md) — ausente em CI/clone
    // fresco. Guard igual ao resto da suíte (ex: test/lib-boundary.test.ts) —
    // sem o diretório, este teste não afirma nada (não é o que ele cobre).
    if (!existsSync(DEFAULT_BEEHIIV_POSTS_DIR)) return;
    const files = readdirSync(DEFAULT_BEEHIIV_POSTS_DIR).filter((f) => f.endsWith(".json") && f !== "index.json");
    if (files.length === 0) return;

    let sawRecipients = false;
    let sawUnsubscribes = false;
    let sawSpamReports = false;
    for (const f of files) {
      let raw: { stats?: { email?: Record<string, unknown> } };
      try {
        raw = JSON.parse(readFileSync(join(DEFAULT_BEEHIIV_POSTS_DIR, f), "utf8"));
      } catch {
        continue;
      }
      const email = raw.stats?.email;
      if (!email) continue;
      if ("recipients" in email) sawRecipients = true;
      if ("unsubscribes" in email) sawUnsubscribes = true;
      if ("spam_reports" in email) sawSpamReports = true;
      if (sawRecipients && sawUnsubscribes && sawSpamReports) break;
    }
    assert.ok(sawRecipients, "recipients precisa aparecer em algum stats.email do cache Beehiiv real");
    assert.ok(sawUnsubscribes, "unsubscribes precisa aparecer em algum stats.email do cache Beehiiv real");
    assert.ok(sawSpamReports, "spam_reports precisa aparecer em algum stats.email do cache Beehiiv real");
  });
});
