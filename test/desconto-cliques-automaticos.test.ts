import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  carregarDesconto,
  criarDesconto,
  descontarJanela,
  montarDesconto,
  type CargaDesconto,
} from "../scripts/lib/desconto-cliques-automaticos.ts";
import { avaliarNivel, marcar, NIVEIS, type PessoaCliques } from "../scripts/lib/cliques-automaticos.ts";
import { loadUnifiedPostsCache } from "../scripts/box-click-report.ts";
import { loadClicksWithSource } from "../scripts/monthly-click-sections.ts";
import { cliquesPorAssinante, motivoParaNaoGravar } from "../scripts/medir-cliques-automaticos.ts";
import {
  ensureSubscriber,
  openDiariaSubscribersDb,
  recordEvent,
  upsertSubscription,
} from "../scripts/lib/diaria-subscribers-db.ts";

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
/** 10 links com clique: o que faz uma edição contar como diária. */
const diaria = () => Array.from({ length: 10 }, (_, i) => linha(`https://exemplo.invalid/d${i}`, 1));
const epoch = (iso: string) => Math.floor(Date.parse(`${iso}T09:00:00Z`) / 1000);
const cab = "date,post_title,base_url,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct";
const linhaCsv = (data: string, url = "https://exemplo.invalid/a") => `${data},T,${url},100,5,5,5.00`;
const diaCsv = (data: string) => Array.from({ length: 10 }, (_, i) => linhaCsv(data, `https://exemplo.invalid/d${i}`));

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

  it("sem artefato: não desconta e não diz zero", () => {
    const ausente = criarDesconto({ ok: false, motivo: "artefato ausente" });
    const post = { broadcast_id: 100, stats: { clicks: [linha(URL_A, 5)] } };
    assert.equal(ausente.posts([post])[0].stats.clicks[0].email.unique_verified_clicks, 5);
    assert.match(ausente.resumo(), /NÃO descontados \(artefato ausente\)/);
    assert.doesNotMatch(ausente.resumo(), /0 clique/);
  });

  it("comparação é tudo ou nada: diária fora da medição deixa todas cruas", () => {
    const medida = { broadcast_id: 100, publish_date: epoch("2026-12-01"), stats: { clicks: [linha(URL_A, 5)] } };
    for (const [fora, aviso] of [
      [{ broadcast_id: 101, publish_date: epoch("2026-12-09"), stats: { clicks: diaria() } }, /Posteriores à medição: 2026-12-09; atualizar/],
      [{ publish_date: epoch("2026-08-01"), stats: { clicks: diaria() } }, /Sem medida \(Beehiiv[^:]*: 2026-08-01/],
    ] as const) {
      const d = criarDesconto(carga);
      const [a] = d.posts([medida, fora]);
      assert.equal(a.stats!.clicks![0].email!.unique_verified_clicks, 5);
      assert.match(d.resumo(), /NÃO descontados nesta comparação: 1 edição/);
      assert.match(d.resumo(), aviso);
    }
  });

  it("teste, aviso e zero clique não travam o desconto", () => {
    const d = criarDesconto(carga);
    const [a] = d.posts([
      { broadcast_id: 100, stats: { clicks: [linha(URL_A, 5)] } },
      { broadcast_id: 101, stats: { clicks: [linha(URL_A, 1)] } },
      { broadcast_id: 102, stats: { clicks: diaria().map((c) => linha(c.url, 0)) } },
    ]);
    assert.equal(a.stats.clicks[0].email.unique_verified_clicks, 3);
    assert.doesNotMatch(d.resumo(), /NÃO|SEM/);
  });

  it("edição com poucos links na hora da medição que depois vira diária trava o desconto", () => {
    // 999 tinha 1 URL no store quando o artefato foi montado.
    const d = criarDesconto(carga);
    const [a] = d.posts([
      { broadcast_id: 100, publish_date: epoch("2026-12-01"), stats: { clicks: [linha(URL_A, 5)] } },
      { broadcast_id: 999, publish_date: epoch("2026-12-02"), stats: { clicks: diaria() } },
    ]);
    assert.equal(a.stats.clicks[0].email.unique_verified_clicks, 5);
    assert.match(d.resumo(), /NÃO descontados nesta comparação.*2026-12-02/);
  });

  it("carga distingue ausente, ilegível e formato errado", () => {
    const dir = mkdtempSync(join(tmpdir(), "desc-17332-"));
    const p = join(dir, "d.json");
    assert.deepEqual(carregarDesconto(p), { ok: false, motivo: "artefato ausente" });
    writeFileSync(p, "{");
    assert.equal(carregarDesconto(p).ok, false);
    writeFileSync(p, JSON.stringify({ versao: 1, assinantes_marcados: 0, edicoes: { "1": {} } }));
    assert.equal(carregarDesconto(p).ok, false);
    for (const ruim of [
      { ...artefato, gerado_em: undefined },
      { ...artefato, gerado_em: "ontem" },
      { ...artefato, assinantes_marcados: -1 },
      { ...artefato, edicoes: { "100": { data: "2026-12-01", urls: { [URL_A]: "2" } } } },
    ]) {
      writeFileSync(p, JSON.stringify(ruim));
      const c = carregarDesconto(p);
      assert.equal(c.ok, false);
      assert.match(criarDesconto(c).resumo(), /NÃO descontados/);
    }
    writeFileSync(p, JSON.stringify(artefato));
    assert.equal(carregarDesconto(p).ok, true);
  });

  it("CSV: desconta na leitura só o envio principal do dia e recalcula o CTR", () => {
    const csv = [
      "date,post_title,base_url,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct",
      '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,100,5,5,5.00',
      "2026-12-01,Envio de teste,https://exemplo.invalid/a,1,1,1,100.00",
      '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,2,1,1,50.00',
      "2026-11-01,Antiga,https://exemplo.invalid/a,100,5,5,5.00",
    ].join("\n");
    const d = criarDesconto(carga);
    const out = d.csv(csv).split("\n");
    assert.equal(out[1], '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,100,3,3,3.00');
    assert.equal(out[2], "2026-12-01,Envio de teste,https://exemplo.invalid/a,1,1,1,100.00");
    assert.equal(out[3], '2026-12-01,"Edição, com vírgula",https://exemplo.invalid/a,2,1,1,50.00');
    assert.equal(out[4], "2026-11-01,Antiga,https://exemplo.invalid/a,100,5,5,5.00");
    assert.match(d.resumo(), /2 clique\(s\)/);
  });

  it("CSV: diária fora da medição dentro da janela deixa tudo cru; fora da janela, não", () => {
    const raw = [cab, ...diaCsv("2026-08-01"), linhaCsv("2026-12-01")].join("\n");
    const d = criarDesconto(carga);
    assert.equal(d.csv(raw), raw);
    assert.match(d.resumo(), /NÃO descontados nesta comparação.*2026-08-01/);
    for (const janela of [{ ultimas: 1 }, { desde: "2026-12-01" }]) {
      const r = criarDesconto(carga);
      assert.match(r.csv(raw, janela), /2026-12-01,T,https:\/\/exemplo\.invalid\/a,100,3,3,3\.00/);
      assert.doesNotMatch(r.resumo(), /NÃO/);
    }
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
    const crus = loadUnifiedPostsCache(join(dir, "sem-beehiiv"), broadcasts);
    const avisos: string[] = [];
    const janela = descontarJanela(new Map([["261201", crus[0]]]), carga, (l) => avisos.push(l));
    assert.equal(janela.get("261201")?.stats?.clicks?.[0].email?.unique_verified_clicks, 3);
    assert.match(avisos[0], /2 clique\(s\)/);
    const mensal = loadClicksWithSource("100", join(dir, "sem-beehiiv"), posts, criarDesconto(carga));
    assert.deepEqual([...mensal.clicks.values()], [3]);
  });

  it("não grava o artefato com medição incompleta ou vazia", () => {
    const q = (chave: string) => ({ chave, buscar: async () => 1, gravar: () => {} });
    const eds = ["1", "2", "3", "4", "5"];
    const p = (minutos: number[]): PessoaCliques => ({
      key: "r1",
      dominio: "corp.invalid",
      recebidas: new Set(eds),
      clicadas: new Set(eds),
      links: new Map(eds.map((e) => [e, 8])),
      minutos: new Map(minutos.map((m, i) => [eds[i], m])),
    });
    const m = (pessoa: PessoaCliques, timingEdicoes = 20, janela = eds) => ({
      pessoas: [pessoa],
      nivel: NIVEIS[1],
      timingEdicoes,
      janela: new Set(janela),
    });
    const ok = p([3, 3, 3]);
    assert.equal(motivoParaNaoGravar([q("a")], { a: 3 }, m(ok)), null);
    assert.match(motivoParaNaoGravar([q("a")], { a: 3 }, m(ok, 19))!, /abaixo do padrão/);
    assert.match(motivoParaNaoGravar([], {}, m(ok))!, /nenhuma consulta/);
    assert.match(motivoParaNaoGravar([q("a"), q("b")], { a: 1 }, m(ok))!, /1 de 2/);
    assert.match(motivoParaNaoGravar([q("a")], { a: null }, m(p([])))!, /o Kit não informa.*não resolve/);
    assert.match(motivoParaNaoGravar([q("a")], { a: 3 }, m(p([3]), 20, ["1"]))!, /faltarem edições.*\(aumentar --timing-edicoes resolve\)$/);
    assert.match(motivoParaNaoGravar([q("a")], { a: 99 }, m(p([99, 99, 99])))!, /nenhum assinante marcado/);
  });

  it("main: horários null no cache não sobrescrevem um artefato bom", () => {
    const dir = mkdtempSync(join(tmpdir(), "desc-17332-"));
    const dbPath = join(dir, "s.db");
    const db = openDiariaSubscribersDb(dbPath);
    const id = ensureSubscriber(db, "kit", "101", "pessoa@example.org");
    upsertSubscription(db, id, "kit", { status: "active", enteredAt: null, exitedAt: null, source: null });
    const eds = ["900", "901", "902", "903", "904"];
    let n = 0;
    for (const [i, edicao] of eds.entries()) {
      const base = { subscriberId: id, platform: "kit" as const, edicao, ts: `2026-12-0${i + 1}T09:00:00Z` };
      recordEvent(db, { ...base, type: "delivered", externalEventId: `e${n++}` });
      for (let u = 0; u < 10; u++) {
        recordEvent(db, { ...base, type: "click", url: `https://exemplo.invalid/${u}`, externalEventId: `e${n++}` });
      }
    }
    db.close();
    const cache = join(dir, "cache.json");
    writeFileSync(cache, JSON.stringify(Object.fromEntries(eds.map((e) => [`101:${e}`, null]))));
    const destino = join(dir, "desconto.json");
    writeFileSync(destino, JSON.stringify(artefato));
    const script = fileURLToPath(new URL("../scripts/medir-cliques-automaticos.ts", import.meta.url));
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", script, "--db", dbPath, "--cache", cache, "--kit-cache", dir, "--gravar-desconto", "--desconto-path", destino],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /desconto NÃO gravado: 1 frequente\(s\) sem horário medido: 1 porque o Kit não informa/);
    assert.equal(readFileSync(destino, "utf8"), JSON.stringify(artefato));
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
    for (const f of ["scripts/lib/leitor.ts", "scripts/lib/leitor-store.ts"]) {
      assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /desconto-cliques/, f);
    }
  });
});
