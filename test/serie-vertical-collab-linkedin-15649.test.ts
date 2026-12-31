/**
 * test/serie-vertical-collab-linkedin-15649.test.ts (#15649)
 *
 * Decisão do editor de 15/12/2026 para a série vertical: (1) a página
 * diar.ia.br entra como COLABORADORA do post do perfil no LinkedIn, no lugar do
 * `linkedin_page_repost`; (2) um episódio só sai numa conta depois dos
 * anteriores (`ordem_por_conta`, conferida no gate); (3) grade de 2 horários,
 * 12:00 e 17:30 BRT. O código da grade e da ordem veio na PR #15653; aqui
 * travam a saída do repost dos destinos da série (sem mexer no vertical da
 * edição) e a prosa da skill. Sem rede e sem disco além da leitura do repo.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSeriePreset, parseVerticalDefaults } from "../scripts/lib/diaria/serie-vertical.ts";
import { loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");
const section = (from: string, to: string) => {
  const a = skill.indexOf(from);
  const b = skill.indexOf(to, a + 1);
  assert.ok(a > -1 && b > a, `seção ${from} não achada`);
  return skill.slice(a, b);
};

describe("#15649 destinos: collab substitui o repost só na série", () => {
  it("vertical_por_rede.destinos sem linkedin_page_repost, com linkedin_profile", () => {
    const d = parseVerticalDefaults(CONFIG).destinos;
    assert.ok(!d.includes("linkedin_page_repost"));
    assert.ok(d.includes("linkedin_profile"), "a collab entra no post do perfil: ele continua destino");
  });

  it("nenhuma série redefine destinos com o repost", () => {
    for (const slug of Object.keys(CONFIG.publishing.series).filter((k) => !k.endsWith("_note"))) {
      assert.ok(!parseSeriePreset(CONFIG, slug).destinos.includes("linkedin_page_repost"), slug);
    }
  });

  it("a grade da série segue 12:00 e 17:30", () => {
    // retrospectiva-2026 tem grade própria (#18118).
    for (const slug of Object.keys(CONFIG.publishing.series).filter((k) => !k.endsWith("_note") && k !== "retrospectiva-2026")) {
      assert.deepEqual(parseSeriePreset(CONFIG, slug).horarios, ["12:00", "17:30"], slug);
    }
  });

  it("o vertical da edição (/diaria-publica) mantém o repost da página", () => {
    assert.equal(CONFIG.publishing.shorts.linkedin_page_repost, true);
    assert.equal(loadShortsConfig(CONFIG).linkedinPageRepost, true);
  });
});

describe("#15649 skill /diaria-serie-vertical", () => {
  it("abre com 1 por horário da grade e a collab no lugar do repost", () => {
    const intro = section("# /diaria-serie-vertical", "## Passo 0a");
    assert.match(intro, /1 por horário da grade/);
    assert.match(intro, /12:00 e 17:30 BRT/);
    assert.match(intro, /\*\*colaboradora\*\*/);
    assert.match(intro, /`linkedin_page_repost` saiu dos destinos/);
    assert.doesNotMatch(intro, /reposta o post do `linkedin_profile`/);
  });

  it("Passo 0 explica o ordem_por_conta e a regra do atrasado mais antigo", () => {
    const p0 = section("## Passo 0 — Resolver", "## Passo 1");
    assert.match(p0, /`ordem_por_conta`/);
    assert.match(p0, /`faltando`/);
    assert.match(p0, /`depois`/);
    assert.match(p0, /o horário vai para o atrasado mais antigo/);
  });

  it("gate mostra a ordem por conta e a collab", () => {
    const p3 = section("## Passo 3", "## Passo 4");
    assert.match(p3, /\*\*Ordem por conta \(#15649\)\.\*\*/);
    assert.match(p3, /ordem por conta: ok em todos os destinos/);
    assert.match(p3, /atrasado mais antigo pega este horário/);
    assert.match(p3, /collab\s+no LinkedIn \(Passo 4b/);
  });

  it("Passo 4b: Editar publicação > Adicionar colaboradores > diar.ia.br > Salvar e aceite pela URL da página", () => {
    const p4b = section("## Passo 4b", "## Passo 5");
    assert.match(p4b, /\*\*Editar publicação\*\* > \*\*Adicionar colaboradores\*\* > `diar\.ia\.br`\s+> \*\*Salvar\*\*/);
    assert.ok(
      p4b.includes(
        "https://www.linkedin.com/feed/update/{urn}/?actorCompanyId=110742958&openCollaboratorList=false&autoAcceptCollabInvitation=true",
      ),
      "URL do aceite como página",
    );
    assert.match(p4b, /video-publish-registry-status\.ts\s+--corte \{slug\}/);
    assert.match(p4b, /diaria-linkedin-collab-\{slug\}/);
    assert.match(p4b, /diaria-linkedin-collab-\{slug\}-r\{N\+1\}/);
    assert.match(p4b, /Esta é a tentativa \{N\}\s+\(a 1ª task é N=1, taskId sem sufixo\)/);
    assert.match(p4b, /este prompt com \{N\} trocado por \{N\+1\}/);
    assert.match(p4b, /corte \{slug\},\s+tentativa 1"/);
    assert.match(p4b, /Nunca repostar/);
  });

  it("Passo 1 não pede mais chave para o repost; Passo 6 relata a collab", () => {
    assert.doesNotMatch(section("## Passo 1", "## Passo 2"), /`linkedin_page_repost`: sem chave/);
    const p6 = section("## Passo 6", "## Capa:");
    assert.match(p6, /collab da página no LinkedIn/);
    assert.doesNotMatch(p6, /o repost da página/);
  });
});
