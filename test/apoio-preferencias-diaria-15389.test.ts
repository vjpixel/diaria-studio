/**
 * #15389 — a edição diária na central de preferências do apoio (#14537), no
 * padrão das outras opções. Cobre: a config (`apoio_preferencias.diaria`), a
 * página só mostrando a diária com `PREF_DIARIA_ATIVA = "1"`, a escolha não
 * virando opt-out quando a caixa não foi mostrada, o sync no modo inverso
 * (a tag reúne só quem tem opt-out; sem preferência valendo, ela esvazia), o
 * Passo 3f do `brevo-diaria-run.ts` e a trava entre o `wrangler.toml` e a
 * config.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  APOIO_EMAIL_KINDS,
  APOIO_EMAIL_KIND_INFO,
  DEFAULT_DIARIA_OPTOUT_TAG,
  buildPrefRecord,
  isPrefDiariaAtiva,
  prefRecordKvKey,
  resolveApoioPreferenciasConfig,
  visibleApoioEmailKinds,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import { loadSyncOptOut, type PrefStoreDeps } from "../scripts/lib/apoio-preferencias-store.ts";
import { runKitApoioTagSync, type KitApoioTagSyncDeps } from "../scripts/lib/kit-apoio-tag-sync.ts";
import type { KitTagMember } from "../scripts/lib/shared/kit-apoio-tag.ts";
import { readApoioDiariaOptoutFlag, runBrevoDiaria, type ExecFn } from "../scripts/brevo-diaria-run.ts";
import { runDailyApply } from "../scripts/brevo-diaria-daily-apply.ts";
import { renderPreferenciasPage } from "../workers/artigos/src/preferencias-page.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const silent = () => {};
const NOW = new Date("2026-12-12T12:00:00Z");

function rootWithConfig(apoioPreferencias: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "apoio-pref-15389-"));
  writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ apoio_preferencias: apoioPreferencias }));
  return dir;
}

async function storeWith(optouts: Record<string, string[]>): Promise<PrefStoreDeps> {
  const entries: Record<string, string> = {};
  for (const [email, kinds] of Object.entries(optouts)) {
    entries[await prefRecordKvKey(email)] = JSON.stringify({ optouts: kinds, updated_at: NOW.toISOString() });
  }
  return {
    listKeys: async (prefix) => Object.keys(entries).filter((k) => k.startsWith(prefix)),
    getText: async (key) => entries[key] ?? null,
  };
}

describe("#15389 — a diária é um kind como os outros", () => {
  it("entra na lista com rótulo, descrição e o sync próprio", () => {
    assert.ok((APOIO_EMAIL_KINDS as readonly string[]).includes("diaria"));
    assert.equal(APOIO_EMAIL_KIND_INFO.diaria.label, "Edição diária");
    assert.equal(APOIO_EMAIL_KIND_INFO.diaria.syncScript, "scripts/sync-apoio-diaria-optout-tag-kit.ts");
  });
});

describe("#15389 — config apoio_preferencias.diaria", () => {
  it("ausente = desligada, tag padrão", () => {
    const r = resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"] });
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.config.diaria, { enabled: false, optoutTag: DEFAULT_DIARIA_OPTOUT_TAG });
    const off = resolveApoioPreferenciasConfig(undefined);
    assert.ok(off.ok && off.config.diaria.enabled === false);
  });

  it("ligada com o piloto desligado é erro, nunca default", () => {
    const r = resolveApoioPreferenciasConfig({ enabled: false, piloto_niveis: ["patrono"], diaria: { enabled: true } });
    assert.equal(r.ok, false);
  });

  it("tag vazia ou enabled não booleano são erro", () => {
    assert.equal(resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"], diaria: { optout_tag: " " } }).ok, false);
    assert.equal(resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"], diaria: { enabled: "sim" } }).ok, false);
  });

  it("a config real do repo resolve", () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { apoio_preferencias?: unknown };
    assert.ok(resolveApoioPreferenciasConfig(cfg.apoio_preferencias).ok);
  });
});

describe("#15389 — a página só mostra a diária com PREF_DIARIA_ATIVA = \"1\"", () => {
  it("visibleApoioEmailKinds esconde a diária quando desligada", () => {
    assert.ok(!visibleApoioEmailKinds({ diariaAtiva: false }).includes("diaria"));
    // #17315: o resumo semanal fica fora enquanto a chave dele estiver desligada.
    assert.deepEqual(
      visibleApoioEmailKinds({ diariaAtiva: true }),
      APOIO_EMAIL_KINDS.filter((k) => k !== "semanal"),
    );
  });

  it("só a string \"1\" liga", () => {
    assert.equal(isPrefDiariaAtiva("1"), true);
    for (const v of [undefined, "0", "", "true", 1, true]) assert.equal(isPrefDiariaAtiva(v), false);
  });

  const base = { emailMascarado: "a***@x.com", optouts: [], actionPath: "/preferencias?t=abc", salvo: false } as const;

  it("desligada: sem caixa da diária e com a nota antiga do descadastro", () => {
    const html = renderPreferenciasPage({ ...base, kinds: visibleApoioEmailKinds({ diariaAtiva: false }) });
    assert.doesNotMatch(html, /value="diaria"/);
    assert.match(html, /A edição diária não entra aqui/);
    // Sem `kinds` (chamador antigo) vale o mesmo.
    assert.doesNotMatch(renderPreferenciasPage({ ...base }), /value="diaria"/);
  });

  it("ligada: caixa e campo `mostrado` da diária, e a nota avisa que o descadastro tira tudo", () => {
    const html = renderPreferenciasPage({ ...base, kinds: visibleApoioEmailKinds({ diariaAtiva: true }) });
    assert.match(html, /name="mostrado" value="diaria"/);
    assert.match(html, /name="receber" value="diaria"/);
    assert.match(html, /Edição diária/);
    assert.match(html, /inclusive os do apoio/);
    assert.doesNotMatch(html, /A edição diária não entra aqui/);
  });

  // #15436: com a diária visível, o título deixa de ser "do apoio" e a
  // confirmação avisa que o opt-out da diária pode levar um dia.
  it("#15436 ligada: título e h1 cobrem a diária, e a confirmação avisa o prazo dela", () => {
    const kinds = visibleApoioEmailKinds({ diariaAtiva: true });
    const html = renderPreferenciasPage({ ...base, kinds, salvo: true });
    assert.match(html, /<title>Seus e-mails da diar\.ia\.br · diar\.ia\.br<\/title>/);
    assert.match(html, /<h1>Seus e-mails da diar\.ia\.br<\/h1>/);
    assert.doesNotMatch(html, /e-mails do apoio<\/(?:h1|title)>/);
    assert.match(html, /Na edição diária, a mudança pode levar até um dia para valer\./);
    // Sem salvar, nada de confirmação.
    assert.doesNotMatch(renderPreferenciasPage({ ...base, kinds }), /pode levar até um dia/);
  });

  it("#15436 desligada: título e confirmação seguem os do apoio, sem aviso da diária", () => {
    const html = renderPreferenciasPage({ ...base, kinds: visibleApoioEmailKinds({ diariaAtiva: false }), salvo: true });
    assert.match(html, /<h1>Seus e-mails do apoio<\/h1>/);
    assert.match(html, /Escolhas salvas\. Elas valem para os próximos envios\.<\/div>/);
    assert.doesNotMatch(html, /pode levar até um dia/);
  });

  it("diária escondida nunca vira opt-out no POST, e o opt-out anterior se mantém", () => {
    const mostrados = visibleApoioEmailKinds({ diariaAtiva: false });
    assert.deepEqual(buildPrefRecord([], NOW, { mostrados, anteriores: [] }).optouts.includes("diaria"), false);
    assert.ok(buildPrefRecord([...mostrados], NOW, { mostrados, anteriores: ["diaria"] }).optouts.includes("diaria"));
  });
});

describe("#15389 — sync no modo inverso (a tag reúne quem não quer a diária)", () => {
  function deps(desired: KitTagMember[], current: KitTagMember[], reg: { added: string[]; removed: string[] }) {
    const d: KitApoioTagSyncDeps = {
      findTagId: async () => 9,
      createTag: async () => ({ id: 9 }),
      fetchTagMembers: async () => current,
      fetchDesiredMembers: async () => desired,
      applyAdd: async (m) => {
        reg.added.push(m.email);
      },
      applyRemove: async (m) => {
        reg.removed.push(m.email);
      },
    };
    return d;
  }
  const piloto: KitTagMember[] = [
    { id: 1, email: "ana@x.com" },
    { id: 2, email: "bia@x.com" },
    { id: 3, email: "caio@x.com" },
  ];

  it("entra quem desmarcou a diária; sai quem voltou a querer; opt-out de outro e-mail não conta", async () => {
    const root = rootWithConfig({ enabled: true, piloto_niveis: ["patrono"], diaria: { enabled: true } });
    const optOut = await loadSyncOptOut(
      root,
      "diaria",
      silent,
      await storeWith({ "ana@x.com": ["diaria"], "caio@x.com": ["stack"] }),
    );
    const reg = { added: [] as string[], removed: [] as string[] };
    await runKitApoioTagSync({
      tagName: "optout-diaria",
      niveis: ["patrono"],
      push: true,
      // Sem force (review #15413): é o caminho de produção do Passo 3f.
      forceBlastRadius: false,
      log: silent,
      optOut,
      optOutMode: "only",
      // bia já estava na tag e voltou a querer a diária (sem opt-out no store).
      deps: deps(piloto, [{ id: 2, email: "bia@x.com" }], reg),
    });
    assert.deepEqual(reg.added, ["ana@x.com"]);
    assert.deepEqual(reg.removed, ["bia@x.com"]);
  });

  it("sem preferência valendo (optOut ausente), a tag esvazia: ninguém fica fora da diária", async () => {
    const reg = { added: [] as string[], removed: [] as string[] };
    await runKitApoioTagSync({
      tagName: "optout-diaria",
      niveis: ["patrono"],
      push: true,
      forceBlastRadius: false,
      log: silent,
      optOutMode: "only",
      deps: deps(piloto, [{ id: 1, email: "ana@x.com" }], reg),
    });
    assert.deepEqual(reg.added, []);
    assert.deepEqual(reg.removed, ["ana@x.com"]);
  });

  it("o modo padrão segue excluindo, como antes (#14537)", async () => {
    const root = rootWithConfig({ enabled: true, piloto_niveis: ["patrono"] });
    const optOut = await loadSyncOptOut(root, "stack", silent, await storeWith({ "ana@x.com": ["stack"] }));
    const reg = { added: [] as string[], removed: [] as string[] };
    await runKitApoioTagSync({
      tagName: "apoio-stack",
      niveis: ["patrono"],
      push: true,
      forceBlastRadius: true,
      log: silent,
      optOut,
      deps: deps(piloto, [], reg),
    });
    assert.deepEqual(reg.added, ["bia@x.com", "caio@x.com"]);
  });
});

describe("#15389 — Passo 3f do brevo-diaria-run", () => {
  const SCRIPT = "scripts/sync-apoio-diaria-optout-tag-kit.ts";
  function run(argv: string[], on: boolean | undefined, failSync = false) {
    const calls: string[] = [];
    const exec: ExecFn = (s) => {
      calls.push(s);
      return failSync && s === SCRIPT ? { code: 2, stdout: "", stderr: "KV fora" } : { code: 0, stdout: "", stderr: "" };
    };
    const result = runBrevoDiaria(argv, {
      rootDir: "/f",
      exec,
      ...(on === undefined ? {} : { apoioDiariaOptoutEnabled: () => on }),
    });
    return { calls, result };
  }

  it("ligado: dry-run no preflight e --push no apply", () => {
    assert.deepEqual(run([], true).result.steps.find((s) => s.script === SCRIPT)!.args, []);
    assert.deepEqual(run(["--apply"], true).result.steps.find((s) => s.script === SCRIPT)!.args, ["--push"]);
  });

  it("no apply roda ANTES dos passos duros da Brevo (abort deles não segura o opt-out)", () => {
    const { calls } = run(["--apply"], true);
    assert.equal(calls[0], SCRIPT);
  });

  it("falha do 3f avisa o efeito real, não o texto do pool Kit", () => {
    const w = run(["--apply"], true, true).result.warnings.find((x) => /Passo 3f/.test(x))!;
    assert.match(w, /desmarcou a diária/);
    assert.doesNotMatch(w, /pool Kit/);
  });

  it("desligado ou ausente: não roda", () => {
    assert.ok(!run(["--apply"], false).calls.includes(SCRIPT));
    assert.ok(!run(["--apply"], undefined).calls.includes(SCRIPT));
  });

  it("falha do sync é aviso, nunca derruba o run", () => {
    const r = run(["--apply"], true, true).result;
    assert.equal(r.code, 0);
    assert.ok(r.warnings.some((w) => /Passo 3f/.test(w)));
  });

  it("a flag lê apoio_preferencias.diaria.enabled; bloco inválido liga o passo para o erro aparecer", () => {
    assert.equal(readApoioDiariaOptoutFlag(rootWithConfig({ enabled: true, piloto_niveis: ["patrono"], diaria: { enabled: true } })), true);
    assert.equal(readApoioDiariaOptoutFlag(rootWithConfig({ enabled: true, piloto_niveis: ["patrono"] })), false);
    assert.equal(readApoioDiariaOptoutFlag(rootWithConfig({ enabled: false, diaria: { enabled: true } })), true);
  });

  it("config ilegível também liga o passo (o erro aparece em vez de sumir)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pref-15389-"));
    writeFileSync(join(dir, "platform.config.json"), "{ não é json");
    assert.equal(readApoioDiariaOptoutFlag(dir), true);
  });
});

describe("#15389 — kill switch da Brevo não desliga o opt-out da diária", () => {
  const SCRIPT = "scripts/sync-apoio-diaria-optout-tag-kit.ts";
  function deps(apoio: unknown, syncCode = 0) {
    const calls: string[] = [];
    const logs: string[] = [];
    const exec: ExecFn = (s) => {
      calls.push(s);
      return { code: s === SCRIPT ? syncCode : 0, stdout: "", stderr: "" };
    };
    return {
      calls,
      logs,
      d: {
        exec,
        now: () => new Date("2026-12-14T08:30:00Z"),
        readMarker: () => null,
        writeMarker: () => {},
        readPlatformConfig: () => ({ brevo_diaria: { stage5_target_total: null }, apoio_preferencias: apoio }),
        log: (m: string) => logs.push(m),
      },
    };
  }
  const ON = { enabled: true, piloto_niveis: ["patrono"], diaria: { enabled: true } };

  it("com a diária ligada, o evaluate-only também roda o 3f", () => {
    const { calls, d } = deps(ON);
    const r = runDailyApply(d);
    assert.equal(r.ran, "evaluate-only");
    assert.ok(calls.includes(SCRIPT));
    assert.equal(r.code, 0);
  });

  it("falha do 3f no evaluate-only vira aviso (exit 3), nunca 0 calado", () => {
    const { d } = deps(ON, 2);
    const r = runDailyApply(d);
    assert.equal(r.code, 3);
    assert.ok(r.warnings.some((w) => /Passo 3f/.test(w)));
  });

  it("com a diária desligada, o evaluate-only não roda o 3f", () => {
    const { calls, d } = deps({ enabled: true, piloto_niveis: ["patrono"] });
    runDailyApply(d);
    assert.ok(!calls.includes(SCRIPT));
  });
});

describe("#15389 — trava entre o Worker e a config", () => {
  it("PREF_DIARIA_ATIVA = \"1\" no wrangler.toml exige apoio_preferencias.diaria.enabled = true", () => {
    const toml = readFileSync(join(ROOT, "workers/artigos/wrangler.toml"), "utf8");
    const m = /^PREF_DIARIA_ATIVA\s*=\s*"([^"]*)"/m.exec(toml);
    assert.ok(m, "PREF_DIARIA_ATIVA ausente do wrangler.toml");
    const cfg = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { apoio_preferencias?: unknown };
    const r = resolveApoioPreferenciasConfig(cfg.apoio_preferencias);
    assert.ok(r.ok);
    if (r.ok && isPrefDiariaAtiva(m![1])) {
      assert.equal(r.config.diaria.enabled, true, "a página mostraria a diária sem o sync aplicando a escolha");
    }
  });
});
