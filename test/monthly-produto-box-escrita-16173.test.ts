/**
 * #16173: a troca do box gravava o draft com `writeFileSync` direto. Falha no
 * meio (disco cheio) deixava o draft cortado, o rollback o pulava calado
 * (`owned === undefined`) e o relatório dizia que tudo voltou.
 *
 * Só diretório temporário; o preview é um dublê.
 */
import { describe, it, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PRODUTO_BOX_RECORD } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { refreshStaleProdutoBox } from "../scripts/monthly-produto-box.ts";

const CYCLE = "2611-12";
const CONFIG = {
  monthly_produto_box: { snippet: "news65.md", schedule: [{ snippet: "aula.md", until: "2026-12-17" }], utm_source: "clarice" },
};
const AULA = "<!--\nexpires: 2026-12-17\n-->\n\nAula gratuita de 17/12\n\n[Quero a aula](https://diar.ia.br/aula?utm_source=diaria)\n";
const NEWS65 =
  "<!--\nexpires: 2026-12-31\ncupom: NEWS65\n-->\n\n**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=x)\n";
const DRAFT =
  "**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula gratuita de 17/12\n\n→ [Quero a aula](https://diar.ia.br/aula?utm_source=clarice)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n";

const roots: string[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "box-escrita-16173-"));
  roots.push(root);
  const dir = join(root, "data", "monthly", CYCLE);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  mkdirSync(join(root, "data", "snippets"), { recursive: true });
  writeFileSync(join(root, "data", "snippets", "aula.md"), AULA);
  writeFileSync(join(root, "data", "snippets", "news65.md"), NEWS65);
  writeFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "aula.md", expires: "2026-12-17" }));
  writeFileSync(join(dir, "draft.md"), DRAFT);
  writeFileSync(join(root, "platform.config.json"), JSON.stringify(CONFIG));
  return { root, dir };
}

/** 1ª gravação do draft falha no meio: metade dos bytes sai, depois ENOSPC. */
function failDraftWriteHalfway(beforeThrow?: () => void): void {
  const real = fs.writeFileSync;
  let failed = false;
  mock.method(fs, "writeFileSync", (path: fs.PathOrFileDescriptor, data: string | Buffer, opts?: fs.WriteFileOptions) => {
    if (!failed && typeof path === "string" && basename(path).includes("draft.md")) {
      failed = true;
      real(path, data.slice(0, Math.floor(data.length / 2)), opts);
      beforeThrow?.();
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
    return real(path, data, opts);
  });
  syncBuiltinESMExports();
}

afterEach(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const ok = () => ({ ok: true, detail: "ok" });

describe("#16173 troca do box: gravação interrompida", () => {
  it("escrita parcial do draft não corta o arquivo; registro volta e não sobra temporário", () => {
    const { root, dir } = setup();
    const record = readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8");
    failDraftWriteHalfway();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: ok });
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /ENOSPC/);
    assert.match(r.message ?? "", /Draft, registro e HTML voltaram ao estado anterior/);
    assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), DRAFT);
    assert.equal(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8"), record);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes("tmp")), []);
  });

  it("draft diferente do snapshot sem escrita conhecida da troca é relatado, nunca pulado calado", () => {
    const { root, dir } = setup();
    failDraftWriteHalfway(() => {
      const tmp = join(dir, "outro");
      fs.appendFileSync(tmp, "mudou por fora\n");
      renameSync(tmp, join(dir, "draft.md"));
    });
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: ok });
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /o draft\.md mudou depois da troca.*NAO foi restaurado/);
    assert.doesNotMatch(r.message ?? "", /Draft, registro e HTML voltaram ao estado anterior/);
    assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), "mudou por fora\n");
  });

  it("erro de restauro e arquivo preservado saem na mesma mensagem", () => {
    const { root, dir } = setup();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(join(dir, "draft.md"), "edicao do editor\n");
        mkdirSync(join(dir, "_internal", "cloudflare-preview.html")); // ler um diretório lança EISDIR
        return { ok: false, detail: "KV fora" };
      },
    });
    assert.match(r.message ?? "", /restauro de 1 arquivo\(s\) FALHOU.*EISDIR/s);
    assert.match(r.message ?? "", /o draft\.md mudou depois da troca/);
  });

  it("gravação atômica mantém o symlink e a permissão do draft", { skip: process.platform === "win32" }, () => {
    const { root, dir } = setup();
    const real = join(root, "draft-real.md");
    renameSync(join(dir, "draft.md"), real);
    chmodSync(real, 0o600);
    symlinkSync(real, join(dir, "draft.md"));
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: ok });
    assert.equal(r.status, "refreshed", r.message ?? "");
    assert.ok(lstatSync(join(dir, "draft.md")).isSymbolicLink());
    assert.equal(statSync(real).mode & 0o777, 0o600);
    assert.match(readFileSync(real, "utf8"), /pay\.hotmart/);
  });
});
