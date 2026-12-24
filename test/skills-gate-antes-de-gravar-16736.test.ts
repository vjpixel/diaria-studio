/**
 * #16736 — três skills gravavam ou agendavam sem a conferência que prometem.
 * Trava o texto: push de audiência só depois do gate (apoiadores), nada de
 * `--volume` sem resposta do editor (Clarice), agendamento pelo script (Brevo).
 * Só lê os SKILL.md; não executa integração nenhuma.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skill = (name: string) =>
  readFileSync(resolve(root, `.claude/skills/${name}/SKILL.md`), "utf8").replace(/\r\n/g, "\n");

/** Trecho entre dois títulos/marcadores; falha se algum sumir (senão o teste passa vazio). */
function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(a >= 0, `marcador ausente: ${start}`);
  assert.ok(b > a, `marcador ausente: ${end}`);
  return text.slice(a, b);
}

/** Linhas de comando (`npx tsx scripts/...`), sem o comentário de fim de linha. */
const commands = (text: string) =>
  [...text.matchAll(/npx tsx (scripts\/[^\s`]+\.ts)([^\n`#]*)/g)].map((m) => ({
    script: m[1],
    args: m[2].trim(),
  }));

const AUDIENCE = /sync-apoio-nivel-kit|sync-apoio-mensal-tag-kit|build-apoiador-allowlist/;

describe("mensal-apoiadores: audiência só é gravada depois do gate (#16736)", () => {
  const text = skill("diaria-mensal-apoiadores");

  it("nenhum comando de audiência leva --push antes do gate", () => {
    const beforeGate = commands(between(text, "## Passo 0 —", "## Passo 2b —")).filter((c) =>
      AUDIENCE.test(c.script),
    );
    assert.deepEqual(
      new Set(beforeGate.map((c) => c.script)),
      new Set([
        "scripts/sync-apoio-nivel-kit.ts",
        "scripts/sync-apoio-mensal-tag-kit.ts",
        "scripts/build-apoiador-allowlist.ts",
      ]),
    );
    for (const c of beforeGate) assert.doesNotMatch(c.args, /--push/, c.script);
    // Prosa inclusive: um `--push` de audiência antes do gate não volta por texto.
    assert.doesNotMatch(
      between(text, "## Passo 0 —", "## Passo 2 —"),
      /(sync-apoio-[a-z-]+-kit|build-apoiador-allowlist)\.ts[^\n]*(\n\s*)?--push|\/diaria-apoios-sync[^\n]*--push/,
    );
  });

  it("o gate mostra o diff e o Passo 2b grava na ordem, com espera de convergência", () => {
    assert.ok(text.indexOf("## Passo 2 —") < text.indexOf("## Passo 2b —"));
    assert.match(between(text, "## Passo 2 —", "## Passo 2b —"), /Audiência \(Passo 0\.6, nada gravado ainda/);
    const push = between(text, "## Passo 2b —", "## Passo 3 —");
    const order = [
      "sync-apoio-nivel-kit.ts --push",
      "Esperar o nível convergir",
      "sync-apoio-mensal-tag-kit.ts --show-emails",
      "sync-apoio-mensal-tag-kit.ts --push",
      "build-apoiador-allowlist.ts --push",
    ].map((s) => push.indexOf(s));
    assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.match(text, /\*\*`--dry-run` para aqui\*\*, sem nenhum `--push`/);
  });
});

describe("clarice-envio: sem resposta não há --volume (#16736)", () => {
  const text = skill("diaria-clarice-envio");

  it("manda parar sem resposta e não trata silêncio como confirmação", () => {
    assert.match(text, /Sem resposta do editor, parar/);
    assert.doesNotMatch(
      text.replace(/\n#?\s*/g, " "),
      /(não\s+respond\w+|sem\s+resposta|silêncio|sem\s+editor)[^.;]{0,120}?(\bsegue\b|\bseguir\b|\bassum\w+|vale como|mesmo volume)/i,
    );
    assert.match(text, /# 2a\. Editor respondeu[^\n]*\nnpx tsx scripts\/clarice-envio-run\.ts --volume/);
  });

  it("invocação sem gate roda sem --volume e registra default_policy", () => {
    const block = between(text, "**Invocação declarada sem gate**", "# 2a.");
    assert.match(block, /sem `--volume`/);
    assert.match(block, /`default_policy`/);
    assert.deepEqual(commands(block), [{ script: "scripts/clarice-envio-run.ts", args: "" }]);
  });
});

describe("brevo-diaria: Passo 8 agenda pelo script (#16736)", () => {
  const text = skill("diaria-brevo-diaria");
  const passo8 = between(text, "## Passo 8 —", "## Fora de escopo");

  it("usa schedule-daily-brevo.ts, só com flags que o script lê", () => {
    const scripts = commands(passo8).map((c) => c.script);
    assert.deepEqual(scripts, ["scripts/resolve-edition-scheduled-at.ts", "scripts/schedule-daily-brevo.ts"]);
    for (const s of scripts) assert.ok(existsSync(resolve(root, s)), s);
    const source = scripts.map((s) => readFileSync(resolve(root, s), "utf8")).join("\n");
    const flags = [...passo8.matchAll(/--([a-z][a-z-]+)/g)].map((m) => m[1]);
    assert.ok(flags.includes("edition-dir") && flags.includes("scheduled-at"));
    for (const flag of flags) assert.ok(source.includes(`"${flag}"`), `flag inexistente: --${flag}`);
  });

  it("não volta a mandar o PUT manual", () => {
    assert.doesNotMatch(
      text,
      /PUT\s+\S*emailCampaigns|-X\s*PUT|--request[\s=]+PUT|"scheduledAt"|Não existe script|chamada\s+direta à API Brevo/i,
    );
  });
});
