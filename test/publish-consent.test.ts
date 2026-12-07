import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  autoApproveConsent,
  defaultAutoConsent,
  defaultManualConsent,
  parseEditorResponse,
  parseSkipFlag,
  hasAnyAutoChannel,
  allChannelsSkipped,
  youtubeUploadEnabled,
  tiktokPublishEnabled,
} from "../scripts/lib/publish-consent.ts";

describe("autoApproveConsent (#1238)", () => {
  it("retorna tudo auto com source 'auto_approve_default'", () => {
    const c = autoApproveConsent();
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.instagram, "auto"); // #49
    assert.equal(c.threads, "auto"); // #2479
    assert.equal(c.source, "auto_approve_default");
  });
});

describe("defaultManualConsent", () => {
  it("retorna tudo manual com source 'default_manual'", () => {
    const c = defaultManualConsent();
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
    assert.equal(c.source, "default_manual");
  });
});

describe("defaultAutoConsent (#1326)", () => {
  it("retorna tudo auto com source 'default_auto'", () => {
    const c = defaultAutoConsent();
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.source, "default_auto");
  });
});

describe("parseSkipFlag (#1326)", () => {
  it("input vazio → tudo auto", () => {
    const c = parseSkipFlag("");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.source, "skip_flag_empty");
  });

  it("'newsletter' → só newsletter manual", () => {
    const c = parseSkipFlag("newsletter");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.ok(c.source.includes("newsletter"));
  });

  it("'linkedin,facebook' → linkedin + facebook manual", () => {
    const c = parseSkipFlag("linkedin,facebook");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
  });

  it("'newsletter,linkedin,facebook' → tudo manual", () => {
    const c = parseSkipFlag("newsletter,linkedin,facebook");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
  });

  it("case-insensitive", () => {
    const c = parseSkipFlag("NEWSLETTER,LinkedIn");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "auto");
  });

  it("token inválido → null", () => {
    assert.equal(parseSkipFlag("invalid"), null);
    assert.equal(parseSkipFlag("newsletter,invalid"), null);
    assert.equal(parseSkipFlag("123"), null);
  });

  it("'instagram' → só instagram manual (#49)", () => {
    const c = parseSkipFlag("instagram");
    assert.ok(c, "instagram deve ser um canal válido em --skip");
    assert.equal(c.instagram, "manual");
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.threads, "auto");
  });

  it("'threads' → só threads manual (#2479)", () => {
    const c = parseSkipFlag("threads");
    assert.ok(c, "threads deve ser um canal válido em --skip");
    assert.equal(c.threads, "manual");
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.instagram, "auto");
  });

  it("aceita whitespace separators", () => {
    const c = parseSkipFlag("newsletter linkedin");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
  });

  it("source ordena canais alfabeticamente pra hash estável", () => {
    const a = parseSkipFlag("facebook,linkedin");
    const b = parseSkipFlag("linkedin,facebook");
    assert.equal(a?.source, b?.source);
  });
});

describe("parseEditorResponse (#1238)", () => {
  it("'all' → tudo auto", () => {
    const c = parseEditorResponse("all");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.source, "editor_response_all");
  });

  it("'ALL' case-insensitive", () => {
    const c = parseEditorResponse("ALL");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
  });

  it("'none' → tudo skipped", () => {
    const c = parseEditorResponse("none");
    assert.ok(c);
    assert.equal(c.newsletter, "skipped");
    assert.equal(c.linkedin, "skipped");
    assert.equal(c.facebook, "skipped");
  });

  it("'1,3,5' → tudo auto (canais 1=Beehiiv, 3=LinkedIn, 5=Facebook)", () => {
    const c = parseEditorResponse("1,3,5");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
  });

  it("'2,4,6' → tudo manual (canais pares)", () => {
    const c = parseEditorResponse("2,4,6");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
  });

  it("'1,4,5' → Beehiiv auto, LinkedIn manual, Facebook auto (mix)", () => {
    const c = parseEditorResponse("1,4,5");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "auto");
  });

  it("canais não mencionados ficam manual (conservador)", () => {
    const c = parseEditorResponse("3");
    assert.ok(c);
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "manual");
  });

  it("aceita whitespace como separador", () => {
    const c = parseEditorResponse("1 3 5");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
  });

  it("input vazio → null", () => {
    assert.equal(parseEditorResponse(""), null);
    assert.equal(parseEditorResponse("   "), null);
  });

  it("número fora do range 1-14 → null (#11225: 15/16 eram do canal Kit paralelo)", () => {
    for (const fora of ["15", "16", "17", "0,1"]) assert.equal(parseEditorResponse(fora), null, fora);
    assert.ok(parseEditorResponse("14"));
  });

  it("'7' → Instagram auto (canais não mencionados ficam manual) (#49)", () => {
    const c = parseEditorResponse("7");
    assert.ok(c);
    assert.equal(c.instagram, "auto");
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
  });

  it("'8' → Instagram manual (#49)", () => {
    const c = parseEditorResponse("8");
    assert.ok(c);
    assert.equal(c.instagram, "manual");
  });

  it("'1,3,5,7' → tudo auto incluindo Instagram (#49)", () => {
    const c = parseEditorResponse("1,3,5,7");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.instagram, "auto");
  });

  it("'9' → Threads auto (canais não mencionados ficam manual) (#2479)", () => {
    const c = parseEditorResponse("9");
    assert.ok(c);
    assert.equal(c.threads, "auto");
    assert.equal(c.newsletter, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.facebook, "manual");
    assert.equal(c.instagram, "manual");
  });

  it("'10' → Threads manual (#2479)", () => {
    const c = parseEditorResponse("10");
    assert.ok(c);
    assert.equal(c.threads, "manual");
  });

  it("'1,3,5,7,9' → tudo auto incluindo Instagram + Threads (#2479)", () => {
    const c = parseEditorResponse("1,3,5,7,9");
    assert.ok(c);
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
    assert.equal(c.facebook, "auto");
    assert.equal(c.instagram, "auto");
    assert.equal(c.threads, "auto");
  });

  it("texto não-numérico → null", () => {
    assert.equal(parseEditorResponse("abc"), null);
    assert.equal(parseEditorResponse("1,abc,3"), null);
  });

  it("source contém os números aplicados pra rastreabilidade", () => {
    const c = parseEditorResponse("1,3,5");
    assert.ok(c);
    assert.match(c.source, /editor_response/);
  });

  it("último valor vence quando conflito (1 e 2 ambos pra newsletter)", () => {
    const c = parseEditorResponse("1,2");
    assert.ok(c);
    assert.equal(c.newsletter, "manual", "2 (manual) sobrescreve 1 (auto) na ordem");
  });
});

describe("hasAnyAutoChannel (#1238)", () => {
  it("true quando algum canal é auto", () => {
    assert.equal(hasAnyAutoChannel(autoApproveConsent()), true);
    assert.equal(
      hasAnyAutoChannel({ newsletter: "manual", linkedin: "auto", facebook: "manual", instagram: "manual", threads: "manual", source: "x" }),
      true,
    );
  });
  it("true quando só threads é auto (#2479)", () => {
    assert.equal(
      hasAnyAutoChannel({ newsletter: "manual", linkedin: "manual", facebook: "manual", instagram: "manual", threads: "auto", source: "x" }),
      true,
    );
  });
  it("false quando tudo manual ou skipped", () => {
    assert.equal(hasAnyAutoChannel(defaultManualConsent()), false);
    assert.equal(
      hasAnyAutoChannel({ newsletter: "skipped", linkedin: "skipped", facebook: "manual", instagram: "manual", threads: "manual", tiktok: "manual", source: "x" }),
      false,
    );
  });
  it("#14859: consent auto sem a chave tiktok conta o TikTok como auto (tiktokPublishEnabled)", () => {
    const legacy = { ...parseSkipFlag("newsletter,linkedin,facebook,instagram,threads,twitter,brevo")! };
    delete legacy.tiktok;
    assert.equal(hasAnyAutoChannel(legacy), true);
  });
  it("#14898: consent manual sem a chave tiktok NÃO conta o TikTok como auto", () => {
    const legacy = { ...defaultManualConsent() };
    delete legacy.tiktok;
    assert.equal(hasAnyAutoChannel(legacy), false);
  });
});

describe("tiktokPublishEnabled com consent antigo sem a chave tiktok (#14898)", () => {
  const withoutTiktok = (c: ReturnType<typeof defaultAutoConsent>) => {
    const legacy = { ...c };
    delete legacy.tiktok;
    return legacy;
  };

  it("resposta numérica do editor (editor_response_1_3) sem a chave = manual, não liga o canal", () => {
    const c = withoutTiktok(parseEditorResponse("1,3")!);
    assert.equal(c.source, "editor_response_1_3");
    assert.equal(tiktokPublishEnabled(c), false);
  });

  it("editor_response_all e editor_response_none antigos seguem a resposta", () => {
    assert.equal(tiktokPublishEnabled(withoutTiktok(parseEditorResponse("all")!)), true);
    assert.equal(tiktokPublishEnabled(withoutTiktok(parseEditorResponse("none")!)), false);
  });

  it("default_auto, auto_approve_default e skip_flag_* sem a chave = auto", () => {
    assert.equal(tiktokPublishEnabled(withoutTiktok(defaultAutoConsent())), true);
    assert.equal(tiktokPublishEnabled(withoutTiktok(autoApproveConsent())), true);
    assert.equal(tiktokPublishEnabled(withoutTiktok(parseSkipFlag("twitter")!)), true);
    assert.equal(tiktokPublishEnabled(withoutTiktok(parseSkipFlag("")!)), true);
  });

  it("default_manual e origem desconhecida sem a chave = manual", () => {
    assert.equal(tiktokPublishEnabled(withoutTiktok(defaultManualConsent())), false);
    assert.equal(tiktokPublishEnabled({ ...withoutTiktok(defaultAutoConsent()), source: "origem-nova" }), false);
  });

  it("chave presente vale por si, independente da origem", () => {
    assert.equal(tiktokPublishEnabled({ ...parseEditorResponse("1,3")!, tiktok: "auto" }), true);
    assert.equal(tiktokPublishEnabled({ ...defaultAutoConsent(), tiktok: "manual" }), false);
    assert.equal(tiktokPublishEnabled({ ...defaultAutoConsent(), tiktok: "skipped" }), false);
  });
});

describe("allChannelsSkipped (#1238)", () => {
  it("true quando todos skipped", () => {
    const c = parseEditorResponse("none")!;
    assert.equal(allChannelsSkipped(c), true);
  });
  it("false quando algum não-skipped", () => {
    assert.equal(allChannelsSkipped(defaultManualConsent()), false);
    assert.equal(allChannelsSkipped(autoApproveConsent()), false);
    assert.equal(
      allChannelsSkipped({ newsletter: "skipped", linkedin: "skipped", facebook: "auto", instagram: "skipped", threads: "skipped", source: "x" }),
      false,
    );
  });
  it("false quando threads não-skipped mas resto skipped (#2479)", () => {
    assert.equal(
      allChannelsSkipped({ newsletter: "skipped", linkedin: "skipped", facebook: "skipped", instagram: "skipped", threads: "manual", source: "x" }),
      false,
    );
  });
});

describe("canal Brevo diária (#5772)", () => {
  it("autoApproveConsent/defaultAutoConsent incluem brevo auto", () => {
    assert.equal(autoApproveConsent().brevo, "auto");
    assert.equal(defaultAutoConsent().brevo, "auto");
  });

  it("defaultManualConsent inclui brevo manual", () => {
    assert.equal(defaultManualConsent().brevo, "manual");
  });

  it("'brevo' é canal válido em --skip", () => {
    const c = parseSkipFlag("brevo");
    assert.ok(c, "brevo deve ser um canal válido em --skip");
    assert.equal(c.brevo, "manual");
    assert.equal(c.newsletter, "auto");
    assert.equal(c.linkedin, "auto");
  });

  it("--skip brevo,linkedin → ambos manual, resto auto", () => {
    const c = parseSkipFlag("brevo,linkedin");
    assert.ok(c);
    assert.equal(c.brevo, "manual");
    assert.equal(c.linkedin, "manual");
    assert.equal(c.newsletter, "auto");
    assert.equal(c.facebook, "auto");
  });

  it("'13' → Brevo diária auto (canais não mencionados ficam manual)", () => {
    const c = parseEditorResponse("13");
    assert.ok(c);
    assert.equal(c.brevo, "auto");
    assert.equal(c.newsletter, "manual");
  });

  it("'14' → Brevo diária manual", () => {
    const c = parseEditorResponse("14");
    assert.ok(c);
    assert.equal(c.brevo, "manual");
  });

  it("'all' → brevo auto; 'none' → brevo skipped", () => {
    assert.equal(parseEditorResponse("all")?.brevo, "auto");
    assert.equal(parseEditorResponse("none")?.brevo, "skipped");
  });

  it("hasAnyAutoChannel true quando só brevo é auto", () => {
    assert.equal(
      hasAnyAutoChannel({
        newsletter: "manual",
        linkedin: "manual",
        facebook: "manual",
        instagram: "manual",
        threads: "manual",
        twitter: "manual",
        brevo: "auto",
        source: "x",
      }),
      true,
    );
  });

  it("allChannelsSkipped false quando brevo não-skipped mas resto skipped", () => {
    assert.equal(
      allChannelsSkipped({
        newsletter: "skipped",
        linkedin: "skipped",
        facebook: "skipped",
        instagram: "skipped",
        threads: "skipped",
        twitter: "skipped",
        brevo: "manual",
        source: "x",
      }),
      false,
    );
  });
});


describe("canal YouTube (#10659, §5b-youtube)", () => {
  it("'youtube' é canal válido em --skip e só ele vira manual", () => {
    const c = parseSkipFlag("youtube");
    assert.ok(c, "youtube deve ser um canal válido em --skip");
    assert.equal(c.youtube, "manual");
    assert.equal(c.newsletter, "auto");
    assert.equal(parseSkipFlag("linkedin")?.youtube, "auto");
  });

  it("defaults: auto nos automáticos, manual no legado; 'all'/'none' do gate", () => {
    assert.equal(autoApproveConsent().youtube, "auto");
    assert.equal(defaultAutoConsent().youtube, "auto");
    assert.equal(parseEditorResponse("all")?.youtube, "auto");
    assert.equal(parseEditorResponse("none")?.youtube, "skipped");
  });

  it("youtube fica fora de hasAnyAutoChannel/allChannelsSkipped (não pede imagem pública nem encerra a Etapa 5)", () => {
    const none = parseEditorResponse("none")!;
    assert.equal(hasAnyAutoChannel({ ...none, youtube: "auto" }), false);
    assert.equal(allChannelsSkipped({ ...none, youtube: "auto" }), true);
  });

  it("youtubeUploadEnabled: só auto ou ausente; manual e skipped desligam (regressão: 'none' subia o vídeo)", () => {
    assert.equal(youtubeUploadEnabled(parseEditorResponse("none")!), false);
    assert.equal(youtubeUploadEnabled(parseSkipFlag("youtube")!), false);
    assert.equal(youtubeUploadEnabled(parseEditorResponse("all")!), true);
    const legacy = { ...defaultAutoConsent() };
    delete legacy.youtube;
    assert.equal(youtubeUploadEnabled(legacy), true);
  });
});

describe("construtores legados não dispensam o vídeo sem decisão do editor (#12599)", () => {
  it("defaultManualConsent grava youtube auto (o vídeo segue exigido na Etapa 5)", () => {
    const c = defaultManualConsent();
    assert.equal(c.youtube, "auto");
    assert.equal(c.newsletter, "manual");
    assert.equal(youtubeUploadEnabled(c), true);
  });

  it("parseEditorResponse com lista numérica grava youtube auto, qualquer combinação", () => {
    for (const input of ["1,3", "2,4,6", "13", "1,2,3,4,5,6,7,8,9,10,11,12,13,14"]) {
      const c = parseEditorResponse(input)!;
      assert.equal(c.youtube, "auto", input);
      assert.equal(youtubeUploadEnabled(c), true, input);
    }
  });

  it("'none' continua desligando tudo (decisão explícita do editor)", () => {
    assert.equal(parseEditorResponse("none")?.youtube, "skipped");
  });

  it("o gate do vídeo não dá skipped-by-consent com esses consents", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { assessVideoBeforePublish, PUBLISH_CONSENT_FILE } = await import("../scripts/lib/diaria/video-before-publish.ts");
    for (const consent of [defaultManualConsent(), parseEditorResponse("1,3,5")!]) {
      const dir = mkdtempSync(join(tmpdir(), "consent-12599-"));
      try {
        mkdirSync(join(dir, "_internal"), { recursive: true });
        writeFileSync(join(dir, PUBLISH_CONSENT_FILE), JSON.stringify(consent));
        const r = assessVideoBeforePublish(dir, "261110");
        assert.equal(r.status, "no-video", consent.source);
        assert.equal(r.blocking, true, consent.source);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
