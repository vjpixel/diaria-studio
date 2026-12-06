/**
 * test/stage-4-box-private-claude-link-14825.test.ts (#14825)
 *
 * `box-divulgacao-private-claude-link` (Stage 4, error): box de divulgação com
 * link do claude.ai que só abre logado na conta do editor.
 *
 * Cenário real: a caixa do quiz agendada para a 261207 (#14819,
 * `quiz-nivel-claude.md`) nasceu apontando para um artefato privado do Claude;
 * o quiz foi publicado depois em diar.ia.br/quiz/nivel-ia (#14820). O corpo do
 * box abaixo é o do snippet em `data/snippets/quiz-nivel-claude.md` de
 * 05/12/2026, verbatim; a versão quebrada troca só o link pelo do artefato.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBoxDivulgacaoPrivateClaudeLink, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { findPrivateClaudeLink, isPrivateClaudeUrl } from "../scripts/lib/shared/private-claude-link.ts";

const PUBLIC_LINK =
  "https://diar.ia.br/quiz/nivel-ia?utm_source=diaria&utm_medium=email&utm_campaign=delegue-claude&utm_content=caixa-quiz-nivel";
const PRIVATE_LINK = "https://claude.ai/artifacts/3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f";

function reviewedWithBox(link: string): string {
  return [
    "**DESTAQUE 1 | 🚀 PRODUTO**",
    "",
    "**[Título D1](https://d1.example.com/a)**  ",
    "",
    "Corpo do destaque 1.",
    "",
    "---",
    "",
    "**Descubra seu nível no uso de IA em 8 perguntas**",
    "",
    "São situações de trabalho, como pedir uma proposta a partir do briefing, conferir um relatório antes de mandar ao cliente e decidir o que a IA pode fazer no seu e-mail. No fim, você vê se o seu uso de IA é básico, intermediário ou avançado, e em que ponto tem mais a ganhar.",
    "",
    "Cada resposta vem com a explicação, então o teste ensina enquanto mede.",
    "",
    `[Fazer o teste](${link})`,
    "",
    "---",
    "",
    "**DESTAQUE 2 | 🚀 PRODUTO**",
    "",
    "**[Título D2](https://d2.example.com/b)**  ",
    "",
    "Corpo do destaque 2.",
    "",
  ].join("\n");
}

function editionWith(md: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "box-private-claude-14825-"));
  writeFileSync(join(dir, "02-reviewed.md"), md);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("checkBoxDivulgacaoPrivateClaudeLink (#14825)", () => {
  it("caixa do quiz com o link do artefato privado → error gate-blocking", () => {
    const { dir, cleanup } = editionWith(reviewedWithBox(PRIVATE_LINK));
    try {
      const v = checkBoxDivulgacaoPrivateClaudeLink(dir);
      assert.equal(v.length, 1, JSON.stringify(v));
      assert.equal(v[0].rule, "box-divulgacao-private-claude-link");
      assert.equal(v[0].severity, "error");
      assert.match(v[0].message, /slot 1/);
      assert.ok(v[0].message.includes(PRIVATE_LINK));
    } finally {
      cleanup();
    }
  });

  it("mesma caixa com o link de diar.ia.br/quiz/nivel-ia → sem violação", () => {
    const { dir, cleanup } = editionWith(reviewedWithBox(PUBLIC_LINK));
    try {
      assert.deepEqual(checkBoxDivulgacaoPrivateClaudeLink(dir), []);
    } finally {
      cleanup();
    }
  });

  it("link privado fora de box (corpo de destaque) não é desta regra", () => {
    const md = reviewedWithBox(PUBLIC_LINK).replace("Corpo do destaque 1.", `Veja ${PRIVATE_LINK}.`);
    const { dir, cleanup } = editionWith(md);
    try {
      assert.deepEqual(checkBoxDivulgacaoPrivateClaudeLink(dir), []);
    } finally {
      cleanup();
    }
  });

  it("02-reviewed.md ausente → []", () => {
    const dir = mkdtempSync(join(tmpdir(), "box-private-claude-14825-empty-"));
    try {
      assert.deepEqual(checkBoxDivulgacaoPrivateClaudeLink(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registrada no STAGE_4_RULES como stage 4", () => {
    const rule = STAGE_4_RULES.find((r) => r.id === "box-divulgacao-private-claude-link");
    assert.ok(rule);
    assert.equal(rule.stage, 4);
    assert.equal(rule.source_issue, "#14825");
  });
});

describe("isPrivateClaudeUrl / findPrivateClaudeLink (#14825)", () => {
  it("acusa conversa, projeto, artefato não publicado e telas da conta", () => {
    for (const u of [
      PRIVATE_LINK,
      "https://claude.ai/chat/0b1c2d3e-aaaa-bbbb-cccc-000000000000",
      "https://claude.ai/project/0b1c2d3e-aaaa-bbbb-cccc-000000000000",
      "https://www.claude.ai/artifacts/abc",
      "https://claude.ai/new",
      "https://claude.ai/recents",
    ]) {
      assert.equal(isPrivateClaudeUrl(u), true, u);
    }
  });

  it("não acusa o que é público: artefato publicado, share, home, claude.site, outros domínios", () => {
    for (const u of [
      "https://claude.ai/public/artifacts/3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f",
      "https://claude.ai/share/0b1c2d3e-aaaa-bbbb-cccc-000000000000",
      "https://claude.ai/",
      "https://claude.ai/download",
      "https://claude.site/artifacts/abc",
      "https://www.anthropic.com/news/claude",
      PUBLIC_LINK,
      "não é url",
    ]) {
      assert.equal(isPrivateClaudeUrl(u), false, u);
    }
  });

  it("acha o link em markdown, sem levar o parêntese de fechamento", () => {
    assert.equal(findPrivateClaudeLink(`[Fazer o teste](${PRIVATE_LINK}) e mais`), PRIVATE_LINK);
    assert.equal(findPrivateClaudeLink(`[Fazer o teste](${PUBLIC_LINK})`), null);
  });
});
