/**
 * test/utm-externas-4525.test.ts (#4525) — superfícies externas de UTM.
 *
 * Contexto: `UTM_EMITTERS` só cataloga o que o CÓDIGO emite. Os links que
 * moram em campo de bio/site de perfil (Instagram, Facebook, Threads, X,
 * Apoia.se) ficavam fora de qualquer inventário — e a varredura ao vivo do
 * #4525 achou três convenções incompatíveis vivas ao mesmo tempo, duas delas
 * apontando pra uma campanha encerrada.
 *
 * HARD CONSTRAINT (mesma disciplina de `studio-utms-4041.test.ts`): nunca bate
 * em rede real — Beehiiv/Brevo sempre injetados, `env` sempre objeto controlado.
 *
 * O que este arquivo trava (regressão #633):
 *   1. **`knownUtmSources()` inclui as superfícies externas.** É O invariante
 *      da fatia: `apoiase` só existe do lado externo, e sem a união seria
 *      acusado de "não catalogado" pelo detector de drift no exato momento em
 *      que começasse a converter — falso positivo da mesma família do #4312.
 *   2. **Convenção única** — `utm_medium`/`utm_campaign` iguais em todas, e
 *      `utm_source` sem o sufixo `-diaria` que fatiava o canal em duas linhas
 *      que nunca somam.
 *   3. **URL montada por `new URL`**, não concatenada (exigência do #4295).
 *   4. **Drift de superfície externa é por `utm_campaign`, não por
 *      `utm_source`** — e só depois de `appliedAt`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXTERNAL_SURFACE_BASE_URL,
  EXTERNAL_SURFACE_CAMPAIGN_PREFIX,
  EXTERNAL_SURFACE_MEDIUM,
  EXTERNAL_UTM_SURFACES,
  UTM_EMITTERS,
  buildExternalSurfaceCampaign,
  buildExternalSurfaceUrl,
  findExternalUtmSurface,
  knownUtmSources,
  type ExternalUtmSurface,
} from "../scripts/lib/shared/utm-registry.ts";
import { buildUtmsData, clearUtmsCache, computeDrift } from "../scripts/studio-ui/studio-utms.ts";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "utm-ext-4525-"));
  mkdirSync(join(root, "data", "editions"), { recursive: true });
  return root;
}

function fakeSubscriptions(counts: Record<string, number>, campaignCounts: Record<string, number> = {}) {
  return (async () => ({
    counts,
    campaignCounts,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    fetched_at: new Date().toISOString(),
  })) as never;
}

const noClicks = async () => ({ clicksByCampaign: {}, campaignsRead: 0 });

describe("#4525 — inventário das superfícies externas", () => {
  it("tem pelo menos as 5 superfícies da varredura de 260803", () => {
    const ids = EXTERNAL_UTM_SURFACES.map((s) => s.id);
    for (const expected of [
      "perfil-instagram",
      "perfil-facebook",
      "perfil-threads",
      "perfil-twitter",
      "perfil-apoiase",
    ]) {
      assert.ok(ids.includes(expected), `superfície ausente do inventário: ${expected}`);
    }
  });

  it("ids são únicos e não colidem com os de UTM_EMITTERS", () => {
    const ids = EXTERNAL_UTM_SURFACES.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, "id duplicado entre superfícies externas");
    const emitterIds = new Set(UTM_EMITTERS.map((e) => e.id));
    for (const id of ids) {
      assert.ok(!emitterIds.has(id), `id "${id}" colide com um emissor de código`);
    }
  });

  it("medium fora da convenção só em exceção que documenta o porquê", () => {
    // A convenção é `bio`. Uma entrada com outro medium é EXCEÇÃO deliberada
    // (superfície já taggeada antes da convenção, com série que vale preservar)
    // e precisa dizer isso na descrição — senão vira drift disfarçado.
    for (const s of EXTERNAL_UTM_SURFACES.filter((x) => x.medium !== EXTERNAL_SURFACE_MEDIUM)) {
      assert.ok(
        s.appliedAt,
        `${s.id}: medium fora da convenção só se justifica em superfície JÁ aplicada`,
      );
    }
    const naConvencao = EXTERNAL_UTM_SURFACES.filter((s) => s.medium === EXTERNAL_SURFACE_MEDIUM);
    assert.ok(naConvencao.length >= 8, "a convenção tem que continuar sendo a regra, não a exceção");
  });

  it("utm_campaign é DISTINTO por superfície — o drift depende disso", () => {
    const campaigns = EXTERNAL_UTM_SURFACES.map((s) => s.campaign);
    assert.equal(
      new Set(campaigns).size,
      campaigns.length,
      "duas superfícies com o mesmo utm_campaign: a que converter primeiro mascara a outra pra sempre " +
        "no check de sem_conversao, porque o Beehiiv só devolve campaignCounts PLANO (achado do review do PR #4526)",
    );
    // A derivação só é cobrada de quem segue a convenção (medium `bio`); a
    // exceção declarada tem campaign legado, e a unicidade acima já a cobre.
    for (const s of EXTERNAL_UTM_SURFACES.filter((x) => x.medium === EXTERNAL_SURFACE_MEDIUM)) {
      const base = buildExternalSurfaceCampaign(s.source);
      // Aceita a forma nua (`perfil-youtube`) e a com variante
      // (`perfil-github-studio`), mas nada digitado fora do derivador.
      assert.ok(
        s.campaign === base || s.campaign.startsWith(`${base}-`),
        `${s.id}: utm_campaign "${s.campaign}" digitado à mão em vez de derivado de "${base}"`,
      );
      assert.ok(
        s.campaign.startsWith(`${EXTERNAL_SURFACE_CAMPAIGN_PREFIX}-`),
        `${s.id}: utm_campaign fora do prefixo da convenção`,
      );
    }
  });

  it("driftKey:'source' só em superfície cujo utm_source é EXCLUSIVo dela", () => {
    // A exceção existe pra plataforma que trunca a URL (Apoia.se só deixa
    // passar 1 parâmetro). Se o source fosse compartilhado — com um emissor de
    // código ou com outra superfície — o check viria positivo pelo tráfego
    // alheio e não mediria absolutamente nada.
    const emitterSources = new Set(UTM_EMITTERS.map((e) => e.source.toLowerCase()));
    for (const s of EXTERNAL_UTM_SURFACES.filter((x) => x.driftKey === "source")) {
      assert.ok(
        !emitterSources.has(s.source.toLowerCase()),
        `${s.id}: driftKey='source' com utm_source="${s.source}" que um emissor de código também emite`,
      );
      const outras = EXTERNAL_UTM_SURFACES.filter(
        (x) => x.id !== s.id && x.source.toLowerCase() === s.source.toLowerCase(),
      );
      assert.equal(
        outras.length,
        0,
        `${s.id}: driftKey='source' mas outra superfície externa usa o mesmo utm_source`,
      );
    }
  });

  it("variante mantém campaign distinto quando a plataforma se repete", () => {
    assert.equal(buildExternalSurfaceCampaign("github", "studio"), "perfil-github-studio");
    assert.equal(buildExternalSurfaceCampaign("github", "design"), "perfil-github-design");
    assert.notEqual(
      buildExternalSurfaceCampaign("github", "studio"),
      buildExternalSurfaceCampaign("github", "design"),
    );
    assert.equal(buildExternalSurfaceCampaign("YouTube"), "perfil-youtube", "normaliza caixa");
    // Os 2 repos compartilham utm_source de propósito — é o campaign que separa.
    const gh = EXTERNAL_UTM_SURFACES.filter((s) => s.source === "github");
    assert.equal(gh.length, 2);
    assert.equal(new Set(gh.map((s) => s.campaign)).size, 2);
  });

  it("descrição do podcast do YouTube é superfície registrada, separada do link do canal (#12088)", () => {
    const podcast = EXTERNAL_UTM_SURFACES.find((s) => s.id === "perfil-youtube-podcast");
    assert.ok(podcast, "perfil-youtube-podcast ausente do inventário");
    assert.equal(podcast.campaign, buildExternalSurfaceCampaign("youtube", "podcast"));
    assert.equal(podcast.appliedAt, "2026-11-03");
    const yt = EXTERNAL_UTM_SURFACES.filter((s) => s.source === "youtube");
    assert.deepEqual(yt.map((s) => s.campaign).sort(), ["perfil-youtube", "perfil-youtube-aula", "perfil-youtube-podcast", "perfil-youtube-quiz"]);
  });

  it("nenhum utm_campaign externo colide com padrão de emissor de código", () => {
    // `perfil-facebook` não pode casar `post-cta` nem vice-versa: as duas
    // conversões vivem no mesmo utm_source e só o campaign as separa.
    const externas = new Set(EXTERNAL_UTM_SURFACES.map((s) => s.campaign));
    for (const e of UTM_EMITTERS) {
      assert.ok(
        !externas.has(e.campaignPattern),
        `emissor "${e.id}" usa o mesmo utm_campaign de uma superfície externa`,
      );
    }
  });

  it("utm_source é o nome NU da plataforma — sem o sufixo que fatiava o canal", () => {
    for (const s of EXTERNAL_UTM_SURFACES) {
      assert.equal(s.source, s.source.toLowerCase(), `${s.id}: utm_source não está em minúsculas`);
      assert.ok(
        !s.source.endsWith("-diaria"),
        `${s.id}: utm_source="${s.source}" reintroduz o sufixo que separa o mesmo canal em duas linhas ` +
          `que nunca somam (o valor achado ao vivo no #4525 era instagram-diaria/facebook-diaria)`,
      );
      assert.ok(/^[a-z0-9-]+$/.test(s.source), `${s.id}: utm_source com caractere inesperado`);
    }
  });

  it("toda superfície diz onde se edita — sem isso a reconferência não existe", () => {
    for (const s of EXTERNAL_UTM_SURFACES) {
      assert.ok(s.panelUrl.startsWith("https://"), `${s.id}: panelUrl não é URL absoluta`);
      assert.ok(s.field.trim().length > 0, `${s.id}: field vazio`);
      assert.ok(s.description.trim().length > 0, `${s.id}: description vazia`);
      assert.ok(
        s.status === "ativo" || s.status === "aposentado",
        `${s.id}: status inválido`,
      );
    }
  });

  it("findExternalUtmSurface acha por id e devolve undefined pro que não existe", () => {
    assert.equal(findExternalUtmSurface("perfil-threads")?.source, "threads");
    assert.equal(findExternalUtmSurface("perfil-orkut"), undefined);
  });
});

describe("#5917 — Nexo Jornal e Outras Palavras pré-registrados antes da publicação", () => {
  const NEW_IDS = ["perfil-nexo", "perfil-outraspalavras"] as const;

  it("as duas entradas existem, seguem a convenção bio/perfil-{source} e ainda não têm appliedAt", () => {
    for (const id of NEW_IDS) {
      const s = findExternalUtmSurface(id);
      assert.ok(s, `${id} ausente do inventário`);
      assert.equal(s!.medium, EXTERNAL_SURFACE_MEDIUM);
      assert.equal(s!.campaign, buildExternalSurfaceCampaign(s!.source));
      assert.equal(
        s!.appliedAt,
        undefined,
        `${id}: artigo ainda não publicado — appliedAt tem que ficar ausente até sair`,
      );
      assert.equal(s!.status, "ativo");
      assert.ok(s!.panelUrl.startsWith("https://"), `${id}: panelUrl não é URL absoluta`);
    }
  });

  it("nascem com os 3 parâmetros completos — driftKey NÃO é 'source' sem evidência de truncamento", () => {
    // Decisão do #5917: o fallback de 1 parâmetro (driftKey: 'source') do
    // Apoia.se foi REATIVO — confirmado ao vivo que a plataforma trunca a URL
    // no `&`. Sem essa confirmação pra Nexo/Outras Palavras, presumir
    // truncamento preventivamente trocaria uma exceção por um default sem
    // base. Migrar pra 'source' só depois de observar truncamento ao vivo.
    for (const id of NEW_IDS) {
      const s = findExternalUtmSurface(id);
      assert.equal(s!.driftKey, undefined, `${id}: default esperado é 'campaign' (driftKey ausente)`);
    }
  });

  it("utm_source nu, sem espaço/acento — nexo e outraspalavras", () => {
    assert.equal(findExternalUtmSurface("perfil-nexo")?.source, "nexo");
    assert.equal(findExternalUtmSurface("perfil-outraspalavras")?.source, "outraspalavras");
  });

  it("buildExternalSurfaceUrl monta a URL na convenção exata pras duas", () => {
    for (const id of NEW_IDS) {
      const s = findExternalUtmSurface(id)!;
      const url = new URL(buildExternalSurfaceUrl(s));
      assert.equal(url.searchParams.get("utm_source"), s.source);
      assert.equal(url.searchParams.get("utm_medium"), "bio");
      assert.equal(url.searchParams.get("utm_campaign"), `perfil-${s.source}`);
    }
  });

  it("computeDrift NUNCA acusa drift pras duas enquanto appliedAt estiver ausente", () => {
    // É a garantia central da pré-instrumentação: sem isso, as duas entradas
    // virariam alarme falso permanente até os artigos de fato saírem.
    const nexo = findExternalUtmSurface("perfil-nexo")!;
    const outrasPalavras = findExternalUtmSurface("perfil-outraspalavras")!;
    const findings = computeDrift(
      [],
      {},
      { externals: [nexo, outrasPalavras], campaignCounts: {} },
    );
    assert.equal(findings.find((f) => f.key === "perfil-nexo"), undefined);
    assert.equal(findings.find((f) => f.key === "perfil-outraspalavras"), undefined);
  });

  it("uma vez aplicada (appliedAt setado) e sem conversão, vira drift normalmente — mesmo mecanismo das demais", () => {
    const nexoAplicado: ExternalUtmSurface = {
      ...findExternalUtmSurface("perfil-nexo")!,
      appliedAt: "2026-09-15",
    };
    const findings = computeDrift([], {}, { externals: [nexoAplicado], campaignCounts: {} });
    assert.ok(
      findings.some((f) => f.key === "perfil-nexo" && f.kind === "sem_conversao"),
      "depois de aplicada, a ausência de conversão passa a ser drift normal",
    );
  });

  it("campaign é único por VEÍCULO — não colide com nenhuma outra superfície do inventário", () => {
    const campaigns = EXTERNAL_UTM_SURFACES.map((s) => s.campaign);
    assert.equal(new Set(campaigns).size, campaigns.length, "utm_campaign duplicado no inventário");
  });
});

describe("#4525 — knownUtmSources inclui as superfícies externas", () => {
  it("todo utm_source externo está em knownUtmSources()", () => {
    const known = new Set(knownUtmSources());
    for (const s of EXTERNAL_UTM_SURFACES) {
      assert.ok(
        known.has(s.source.toLowerCase()),
        `utm_source="${s.source}" (${s.id}) fora de knownUtmSources() — o detector de drift do /utms ` +
          `vai acusar "origem não catalogada" assim que essa superfície converter (bug do #4312)`,
      );
    }
  });

  it("apoiase entra — é o source que só existe do lado externo", () => {
    assert.ok(
      !UTM_EMITTERS.some((e) => e.source.toLowerCase() === "apoiase"),
      "premissa do teste mudou: apoiase virou emissor de código",
    );
    assert.ok(knownUtmSources().includes("apoiase"));
  });

  it("continua sem duplicata e ordenado, mesmo com sources compartilhados", () => {
    const sources = knownUtmSources();
    assert.deepEqual(sources, [...new Set(sources)].sort(), "knownUtmSources com duplicata ou fora de ordem");
    // `twitter`/`facebook`/`threads` existem dos DOIS lados (CTA de post e bio).
    assert.equal(sources.filter((s) => s === "twitter").length, 1);
    assert.equal(sources.filter((s) => s === "facebook").length, 1);
  });
});

describe("#4525 — buildExternalSurfaceUrl", () => {
  const surface: ExternalUtmSurface = {
    id: "t",
    label: "T",
    source: "threads",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("threads"),
    panelUrl: "https://example.test",
    field: "campo",
    description: "d",
    status: "ativo",
  };

  it("monta os 3 parâmetros sobre a base canônica", () => {
    const url = new URL(buildExternalSurfaceUrl(surface));
    assert.equal(url.origin + url.pathname, "https://diar.ia.br/");
    assert.equal(url.searchParams.get("utm_source"), "threads");
    assert.equal(url.searchParams.get("utm_medium"), "bio");
    assert.equal(url.searchParams.get("utm_campaign"), "perfil-threads");
  });

  it("não duplica parâmetro quando a base já traz query", () => {
    const url = new URL(
      buildExternalSurfaceUrl(surface, "https://diar.ia.br/?utm_source=antigo&ref=x"),
    );
    assert.deepEqual(url.searchParams.getAll("utm_source"), ["threads"]);
    assert.equal(url.searchParams.get("ref"), "x", "parâmetro alheio foi descartado");
  });

  it("a base canônica é https e do domínio da marca", () => {
    const base = new URL(EXTERNAL_SURFACE_BASE_URL);
    assert.equal(base.protocol, "https:");
    assert.equal(base.hostname, "diar.ia.br");
  });

  it("cada superfície do inventário produz uma URL distinta e válida", () => {
    const urls = EXTERNAL_UTM_SURFACES.map((s) => buildExternalSurfaceUrl(s));
    assert.equal(new Set(urls).size, urls.length, "duas superfícies produzem a mesma URL");
    for (const u of urls) assert.doesNotThrow(() => new URL(u));
  });
});

describe("#4525 — drift de superfície externa", () => {
  const applied: ExternalUtmSurface = {
    id: "perfil-x",
    label: "X — bio",
    source: "twitter",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("twitter"),
    panelUrl: "https://x.com/settings/profile",
    field: "Website",
    description: "d",
    status: "ativo",
    appliedAt: "2026-08-03",
  };

  it("aplicada e sem conversão vira sem_conversao", () => {
    const findings = computeDrift([], {}, { externals: [applied], campaignCounts: {} });
    const f = findings.find((x) => x.key === "perfil-x");
    assert.ok(f, "superfície aplicada sem conversão devia virar drift");
    assert.equal(f.kind, "sem_conversao");
    assert.match(f.detail, /x\.com\/settings\/profile/, "detail devia dizer onde reconferir");
  });

  it("aplicada e convertendo não vira drift", () => {
    const findings = computeDrift(
      [],
      {},
      { externals: [applied], campaignCounts: { "perfil-twitter": 3 } },
    );
    assert.equal(findings.find((x) => x.key === "perfil-x"), undefined);
  });

  it("uma superfície convertendo NÃO mascara outra morta (review do PR #4526)", () => {
    // O bug que o campaign compartilhado criava: bastava a de maior tráfego
    // converter pra que TODAS as outras ficassem invisíveis pro drift, pra
    // sempre — inclusive uma bio que a plataforma quebrasse depois de aplicada.
    const instagram: ExternalUtmSurface = {
      ...applied,
      id: "perfil-instagram",
      label: "Instagram — bio",
      source: "instagram",
      campaign: buildExternalSurfaceCampaign("instagram"),
      panelUrl: "https://www.instagram.com/diar.ia.br",
    };
    const findings = computeDrift(
      [],
      {},
      {
        externals: [instagram, applied],
        // Instagram converteu; a bio do X, aplicada no mesmo dia, não.
        campaignCounts: { "perfil-instagram": 12 },
      },
    );
    assert.equal(
      findings.find((x) => x.key === "perfil-instagram"),
      undefined,
      "a que converteu não devia virar drift",
    );
    assert.ok(
      findings.some((x) => x.key === "perfil-x" && x.kind === "sem_conversao"),
      "a que NÃO converteu tem que virar drift mesmo com outra superfície convertendo",
    );
  });

  it("AINDA NÃO aplicada nunca vira drift — não converter é o estado correto", () => {
    const pendente = { ...applied, appliedAt: undefined };
    const findings = computeDrift([], {}, { externals: [pendente], campaignCounts: {} });
    assert.equal(
      findings.find((x) => x.key === "perfil-x"),
      undefined,
      "superfície declarada mas não colada no painel não é drift, é backlog",
    );
  });

  it("checa por campaign, não por source — o source vem positivo pelo CTA do post", () => {
    // `twitter` tem 40 assinantes vindos do CTA de post; a BIO não trouxe nenhum.
    // Um check por source diria "tudo certo" e esconderia o campo que não salvou.
    const findings = computeDrift(
      [],
      { twitter: 40 },
      { externals: [applied], campaignCounts: { "edicao-diaria": 40 } },
    );
    assert.ok(
      findings.some((x) => x.key === "perfil-x" && x.kind === "sem_conversao"),
      "drift por source mascararia a bio morta atrás do tráfego do post",
    );
  });

  it("superfície aposentada é ignorada, como emissor aposentado já era", () => {
    const off = { ...applied, status: "aposentado" as const };
    const findings = computeDrift([], {}, { externals: [off], campaignCounts: {} });
    assert.equal(findings.find((x) => x.key === "perfil-x"), undefined);
  });

  it("chamada sem o 3º argumento segue funcionando (compat #4041)", () => {
    assert.doesNotThrow(() => computeDrift([], { sendinblue: 5 }));
    const findings = computeDrift([], { sendinblue: 5 });
    assert.ok(findings.some((f) => f.kind === "nao_catalogado" && f.key === "sendinblue"));
  });
});

describe("#4525 — snapshot de /api/utms", () => {
  it("expõe externalSurfaces com URL pronta e contagem por campanha", async () => {
    clearUtmsCache();
    const data = await buildUtmsData(tempRoot(), {
      env: {},
      fetchSubscriptions: fakeSubscriptions(
        { instagram: 7, apoiase: 2 },
        { "perfil-instagram": 5, "perfil-apoiase": 2 },
      ),
      fetchClicks: noClicks as never,
    });
    assert.equal(data.externalSurfaces.length, EXTERNAL_UTM_SURFACES.length);
    const ig = data.externalSurfaces.find((s) => s.id === "perfil-instagram");
    assert.ok(ig);
    assert.equal(ig.subscribers, 7, "por utm_source");
    assert.equal(ig.campaignSubscribers, 5, "por utm_campaign — o sinal desta superfície só");
    assert.match(ig.url, /utm_source=instagram&utm_medium=bio&utm_campaign=perfil-instagram/);
    assert.equal(ig.clicks, 0);
    // #15179: Apoia.se trunca no `&`; a URL mostrada é a que se cola, só com o utm_source.
    const ap = data.externalSurfaces.find((s) => s.id === "perfil-apoiase");
    assert.equal(ap?.url, "https://diar.ia.br/?utm_source=apoiase");

    // A leitura por campanha NÃO pode vazar entre superfícies.
    const threads = data.externalSurfaces.find((s) => s.id === "perfil-threads");
    assert.ok(threads);
    assert.equal(
      threads.campaignSubscribers,
      0,
      "Threads não converteu — não pode herdar a contagem do Instagram",
    );
  });

  it("Beehiiv fora do ar não derruba a seção — vira null, não exceção", async () => {
    clearUtmsCache();
    const data = await buildUtmsData(tempRoot(), {
      env: {},
      fetchSubscriptions: (async () => {
        throw new Error("beehiiv 500");
      }) as never,
      fetchClicks: noClicks as never,
    });
    assert.ok(data.beehiivError);
    assert.equal(data.externalSurfaces.length, EXTERNAL_UTM_SURFACES.length);
    for (const s of data.externalSurfaces) {
      assert.equal(s.subscribers, null);
      assert.equal(s.campaignSubscribers, null);
      assert.ok(s.url.startsWith("https://diar.ia.br/"), "URL vem do registry, não do Beehiiv");
    }
  });
});
