/**
 * test/box-slot2-alternancia-9474.test.ts (#9474)
 *
 * Pin no slot 2 é last-writer-wins; `--unpin` só solta o slot se ele ainda
 * aponta pro arquivo de quem pede. `AE` é só o nome de outra caixa (a
 * alternância com o Artigo Especial acabou, #16905).
 * Também cobre o parsing/edição cirúrgica do snippet `retrospectiva-apoiadores.md`.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyBoxPin, isBoxSlotOwnedBy, type BoxesDivulgacaoConfig } from "../scripts/lib/box-slot-pin.ts";
import {
  RETROSPECTIVA_BOX_FILENAME,
  RETROSPECTIVA_BOX_HEADER,
  RETROSPECTIVA_TEMA_MAX_CHARS,
  RetrospectivaBoxFormatError,
  TIER_BLOCK,
  applyRetrospectivaBoxUpdate,
  buildDefaultRetrospectivaBox,
  normalizeTemas,
  parseTemasArg,
  runUpdateRetrospectivaBox,
} from "../scripts/update-retrospectiva-box.ts";
import { readRetrospectivaDivulgacaoState, retrospectivaDivulgacaoStatePath } from "../scripts/lib/mensal/retrospectiva-divulgacao.ts";
import { stitchNewsletter } from "../scripts/stitch-newsletter.ts";
import { extractBoxDivulgacao2 } from "../scripts/lib/newsletter-parse.ts";

const AE = "artigo-especial-apoiadores.md";
const RETRO = RETROSPECTIVA_BOX_FILENAME;
const base: BoxesDivulgacaoConfig = {
  boxes_divulgacao: { slot1: "livros-divulgacao.md", slot2: AE },
  boxes_divulgacao_auto: { enabled: true, pinned_slots: [1, 2] },
};

describe("applyBoxPin — pin e unpin no slot 2", () => {
  it("pin é last-writer-wins: a Retrospectiva assume o slot do Artigo Especial", () => {
    const next = applyBoxPin(base, { slot: 2, filename: RETRO, pin: true });
    assert.equal(next.boxes_divulgacao!.slot2, RETRO);
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, [1, 2]);
  });

  it("--unpin atrasado do Artigo Especial NÃO derruba o pin da Retrospectiva", () => {
    const retroPinned = applyBoxPin(base, { slot: 2, filename: RETRO, pin: true });
    const afterAeUnpin = applyBoxPin(retroPinned, { slot: 2, filename: AE, pin: false });
    assert.deepEqual(afterAeUnpin, retroPinned);
    assert.ok(isBoxSlotOwnedBy(afterAeUnpin, 2, RETRO));
  });

  it("--unpin atrasado da Retrospectiva NÃO derruba o pin do Artigo Especial (sentido inverso)", () => {
    const aeBack = applyBoxPin(applyBoxPin(base, { slot: 2, filename: RETRO, pin: true }), { slot: 2, filename: AE, pin: true });
    const afterRetroUnpin = applyBoxPin(aeBack, { slot: 2, filename: RETRO, pin: false });
    assert.deepEqual(afterRetroUnpin.boxes_divulgacao_auto!.pinned_slots, [1, 2]);
    assert.equal(afterRetroUnpin.boxes_divulgacao!.slot2, AE);
  });

  it("--unpin do dono atual solta o slot (sem apagar boxes_divulgacao.slot2)", () => {
    const r = applyBoxPin(base, { slot: 2, filename: AE, pin: false });
    assert.deepEqual(r.boxes_divulgacao_auto!.pinned_slots, [1]);
    assert.equal(r.boxes_divulgacao!.slot2, AE);
  });
});

const TEMAS = [
  "agentes de IA que saíram do teste e invadiram governos e empresas",
  "modelos mais capazes com mais risco e preço menor",
  "empresas brasileiras colocando agentes para trabalhar",
];
const INPUT = {
  mesLabel: "Setembro",
  temas: TEMAS,
  url: "https://retrospectiva.diar.ia.br/2609",
};

/**
 * Texto aprovado pelo editor na edição 261008 (#9845), sem o header. Única
 * diferença: o template junta os temas como "{t1}, {t2} e {t3}" (sem a vírgula
 * antes do "e" que o texto colado à mão na 261008 tinha).
 */
const APPROVED_BODY_2609 = `**Retrospectiva de Setembro**

Três temas marcaram o mês: **agentes de IA que saíram do teste e invadiram governos e empresas**, **modelos mais capazes com mais risco e preço menor** e **empresas brasileiras colocando agentes para trabalhar**. A Retrospectiva liga esses pontos e mostra as tendências por trás deles.

Apoiadores a partir do Clube recebem a Retrospectiva por e-mail e outras recompensas exclusivas.

[Ler a Retrospectiva](https://retrospectiva.diar.ia.br/2609)
`;

/** Arquivo como o script do #9474 o gerava (formato anterior ao #9845). */
const LEGACY_FILE = `<!--
nome: Retrospectiva do Mês
categoria: Retrospectiva
retrospectiva-apoiadores.md — box de divulgação da Retrospectiva do Mês
(recompensa Mantenedor/Patrono, R$25+). Slot 2, ALTERNANDO com
artigo-especial-apoiadores.md (quem publica por último ocupa o slot, #9474).
Reescrito por scripts/update-retrospectiva-box.ts (/diaria-mensal-apoiadores)
a cada ciclo — não editar título/frase-padrão/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o parágrafo do tier segue estável). Formato:
context/snippets/README.md.
-->

**Retrospectiva de Agosto**

A Retrospectiva de Agosto é: **"A IA que decide sozinha já está no seu banco"**. Três movimentos do mês explicam por que isso aconteceu agora.

Quem apoia a partir de R$25/mês recebe a Retrospectiva do Mês por e-mail e lê a edição completa na web.

[Ler a Retrospectiva](https://retrospectiva.diar.ia.br/2608)
`;

describe("snippet retrospectiva-apoiadores.md", () => {
  it("seed reproduz o texto aprovado (3 temas + tier completo), sem o título da retrospectiva", () => {
    const s = buildDefaultRetrospectivaBox(INPUT);
    assert.ok(s.startsWith(RETROSPECTIVA_BOX_HEADER));
    assert.equal(s, `${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`);
    assert.ok(s.includes(TIER_BLOCK));
    assert.ok(!/ é: /.test(s), "o título da retrospectiva não entra no box");
    assert.ok(!s.includes("Mantenedor)"), 'sem "(plano Mantenedor)"');
    // #11205: a marca nunca é "Diar.ia"; o bloco é um parágrafo geral, sem valor nem lista de benefícios.
    assert.ok(TIER_BLOCK.includes('a partir do Clube'));
    assert.ok(!/R\$\s?\d/.test(TIER_BLOCK));
    assert.ok(!/Diar\.ia\b|Quem torna/.test(s), 'sem o nome antigo da página nem a grafia "Diar.ia"');
  });

  it("temas: trim e ponto final removidos antes de montar o parágrafo", () => {
    const s = buildDefaultRetrospectivaBox({ ...INPUT, temas: [" um tema. ", "dois", "três."] });
    assert.match(s, /^Três temas marcaram o mês: \*\*um tema\*\*, \*\*dois\*\* e \*\*três\*\*\. A Retrospectiva liga esses pontos e mostra as tendências por trás deles\.$/m);
  });

  it("update cirúrgico no formato novo: troca título/temas/URL e preserva header + tier editados à mão", () => {
    const original = buildDefaultRetrospectivaBox(INPUT).replace("outras recompensas exclusivas.", "outras recompensas exclusivas (editado à mão).");
    const next = applyRetrospectivaBoxUpdate(original, {
      mesLabel: "Outubro",
      temas: ["tema a", "tema b", "tema c"],
      url: "https://retrospectiva.diar.ia.br/2610",
    });
    assert.match(next, /^\*\*Retrospectiva de Outubro\*\*$/m);
    assert.match(next, /^Três temas marcaram o mês: \*\*tema a\*\*, \*\*tema b\*\* e \*\*tema c\*\*\. A Retrospectiva liga/m);
    assert.match(next, /^\[Ler a Retrospectiva\]\(https:\/\/retrospectiva\.diar\.ia\.br\/2610\)$/m);
    assert.ok(next.includes("outras recompensas exclusivas (editado à mão)."));
    assert.ok(next.startsWith(RETROSPECTIVA_BOX_HEADER));
    assert.ok(!next.includes("Setembro"));
    assert.equal((next.match(/^Três temas/gm) ?? []).length, 1);
  });

  it("migração: arquivo no formato anterior (#9474) vira o formato novo, inclusive tier e header", () => {
    const next = applyRetrospectivaBoxUpdate(LEGACY_FILE, INPUT);
    assert.equal(next, `${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`);
    // idempotente: rodar de novo sobre o resultado não muda nada
    assert.equal(applyRetrospectivaBoxUpdate(next, INPUT), next);
  });

  it("migração preserva header editado à mão (só troca o header gerado pelo script)", () => {
    const custom = LEGACY_FILE.replace(/^<!--[\s\S]*?-->/, "<!-- nota do editor -->");
    const next = applyRetrospectivaBoxUpdate(custom, INPUT);
    assert.ok(next.startsWith("<!-- nota do editor -->\n\n**Retrospectiva de Setembro**"));
    assert.ok(next.includes(TIER_BLOCK));
  });

  it("corpo já no formato novo com o header antigo (estado real pós-261008): header atualizado, resto cirúrgico", () => {
    const legacyHeader = LEGACY_FILE.slice(0, LEGACY_FILE.indexOf("-->") + 3);
    const live = `${legacyHeader}\n\n${APPROVED_BODY_2609}`;
    assert.equal(applyRetrospectivaBoxUpdate(live, INPUT), `${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`);
  });

  it("header antigo com uma linha acrescentada à mão NÃO é sobrescrito (só o literal gerado é trocado)", () => {
    const edited = LEGACY_FILE.replace("categoria: Retrospectiva\n", "categoria: Retrospectiva\nnota: revisar em novembro\n");
    const next = applyRetrospectivaBoxUpdate(edited, INPUT);
    assert.ok(next.includes("nota: revisar em novembro"));
    assert.ok(next.includes(TIER_BLOCK));
  });

  it("CRLF: migração mantém CRLF em todas as linhas; BOM é preservado e o header ainda migra", () => {
    const crlf = LEGACY_FILE.replace(/\n/g, "\r\n");
    const next = applyRetrospectivaBoxUpdate(crlf, INPUT);
    assert.equal(next, `${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`.replace(/\n/g, "\r\n"));
    assert.equal(applyRetrospectivaBoxUpdate(next, INPUT), next);
    const withBom = applyRetrospectivaBoxUpdate(`﻿${LEGACY_FILE}`, INPUT);
    assert.equal(withBom, `﻿${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`);
  });

  it("temas com padrões de substituição ($&, $') entram literais (novo e migração)", () => {
    const temas = ["IA custa $& por mês", "preço $' de verdade", "fim $1"];
    const expected = "Três temas marcaram o mês: **IA custa $& por mês**, **preço $' de verdade** e **fim $1**.";
    assert.ok(applyRetrospectivaBoxUpdate(buildDefaultRetrospectivaBox(INPUT), { ...INPUT, temas }).includes(expected));
    assert.ok(applyRetrospectivaBoxUpdate(LEGACY_FILE, { ...INPUT, temas }).includes(expected));
  });

  it("formato divergente aborta com RetrospectivaBoxFormatError (nunca adivinha)", () => {
    assert.throws(() => applyRetrospectivaBoxUpdate("**Outro box**\n\ntexto", INPUT), RetrospectivaBoxFormatError);
    // formato anterior sem o tier de uma linha (editado à mão): não migra às cegas
    const semTier = LEGACY_FILE.replace(/^Quem apoia[^\n]*$/m, "Apoie a partir de R$25.");
    assert.throws(() => applyRetrospectivaBoxUpdate(semTier, INPUT), RetrospectivaBoxFormatError);
    // formato novo sem CTA
    const semCta = buildDefaultRetrospectivaBox(INPUT).replace(/^\[Ler a Retrospectiva\].*$/m, "");
    assert.throws(() => applyRetrospectivaBoxUpdate(semCta, INPUT), RetrospectivaBoxFormatError);
  });

  it("temas ≠ 3 (ou vazio) erra com mensagem clara", () => {
    assert.throws(() => buildDefaultRetrospectivaBox({ ...INPUT, temas: ["a", "b"] }), /exatamente 3 temas/);
    assert.throws(() => buildDefaultRetrospectivaBox({ ...INPUT, temas: ["a", "b", "c", "d"] }), /exatamente 3 temas/);
    assert.throws(() => normalizeTemas(["a", " ", "c"]), /tema vazio/);
    assert.throws(() => normalizeTemas(["a", "b\nc", "d"]), /quebra de linha/);
    assert.throws(() => normalizeTemas(["a", "x".repeat(RETROSPECTIVA_TEMA_MAX_CHARS + 1), "c"]), /máx\. 120/);
    assert.doesNotThrow(() => normalizeTemas(TEMAS));
  });

  it("CLI: --unpin ignora --temas inválido; sem --unpin, --temas com 2 itens sai com erro claro", () => {
    const dir = mkdtempSync(join(tmpdir(), "retro-cli-9845-"));
    try {
      const cfg = join(dir, "platform.config.json");
      writeFileSync(cfg, JSON.stringify(base, null, 2) + "\n");
      const script = join(import.meta.dirname, "..", "scripts", "update-retrospectiva-box.ts");
      const run = (...args: string[]) =>
        spawnSync(process.execPath, ["--import", "tsx", script, ...args, "--config", cfg, "--snippets-file", join(dir, RETRO), "--dry-run"], {
          encoding: "utf8",
        });
      const unpin = run("--unpin", "--temas", "a|b");
      assert.equal(unpin.status, 0, unpin.stderr);
      const bad = run("--cycle", "2609-10", "--temas", "a|b");
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /exatamente 3 temas/);
      const missing = run("--cycle", "2609-10");
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /--temas/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parseTemasArg: separa por | e valida a contagem", () => {
    assert.deepEqual(parseTemasArg("a | b |c."), ["a", "b", "c"]);
    assert.throws(() => parseTemasArg("a|b"), /exatamente 3 temas/);
    assert.throws(() => parseTemasArg("a|b|c|d"), /exatamente 3 temas/);
    assert.throws(() => parseTemasArg("a||c"), /tema vazio/);
  });
});

describe("runUpdateRetrospectivaBox — integração com arquivos", () => {
  let tmp: string;
  let configPath: string;
  let snippetsFile: string;
  const realishConfig = `{\n  "boxes_divulgacao": {\n    "slot1": "livros-divulgacao.md",\n    "slot2": "${AE}"\n  },\n  "boxes_divulgacao_auto": {\n    "enabled": true,\n    "pinned_slots": [1, 2]\n  },\n  "outra": [1, 2, 3]\n}\n`;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "box-9474-"));
    configPath = join(tmp, "platform.config.json");
    snippetsFile = join(tmp, "snippets", RETRO);
    writeFileSync(configPath, realishConfig);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const opts = () => ({
    cycle: "2609-10",
    temas: TEMAS as readonly string[] | undefined,
    unpin: false,
    pin: true,
    force: false,
    dryRun: false,
    snippetsFile,
    configPath,
    cycleDir: tmp,
  });

  it("publica: snippet criado, slot2 → Retrospectiva (diff cirúrgico), canal box done; 2ª vez pula", () => {
    const r = runUpdateRetrospectivaBox(opts());
    assert.equal(r.action, "updated");
    assert.ok(readFileSync(snippetsFile, "utf8").includes("retrospectiva.diar.ia.br/2609"));
    const cfgText = readFileSync(configPath, "utf8");
    assert.ok(cfgText.includes(`"slot2": "${RETRO}"`));
    assert.ok(cfgText.includes('"outra": [1, 2, 3]'), "arrays inline não podem ser expandidos (#9256/#495)");
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), "2609-10").channels.box?.status, "done");
    assert.equal(runUpdateRetrospectivaBox(opts()).action, "skipped");
  });

  it("dry-run não escreve nada", () => {
    runUpdateRetrospectivaBox({ ...opts(), dryRun: true });
    assert.ok(!existsSync(snippetsFile));
    assert.equal(readFileSync(configPath, "utf8"), realishConfig);
  });

  it("--unpin da Retrospectiva com o Artigo Especial no slot é no-op e não exige --temas", () => {
    const r = runUpdateRetrospectivaBox({ ...opts(), temas: undefined, cycle: undefined, unpin: true });
    assert.equal(r.action, "noop");
    assert.match((r as { reason: string }).reason, /não é o box da Retrospectiva/);
    assert.equal(readFileSync(configPath, "utf8"), realishConfig);
  });

  it("--unpin com um 3º valor no slot também é no-op, com o valor no motivo", () => {
    writeFileSync(configPath, realishConfig.replace(`"slot2": "${AE}"`, '"slot2": "outro-box.md"'));
    const r = runUpdateRetrospectivaBox({ ...opts(), temas: undefined, cycle: undefined, unpin: true });
    assert.equal(r.action, "noop");
    assert.match((r as { reason: string }).reason, /"outro-box\.md"/);
  });

  it("--unpin da Retrospectiva quando ELA é a dona: solta o slot sem tocar snippet nem state", () => {
    runUpdateRetrospectivaBox(opts());
    const r = runUpdateRetrospectivaBox({ ...opts(), temas: undefined, unpin: true });
    assert.deepEqual(r, { action: "updated", snippetWritten: false, configChanged: true });
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as BoxesDivulgacaoConfig;
    assert.deepEqual(cfg.boxes_divulgacao_auto!.pinned_slots, [1]);
    assert.equal(cfg.boxes_divulgacao!.slot2, RETRO);
  });

  it("retomar o slot depois de outra caixa assumir exige --force (canal box já done)", () => {
    runUpdateRetrospectivaBox(opts());
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as BoxesDivulgacaoConfig;
    cfg.boxes_divulgacao!.slot2 = AE;
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n");
    assert.equal(runUpdateRetrospectivaBox(opts()).action, "skipped");
    assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as BoxesDivulgacaoConfig).boxes_divulgacao!.slot2, AE);
    assert.equal(runUpdateRetrospectivaBox({ ...opts(), force: true }).action, "updated");
    assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as BoxesDivulgacaoConfig).boxes_divulgacao!.slot2, RETRO);
  });

  it("formato divergente num snippet existente: canal box failed, nada escrito, erro propaga", () => {
    mkdirSync(join(tmp, "snippets"), { recursive: true });
    writeFileSync(snippetsFile, "**Outro box**\n\ntexto\n");
    assert.throws(() => runUpdateRetrospectivaBox(opts()), RetrospectivaBoxFormatError);
    assert.equal(readFileSync(snippetsFile, "utf8"), "**Outro box**\n\ntexto\n");
    assert.equal(readFileSync(configPath, "utf8"), realishConfig);
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), "2609-10").channels.box?.status, "failed");
  });

  it("--temas ausente ou com ≠3 itens erra antes de tocar snippet, config ou state", () => {
    assert.throws(() => runUpdateRetrospectivaBox({ ...opts(), temas: undefined }), /--temas/);
    assert.throws(() => runUpdateRetrospectivaBox({ ...opts(), temas: ["a", "b"] }), /exatamente 3 temas/);
    assert.ok(!existsSync(snippetsFile));
    assert.equal(readFileSync(configPath, "utf8"), realishConfig);
    assert.equal(readRetrospectivaDivulgacaoState(retrospectivaDivulgacaoStatePath(tmp), "2609-10").channels.box, undefined);
  });

  it("snippet existente no formato anterior é migrado pelo runner (cenário real do ciclo 2609-10)", () => {
    mkdirSync(join(tmp, "snippets"), { recursive: true });
    writeFileSync(snippetsFile, LEGACY_FILE);
    assert.equal(runUpdateRetrospectivaBox(opts()).action, "updated");
    assert.equal(readFileSync(snippetsFile, "utf8"), `${RETROSPECTIVA_BOX_HEADER}\n\n${APPROVED_BODY_2609}`);
  });

  it("--no-pin escreve o snippet e não toca no config", () => {
    const r = runUpdateRetrospectivaBox({ ...opts(), pin: false });
    assert.deepEqual(r, { action: "updated", snippetWritten: true, configChanged: false });
    assert.equal(readFileSync(configPath, "utf8"), realishConfig);
  });

});

describe("header legado não descreve mais a alternância (#16905)", () => {
  const header = (recompensa: string, fecho: string) => `<!--
nome: Retrospectiva do Mês
categoria: Retrospectiva
retrospectiva-apoiadores.md — box de divulgação da Retrospectiva do Mês
(recompensa ${recompensa}). Slot 2, ALTERNANDO com
artigo-especial-apoiadores.md (quem publica por último ocupa o slot, #9474).
Reescrito por scripts/update-retrospectiva-box.ts (/diaria-mensal-apoiadores)
${fecho}
-->`;
  const FECHO_LISTA = `a cada ciclo — não editar título/parágrafo dos temas/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o bloco do tier, parágrafo + lista de benefícios,
segue estável). Formato: context/snippets/README.md.`;
  const FECHO_GERAL = `a cada ciclo — não editar título/parágrafo dos temas/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o texto geral dos apoiadores segue estável). Formato: context/snippets/README.md.`;

  it("header atual não fala em alternância nem no Artigo Especial", () => {
    assert.doesNotMatch(RETROSPECTIVA_BOX_HEADER, /altern|artigo/i);
  });

  for (const [recompensa, fecho] of [
    ["Mantenedor/Patrono, R$25+", FECHO_LISTA],
    ["Conselho/Núcleo, R$25+", FECHO_LISTA],
    ["Conselho/Núcleo", FECHO_GERAL],
    ["a partir do Clube, #12613", FECHO_GERAL],
    ["a partir do Clube, R$10+, #12613", FECHO_LISTA],
  ]) {
    it(`migra o header "${recompensa}" com expires já gravado, LF e CRLF`, () => {
      const legacy = header(recompensa, fecho).replace("<!--\n", "<!--\nexpires: 2026-12-31\n");
      const expected = `${RETROSPECTIVA_BOX_HEADER.replace("<!--\n", "<!--\nexpires: 2026-12-31\n")}\n\n${APPROVED_BODY_2609}`;
      const live = `${legacy}\n\n${APPROVED_BODY_2609}`;
      assert.equal(applyRetrospectivaBoxUpdate(live, INPUT), expected);
      assert.equal(
        applyRetrospectivaBoxUpdate(live.replace(/\n/g, "\r\n"), INPUT),
        expected.replace(/\n/g, "\r\n"),
      );
    });
  }

  it("header editado à mão perde só a frase da alternância", () => {
    const edited = header("a partir do Clube, #12613", "nota do editor");
    const next = applyRetrospectivaBoxUpdate(`${edited}\n\n${APPROVED_BODY_2609}`, INPUT);
    assert.doesNotMatch(next, /ALTERNANDO|artigo-especial/);
    assert.ok(next.includes("Pinado no slot 2 (#9474).\nReescrito"));
    assert.ok(next.includes("nota do editor"));
  });
});

describe("box da Retrospectiva pinado de fato RENDERIZA no slot 2 (cross-módulo com stitch-newsletter.ts)", () => {
  it("edição de 3 destaques: o box aparece no gap D2/D3 com o título e o link da página do mês", () => {
    const dir = mkdtempSync(join(tmpdir(), "retro-render-9474-"));
    try {
      mkdirSync(join(dir, "data", "snippets"), { recursive: true });
      writeFileSync(join(dir, "data", "snippets", RETRO), buildDefaultRetrospectivaBox(INPUT), "utf8");
      const internalDir = join(dir, "_internal");
      mkdirSync(internalDir, { recursive: true });
      writeFileSync(join(internalDir, "02-d1-draft.md"), "**DESTAQUE 1 | 🚀**\n\n[**T1**](https://e.com/d1)\n\nbody1");
      writeFileSync(join(internalDir, "02-d2-draft.md"), "**DESTAQUE 2 | 🔬**\n\n[**T2**](https://e.com/d2)\n\nbody2");
      writeFileSync(join(internalDir, "02-d3-draft.md"), "**DESTAQUE 3 | ⚖️**\n\n[**T3**](https://e.com/d3)\n\nbody3");
      writeFileSync(join(internalDir, "01-approved-capped.json"), JSON.stringify({ coverage: { line: "cov" } }));
      const pinned = applyBoxPin(base, { slot: 2, filename: RETRO, pin: true });
      const out = stitchNewsletter({
        d1Path: join(internalDir, "02-d1-draft.md"),
        d2Path: join(internalDir, "02-d2-draft.md"),
        d3Path: join(internalDir, "02-d3-draft.md"),
        approvedCappedPath: join(internalDir, "01-approved-capped.json"),
        editionDir: dir,
        snippetsRootDir: dir,
        boxesDivulgacao: { slot1: null, slot2: pinned.boxes_divulgacao!.slot2 as string },
      });
      const box = extractBoxDivulgacao2(out);
      assert.ok(box, "o box da Retrospectiva deve aparecer no slot 2");
      assert.match(box!, /Três temas marcaram o mês: \*\*agentes de IA/);
      assert.match(box!, /outras recompensas exclusivas/);
      assert.match(box!, /retrospectiva\.diar\.ia\.br\/2609/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
