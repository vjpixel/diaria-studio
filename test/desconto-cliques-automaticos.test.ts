import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  carregarDesconto,
  criarDesconto,
  montarDesconto,
  type CargaDesconto,
} from "../scripts/lib/desconto-cliques-automaticos.ts";
import { avaliarNivel, marcar, NIVEIS, type PessoaCliques } from "../scripts/lib/cliques-automaticos.ts";
import { loadUnifiedPostsCache } from "../scripts/box-click-report.ts";
import { loadClicksWithSource } from "../scripts/monthly-click-sections.ts";
import { cliquesPorAssinante, motivoParaNaoGravar } from "../scripts/medir-cliques-automaticos.ts";

// Dados sintéticos: ids e URLs inventados.
const URL_A = "https://exemplo.invalid/a?utm_source=x";
const URL_B = "https://exemplo.invalid/b";

const artefato = montarDesconto({
  geradoEm: "2026-12-28T00:00:00Z",
  nivel: "intermediario",
  marcados: new Set(["r1", "r2"]),
  datas: new Map([["100", "2026-12-01"]]),
  cliques: [
    { edicao: "100", url: URL_A, key: "r1" },
    { edicao: "100", url: URL_A, key: "r2" },
    { edicao: "100", url: URL_A, key: "humano" },
    { edicao: "100", url: URL_B, key: "r1" },
    { edicao: "999", url: URL_A, key: "r1" },
  ],
});
const carga: CargaDesconto = { ok: true, artefato };
const linha = (url: string, n: number) => ({
  url,
  email: { unique_clicks: n, unique_verified_clicks: n, verified_clicks: n },
});

describe("desconto de cliques de verificador (#17332)", () => {
  it("o artefato só tem contagens por edição e URL", () => {
    assert.deepEqual(artefato.edicoes, { "100": { data: "2026-12-01", urls: { [URL_A]: 2, [URL_B]: 1 } } });
    assert.doesNotMatch(JSON.stringify(artefato), /r1|r2|humano/);
  });

  it("desconta por link, sem mutar a entrada, e diz quanto", () => {
    const d = criarDesconto(carga);
    const post = { broadcast_id: 100, stats: { clicks: [linha(URL_A, 5), linha(URL_B, 1)] } };
    const [out] = d.posts([post]);
    assert.deepEqual(out.stats.clicks.map((c) => c.email.unique_verified_clicks), [3, 0]);
    assert.equal(post.stats.clicks[0].email.unique_verified_clicks, 5);
    assert.match(d.resumo(), /2 assinante\(s\) marcado\(s\), 3 clique\(s\) por link descontado\(s\) em 1 edição/);
  });

  it("sem artefato ou sem a edição: não desconta e não diz zero", () => {
    const ausente = criarDesconto({ ok: false, motivo: "artefato ausente" });
    const post = { broadcast_id: 100, stats: { clicks: [linha(URL_A, 5)] } };
    assert.equal(ausente.posts([post])[0].stats.clicks[0].email.unique_verified_clicks, 5);
    assert.match(ausente.resumo(), /NÃO descontados \(artefato ausente\)/);
    assert.doesNotMatch(ausente.resumo(), /0 clique/);

    const d = criarDesconto(carga);
    d.posts([{ broadcast_id: 101, stats: { clicks: [linha(URL_A, 5)] } }, { stats: { clicks: [linha(URL_A, 1)] } }]);
    assert.match(d.resumo(), /1 edição\(ões\) do Kit SEM dado por assinante, não descontadas \(ex\.: 101\)/);
    assert.match(d.resumo(), /1 envio\(s\) sem medição possível \(Beehiiv\)/);
  });

  it("carga distingue ausente, ilegível e formato errado", () => {
    const dir = mkdtempSync(join(tmpdir(), "desc-17332-"));
    const p = join(dir, "d.json");
    assert.deepEqual(carregarDesconto(p), { ok: false, motivo: "artefato ausente" });
    writeFileSync(p, "{");
    assert.equal(carregarDesconto(p).ok, false);
    writeFileSync(p, JSON.stringify({ versao: 1, assinantes_marcados: 0, edicoes: { "1": {} } }));
    assert.equal(carregarDesconto(p).ok, false);
    writeFileSync(p, JSON.stringify(artefato));
    assert.equal(carregarDesconto(p).ok, true);
  });

  it("CSV: desconta na leitura só o envio principal do dia e recalcula o CTR", () => {
    const csv = [
      "date,post_title,base_url,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct",
      '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,100,5,5,5.00',
      "2026-12-01,Envio de teste,https://exemplo.invalid/a,1,1,1,100.00",
      "2026-11-01,Antiga,https://exemplo.invalid/a,100,5,5,5.00",
    ].join("\n");
    const d = criarDesconto(carga);
    const out = d.csv(csv).split("\n");
    assert.equal(out[1], '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,100,3,3,3.00');
    assert.equal(out[2], "2026-12-01,Envio de teste,https://exemplo.invalid/a,1,1,1,100.00");
    assert.equal(out[3], "2026-11-01,Antiga,https://exemplo.invalid/a,100,5,5,5.00");
    assert.match(d.resumo(), /2 clique\(s\)/);
  });

  it("CSV com data recente fora do artefato sai como PARCIAL, com as datas", () => {
    const cab = "date,post_title,base_url,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct";
    const linhaCsv = (data: string) => `${data},T,https://exemplo.invalid/a,100,5,5,5.00`;
    const d = criarDesconto(carga);
    d.csv([cab, linhaCsv("2026-12-01"), linhaCsv("2026-12-09"), linhaCsv("2026-08-01")].join("\n"));
    const r = d.resumo();
    assert.match(r, /PARCIAL\. .*2 clique\(s\)/);
    assert.match(r, /1 data\(s\) do CSV posteriores à medição, NÃO descontadas: 2026-12-09/);
    assert.match(r, /1 data\(s\) do CSV anteriores à primeira edição medida \(Beehiiv\).*2026-08-01/);
    assert.doesNotMatch(r, /envio do Kit fora do artefato/);

    const muitas = criarDesconto(carga);
    const dias = ["02", "03", "04", "05", "06", "07", "08"].map((n) => linhaCsv(`2026-12-${n}`));
    muitas.csv([cab, ...dias].join("\n"));
    assert.match(muitas.resumo(), /7 data\(s\).*2026-12-08, 2026-12-07, 2026-12-06, 2026-12-05, 2026-12-04 e mais 2/);

    const coberto = criarDesconto(carga);
    coberto.csv([cab, linhaCsv("2026-12-01")].join("\n"));
    assert.doesNotMatch(coberto.resumo(), /PARCIAL/);
  });

  it("os cliques lidos do store usam a mesma chave de assinante de coletar", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE event (subscriber_id INTEGER, platform TEXT, type TEXT, edicao TEXT, url TEXT)");
    const ins = db.prepare("INSERT INTO event VALUES (?, ?, ?, '100', ?)");
    ins.run(7, "kit", "click", URL_A);
    ins.run(7, "kit", "click", URL_A);
    ins.run(8, "kit", "click", null);
    ins.run(9, "beehiiv", "click", URL_A);
    assert.deepEqual(cliquesPorAssinante(db).map((c) => ({ ...c })), [{ edicao: "100", url: URL_A, key: "7" }]);
    db.close();
  });

  it("ranking das caixas e digest mensal leem o desconto", () => {
    const dir = mkdtempSync(join(tmpdir(), "desc-17332-"));
    const broadcasts = join(dir, "broadcasts");
    const posts = join(dir, "posts");
    mkdirSync(broadcasts);
    mkdirSync(posts);
    const clicks = [{ url: URL_A, unique_clicks: 5, click_to_delivery_rate: 0, click_to_open_rate: 0 }];
    writeFileSync(
      join(broadcasts, "100.json"),
      JSON.stringify({ id: 100, subject: "s", status: "completed", send_at: "2026-12-01T09:00:00Z", clicks }),
    );
    writeFileSync(join(posts, "kit_100.json"), JSON.stringify({ stats: { clicks } }));
    const avisos: string[] = [];
    const [post] = loadUnifiedPostsCache(join(dir, "sem-beehiiv"), broadcasts, {
      desconto: carga,
      avisar: (l) => avisos.push(l),
    });
    assert.equal(post.stats?.clicks?.[0].email?.unique_verified_clicks, 3);
    assert.match(avisos[0], /2 clique\(s\)/);
    const mensal = loadClicksWithSource("100", join(dir, "sem-beehiiv"), posts, criarDesconto(carga));
    assert.deepEqual([...mensal.clicks.values()], [3]);
  });

  it("não grava o artefato com horário faltando", () => {
    const q = (chave: string) => ({ chave, buscar: async () => 1, gravar: () => {} });
    assert.match(motivoParaNaoGravar([], {})!, /nenhuma consulta/);
    assert.match(motivoParaNaoGravar([q("a"), q("b")], { a: 1 })!, /1 de 2/);
    assert.equal(motivoParaNaoGravar([q("a")], { a: null }), null);
  });

  it("leitores e CTR da base não mudam com o artefato montado", () => {
    const eds = ["1", "2", "3", "4", "5"];
    const robo: PessoaCliques = {
      key: "r1",
      dominio: "corp.invalid",
      recebidas: new Set(eds),
      clicadas: new Set(eds),
      links: new Map(eds.map((e) => [e, 8])),
      minutos: new Map(eds.map((e) => [e, 3])),
      leitor: { status: "active", totalReceived: 5, totalUniqueClicked: 5, totalUniqueOpened: 5 } as never,
    };
    const antes = structuredClone(robo);
    const nivel = NIVEIS[1];
    const r0 = avaliarNivel([robo], eds, nivel).impacto;
    const a = montarDesconto({
      geradoEm: "2026-12-28",
      nivel: nivel.nome,
      marcados: marcar([robo], nivel),
      datas: new Map([["1", "2026-12-01"]]),
      cliques: [{ edicao: "1", url: URL_A, key: "r1" }],
    });
    criarDesconto({ ok: true, artefato: a }).posts([{ broadcast_id: 1, stats: { clicks: [linha(URL_A, 1)] } }]);
    const r1 = avaliarNivel([robo], eds, nivel).impacto;
    assert.deepEqual(robo, antes);
    assert.equal(r1.leitores, r0.leitores);
    assert.equal(r1.ctrBasePct, r0.ctrBasePct);
  });

  it("leitor.ts e leitor-store não importam o desconto", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["scripts/lib/leitor.ts", "scripts/lib/leitor-store.ts"]) {
      assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /desconto-cliques/, f);
    }
  });
});
