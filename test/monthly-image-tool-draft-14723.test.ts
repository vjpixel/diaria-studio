/**
 * #14723 — o PARA ENCERRAR do `draft.md` da mensal saía do snippet com
 * "Gemini para criar imagens" fixo. O render corrigia a saída (#10826), mas o
 * draft revisado no gate da Etapa 4 continuava dizendo Gemini com as imagens
 * saindo do ChatGPT (`image_generator: "codex"`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyImageToolToMonthlyDraft } from "../scripts/lib/mensal/monthly-image-tool-draft.ts";
import { runImageToolCredit } from "../scripts/monthly-image-tool-credit.ts";

const TOOLS =
  "Nesta edição da **diar.ia.br**, usei Claude Code para automatizar parte da pesquisa e criar resumos, Gemini para criar imagens e Wispr Flow para ganhar velocidade com comandos de voz.";

// Um destaque que cita "Gemini para criar imagens" como FATO não pode mudar.
const DESTAQUE_LINE = "O Google liberou o Gemini para criar imagens em alta resolução no plano gratuito.";

const DRAFT = [
  "**ASSUNTO**",
  "1. Assunto",
  "",
  "**DESTAQUE 1 | IMAGEM**",
  "",
  DESTAQUE_LINE,
  "",
  "**PARA ENCERRAR**",
  "",
  "Quer sugerir um tema? Responda a este e-mail.",
  "",
  TOOLS,
  "",
].join("\n");

describe("#14723 — draft do mensal credita o gerador real no PARA ENCERRAR", () => {
  it("cenário da issue: image_generator codex → draft diz ChatGPT, sem 'Gemini para criar imagens' no encerramento", () => {
    const res = applyImageToolToMonthlyDraft(DRAFT, "codex");
    assert.equal(res.changed, true);
    assert.equal(res.linesChanged, 1);
    assert.equal(res.hasEncerramento, true);
    const encerramento = res.draft.slice(res.draft.indexOf("**PARA ENCERRAR**"));
    assert.match(encerramento, /ChatGPT para criar imagens/);
    assert.doesNotMatch(encerramento, /Gemini para criar imagens/);
  });

  it("menção a 'Gemini para criar imagens' fora do PARA ENCERRAR fica intacta", () => {
    const res = applyImageToolToMonthlyDraft(DRAFT, "codex");
    assert.ok(res.draft.includes(DESTAQUE_LINE));
  });

  it("gerador gemini: nada muda (idempotente)", () => {
    const res = applyImageToolToMonthlyDraft(DRAFT, "gemini");
    assert.equal(res.changed, false);
    assert.equal(res.draft, DRAFT);
  });

  it("segunda aplicação é no-op", () => {
    const once = applyImageToolToMonthlyDraft(DRAFT, "codex").draft;
    const twice = applyImageToolToMonthlyDraft(once, "codex");
    assert.equal(twice.changed, false);
    assert.equal(twice.draft, once);
  });

  it("marcador {{IMAGE_TOOL}} no encerramento é preenchido", () => {
    const draft = DRAFT.replace("Gemini para criar imagens e Wispr", "{{IMAGE_TOOL}} para criar imagens e Wispr");
    const res = applyImageToolToMonthlyDraft(draft, "codex");
    assert.match(res.draft, /ChatGPT para criar imagens e Wispr/);
    assert.doesNotMatch(res.draft, /\{\{IMAGE_TOOL\}\}/);
  });

  it("draft CRLF preserva os terminadores de linha", () => {
    const crlf = DRAFT.replace(/\n/g, "\r\n");
    const res = applyImageToolToMonthlyDraft(crlf, "codex");
    assert.equal(res.changed, true);
    assert.equal(res.draft, crlf.replace("Gemini para criar imagens e Wispr", "ChatGPT para criar imagens e Wispr"));
  });

  it("label ENCERRAMENTO legado também conta", () => {
    const draft = DRAFT.replace("**PARA ENCERRAR**", "**ENCERRAMENTO**");
    assert.match(applyImageToolToMonthlyDraft(draft, "codex").draft, /ChatGPT para criar imagens/);
  });

  it("draft sem encerramento: hasEncerramento false, nada muda", () => {
    const draft = "**ASSUNTO**\n1. X\n\n" + TOOLS + "\n";
    const res = applyImageToolToMonthlyDraft(draft, "codex");
    assert.equal(res.hasEncerramento, false);
    assert.equal(res.draft, draft);
  });
});

describe("#14723 — CLI monthly-image-tool-credit grava o draft com o gerador resolvido", () => {
  function withDir(fn: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "img-tool-14723-"));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const quiet = () => {};

  it("config image_generator codex, sem sidecars → draft passa a dizer ChatGPT", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "draft.md"), DRAFT, "utf8");
      const code = runImageToolCredit({ monthlyDir: dir, config: { image_generator: "codex" }, dryRun: false, log: quiet });
      assert.equal(code, 0);
      const out = readFileSync(join(dir, "draft.md"), "utf8");
      assert.match(out, /ChatGPT para criar imagens e Wispr/);
      assert.ok(out.includes(DESTAQUE_LINE));
    });
  });

  it("sidecars da Etapa 3 vencem o config", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "draft.md"), DRAFT, "utf8");
      mkdirSync(join(dir, "_internal"));
      for (const d of ["d1", "d2", "d3"]) {
        writeFileSync(join(dir, "_internal", `04-${d}-generator.json`), JSON.stringify({ generator: "cloudflare" }));
      }
      runImageToolCredit({ monthlyDir: dir, config: { image_generator: "codex" }, dryRun: false, log: quiet });
      assert.match(readFileSync(join(dir, "draft.md"), "utf8"), /Cloudflare FLUX para criar imagens/);
    });
  });

  it("--dry-run não grava", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "draft.md"), DRAFT, "utf8");
      runImageToolCredit({ monthlyDir: dir, config: { image_generator: "codex" }, dryRun: true, log: quiet });
      assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), DRAFT);
    });
  });

  it("draft ausente: exit 0 sem criar arquivo", () => {
    withDir((dir) => {
      assert.equal(runImageToolCredit({ monthlyDir: dir, config: {}, dryRun: false, log: quiet }), 0);
    });
  });
});

describe("#17957 — rodar o passo de novo não desfaz a edição do editor", () => {
  const run = (dir: string, generator: string, logs: string[] = []) =>
    runImageToolCredit({
      monthlyDir: dir,
      config: { image_generator: generator },
      dryRun: false,
      env: {},
      log: (m) => logs.push(m),
    });

  /** Etapa 2 (1ª rodada) → edição do editor → Etapa 4 (2ª rodada). */
  function cycle(edit: (d: string) => string, second: string, first = DRAFT, gen = "codex") {
    const dir = mkdtempSync(join(tmpdir(), "img-tool-17957-"));
    try {
      const path = join(dir, "draft.md");
      writeFileSync(path, first, "utf8");
      run(dir, gen);
      const edited = edit(readFileSync(path, "utf8"));
      writeFileSync(path, edited, "utf8");
      const logs: string[] = [];
      run(dir, second, logs);
      run(dir, second);
      return { edited, out: readFileSync(path, "utf8"), logs: logs.join("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const nomes of ["Gemini", "Codex e Gemini", "Codex, Gemini", "o Gemini"]) {
    it(`editor escreveu "${nomes}" → fica, com aviso`, () => {
      const res = cycle((d) => d.replace("ChatGPT para criar", `${nomes} para criar`), "codex");
      assert.equal(res.out, res.edited);
      assert.match(res.logs, /editado depois da geração/);
    });
  }

  it("#10826: texto intocado é realinhado quando o gerador muda", () => {
    const res = cycle((d) => d.replace("Quer sugerir", "Quer propor"), "comfyui");
    assert.match(res.out, /resumos, ComfyUI para criar imagens/);
    assert.match(res.out, /Quer propor/);
  });

  it("texto que nasceu de {{IMAGE_TOOL}} também é realinhado", () => {
    const first = DRAFT.replace("Gemini para criar", "{{IMAGE_TOOL}} para criar");
    assert.match(cycle((d) => d, "antigravity", first).out, /resumos, Gemini para criar imagens/);
  });

  it("marcador colado pelo editor depois é resolvido", () => {
    const res = cycle((d) => d.replace("ChatGPT para criar", "Codex e {{IMAGE_TOOL}} para criar"), "codex");
    assert.match(res.out, /Codex e ChatGPT para criar imagens/);
  });

  it("editor trocou a ferramenta de automação: agy não desfaz na 2ª rodada", () => {
    const res = applyImageToolToMonthlyDraft(DRAFT, "gemini", { DIARIA_EDITION_BACKEND: "agy" }, ["resumos, Gemini"]);
    assert.equal(res.draft, DRAFT); // "Claude Code" posto pelo editor fica
  });
});
