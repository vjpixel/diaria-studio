/**
 * test/stage4-preview-detached-9678.test.ts (#9678)
 *
 * Guard de PLAYBOOK pro achado da edição 261006: `orchestrator-stage-4.md`
 * mandava subir os preview servers com `&` + `run_in_background: true`, e o
 * harness os matava no teto de tempo da background task durante um gate
 * longo. O código novo (`--detach`/`--ensure`, coberto em
 * `test/serve-preview-detach.test.ts`) não serve de nada se o playbook não o
 * ligar — exatamente a lição do #8123 (flag entregue, playbook nunca a usou).
 *
 * Trava, no texto do playbook diário:
 *   1. toda invocação que sobe servidor usa `--detach` ou `--ensure`, e
 *      nenhuma termina em `&` (background do shell = de volta à task);
 *   2. existe o passo de re-serve sob demanda (`--ensure`) pros DOIS previews;
 *   3. os DOIS Artifacts (newsletter e social) são publicados — o social
 *      ficou sem fallback na 261006.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readStage4Playbook, readStage4PlaybookWithFallback } from "../scripts/lib/stage4-playbook.ts";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYBOOK = resolve(ROOT, ".claude/agents/orchestrator-stage-4.md");
const text = readStage4Playbook(); // pré-gate + gate (#14033)
// #14944: o guard de --detach vale para TODA invocação, inclusive as do
// fallback (re-serve comando a comando de §4c.6b/§4d.1 passo 6).
const textWithFallback = readStage4PlaybookWithFallback();

/** Invocações (continuações de linha juntadas) que sobem servidor — têm `--file` E `--port`. */
function serveInvocations(src: string): string[] {
  const out: string[] = [];
  let buffer = "";
  for (const raw of src.split("\n")) {
    buffer += (buffer ? " " : "") + raw.replace(/\\$/, "").trim();
    if (raw.trimEnd().endsWith("\\")) continue;
    if (buffer.includes("serve-preview.ts") && buffer.includes("--file ") && buffer.includes("--port ")) {
      out.push(buffer);
    }
    buffer = "";
  }
  return out;
}

describe("#9678 — Stage 4 sobe os preview servers DESANEXADOS do harness", () => {
  const invocations = serveInvocations(textWithFallback);

  it("há invocações de serve-preview no playbook (o guard não está cego)", () => {
    assert.ok(invocations.length >= 6, `esperava ≥6 (4 serve + 2 ensure), achou ${invocations.length}`);
  });

  for (const inv of invocations) {
    it(`usa --detach/--ensure e nunca '&': ${inv.slice(0, 90)}…`, () => {
      assert.ok(/--detach\b|--ensure\b/.test(inv), `invocação sem --detach/--ensure: ${inv}`);
      assert.ok(!/&\s*$/.test(inv), `invocação em background do shell ('&'): ${inv}`);
    });
  }

  it("re-serve sob demanda (--ensure) cobre os DOIS previews", () => {
    const ensures = invocations.filter((i) => i.includes("--ensure"));
    assert.ok(ensures.some((i) => i.includes("--field newsletter_url")), "falta --ensure da newsletter");
    assert.ok(ensures.some((i) => i.includes("--field social_preview_url")), "falta --ensure do social");
  });

  it("nenhuma instrução manda rodar o serve-preview com run_in_background: true", () => {
    for (const line of text.split("\n")) {
      if (/serve-preview/.test(line) && /Rodar[^.]*com `run_in_background: true`/.test(line)) {
        assert.fail(`instrução de background pro serve-preview sobreviveu: ${line.slice(0, 160)}`);
      }
    }
  });

  it("os DOIS Artifacts (newsletter e social) são publicados no §4b", () => {
    // #15018: o file_path é o caminho REAL (data/ é junção para o Drive e a
    // tool Artifact recusa o caminho que passa por ela). O teste trava os dois
    // Artifacts E que cada placeholder sai do realpath do arquivo certo.
    assert.match(text, /Artifact\(file_path: "\{newsletter_embedded_realpath\}"/);
    assert.match(text, /Artifact\(file_path: "\{social_embedded_realpath\}"/);
    assert.match(
      text,
      /realpathSync\.native\(process\.argv\[1\]\)\)" \{EDITION_DIR\}\/_internal\/newsletter-final-embedded\.html` → `\{newsletter_embedded_realpath\}`/,
      "o realpath da newsletter deve ser resolvido sobre newsletter-final-embedded.html",
    );
    assert.match(
      text,
      /\{EDITION_DIR\}\/_internal\/social-preview-embedded\.html` → `\{social_embedded_realpath\}`/,
      "o realpath do social deve ser resolvido sobre social-preview-embedded.html",
    );
    assert.match(text, /SEMPRE os DOIS/, "o playbook deve dizer explicitamente que os dois Artifacts são obrigatórios");
  });
});
