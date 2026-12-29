/**
 * #17495: a pontuação dos artigos (afinidade e perfil de audiência) lê o mesmo
 * desconto de verificadores do #17332, com o mesmo tudo ou nada. Dados inventados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadAudienceSignals } from "../scripts/lib/audience-affinity.ts";
import { caminhoDoDesconto, montarDesconto } from "../scripts/lib/desconto-cliques-automaticos.ts";
import { main as updateAudience } from "../scripts/update-audience.ts";

const A = "https://exemplo.invalid/materia-a";
const B = "https://exemplo.invalid/materia-b";
const HEADER = "date,post_title,anchor,base_url,domain,category,origin,unique_opens,unique_verified_clicks,ctr_pct";
const linha = (date: string, url: string, category: string, clicks: number) =>
  `${date},t,titulo,${url},exemplo.invalid,${category},BR,100,${clicks},${clicks}.00`;

function escrever(path: string, conteudo: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, conteudo);
}

/** Mercado (A) tem 6 cliques, 4 de verificador; Pesquisa (B) tem 4. */
function raiz(extra: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "desc-pontuacao-"));
  const data = join(root, "data");
  escrever(
    join(data, "link-ctr-table.csv"),
    [HEADER, linha("2026-11-30", A, "Mercado", 6), linha("2026-11-30", B, "Pesquisa", 4), ...extra].join("\n"),
  );
  escrever(
    caminhoDoDesconto(data),
    JSON.stringify(
      montarDesconto({
        geradoEm: "2026-12-28T00:00:00Z",
        nivel: "intermediario",
        marcados: new Set(["r1", "r2", "r3", "r4"]),
        datas: new Map([["100", "2026-11-30"]]),
        cliques: ["r1", "r2", "r3", "r4"].map((key) => ({ edicao: "100", url: A, key })),
      }),
    ),
  );
  return { root, data };
}

/** Edição diária (10 links com clique) fora da medição. */
const semMedida = Array.from({ length: 10 }, (_, i) =>
  linha("2026-08-31", `https://exemplo.invalid/antiga-${i}`, "Outro", 1),
);

function perfil(root: string, data: string): string {
  const outPath = join(root, "perfil.md");
  const res = updateAudience({
    outPath,
    historyDir: join(root, "hist"),
    ctrCsvPath: join(data, "link-ctr-table.csv"),
    surveyJsonPath: join(data, "nao-existe.json"),
    pubJsonPath: join(data, "nao-existe.json"),
    h4HistoryPath: join(data, "h4.jsonl"),
    editionsDir: join(data, "editions"),
    dbPath: join(data, "nao-existe.db"),
    subscriberBackend: "beehiiv",
    today: new Date("2026-12-29T12:00:00Z"),
    spawnFn: (() => ({})) as never,
    warnFn: () => {},
  });
  assert.equal(res.ok, true);
  return readFileSync(outPath, "utf8");
}

describe("desconto de verificadores na pontuação (#17495)", () => {
  it("janela coberta: afinidade e perfil saem descontados", () => {
    const { root, data } = raiz();
    try {
      const s = loadAudienceSignals(root);
      assert.ok(s.ctrByCategory.get("Mercado")! < s.ctrByCategory.get("Pesquisa")!);
      const md = perfil(root, data);
      assert.match(md, /\*\*Cliques de verificador automático \(#17332\):\*\* 4 assinante/);
      // (2 + 4) cliques em 200 aberturas; cru seria 5.00%.
      assert.match(md, /CTR médio geral: 3\.00%/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("edição diária sem medida no histórico: tudo cru, e o perfil diz", () => {
    const { root, data } = raiz(semMedida);
    try {
      const s = loadAudienceSignals(root);
      assert.ok(s.ctrByCategory.get("Mercado")! > s.ctrByCategory.get("Pesquisa")!);
      assert.match(perfil(root, data), /NÃO descontados nesta comparação/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
