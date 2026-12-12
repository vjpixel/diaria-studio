/**
 * test/claude-semanal-fontes-redirect-15402.test.ts (#15402)
 *
 * A fonte "Release notes dos apps Claude" de `kit_claude_semanal.sources`
 * apontava para `support.claude.com/en/articles/12138966-release-notes`, que
 * responde 302 para `claude.com/changelog`: a coleta lia o changelog com o
 * rótulo errado. A fonte passou a apontar direto para o changelog.
 *
 * Regressão: nenhuma fonte configurada aponta para uma URL que se sabe
 * redirecionar (tabela abaixo, conferida ao vivo), nenhuma fonte duplica o
 * destino de outra, e o changelog continua só de descoberta (#14845): é
 * página de changelog para `isClaudeChangelogUrl`, então nunca vira link de
 * item.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isClaudeChangelogUrl,
  normalizeClaudeSemanalUrl,
  resolveClaudeSemanalConfig,
} from "../scripts/lib/claude-semanal.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Redirects conhecidos de URLs oficiais (origem normalizada → destino). */
const KNOWN_REDIRECTS: Record<string, string> = {
  // #15402, conferido em 12/12/2026: HTTP 302.
  "https://support.claude.com/en/articles/12138966-release-notes": "https://claude.com/changelog",
  // sources_note (27/11/2026): o blog mudou de endereço.
  "https://claude.com/blog": "https://claude.com/resources/articles",
};

function loadSources() {
  const cfg = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
  const r = resolveClaudeSemanalConfig(cfg.kit_claude_semanal);
  assert.equal(r.ok, true, r.ok ? "" : r.reason);
  if (!r.ok) throw new Error("config inválida");
  return r.config.sources;
}

function resolvedTarget(url: string): string {
  const n = normalizeClaudeSemanalUrl(url);
  for (const [from, to] of Object.entries(KNOWN_REDIRECTS)) {
    if (normalizeClaudeSemanalUrl(from) === n) return normalizeClaudeSemanalUrl(to);
  }
  return n;
}

describe("fontes do Claude em Dia sem redirect (#15402)", () => {
  it("nenhuma fonte aponta para uma URL que redireciona", () => {
    const known = new Set(Object.keys(KNOWN_REDIRECTS).map(normalizeClaudeSemanalUrl));
    for (const s of loadSources()) {
      for (const u of [s.url, s.coverage_page].filter((x): x is string => typeof x === "string")) {
        assert.ok(!known.has(normalizeClaudeSemanalUrl(u)), `${s.name}: ${u} redireciona para outra URL`);
      }
    }
  });

  it("nenhuma fonte duplica o destino de outra", () => {
    const seen = new Map<string, string>();
    for (const s of loadSources()) {
      const t = resolvedTarget(s.url);
      assert.ok(!seen.has(t), `${s.name} e ${seen.get(t)} leem a mesma página (${t})`);
      seen.set(t, s.name);
    }
  });

  it("o changelog dos apps é fonte de página, só de descoberta (#14845)", () => {
    const changelog = loadSources().filter((s) => normalizeClaudeSemanalUrl(s.url) === normalizeClaudeSemanalUrl("https://claude.com/changelog"));
    assert.equal(changelog.length, 1, "claude.com/changelog configurado uma vez");
    assert.equal(changelog[0].kind, "page");
    assert.equal(isClaudeChangelogUrl(changelog[0].url), true, "changelog nunca é link de item");
  });
});
