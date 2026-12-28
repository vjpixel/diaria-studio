/**
 * #17332: medida do padrão de clique automático. Só dados sintéticos.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  avaliarNivel,
  classificarTempo,
  marcar,
  medirImpacto,
  NIVEIS,
  temComportamento,
  type PessoaCliques,
} from "../scripts/lib/cliques-automaticos.ts";
import {
  coletar,
  diaSeguinte,
  minutosDoStats,
  selecionarAmostra,
} from "../scripts/medir-cliques-automaticos.ts";
import {
  ensureSubscriber,
  openDiariaSubscribersDb,
  recordEvent,
  upsertSubscription,
} from "../scripts/lib/diaria-subscribers-db.ts";

const [estrito] = NIVEIS;
const ED = Array.from({ length: 25 }, (_, i) => `b${i}`);

function pessoa(key: string, o: { dominio?: string; clicadas?: number; links?: number; minutos?: number[] } = {}): PessoaCliques {
  const clicadas = ED.slice(0, o.clicadas ?? 25);
  return {
    key,
    dominio: o.dominio ?? "gmail.com",
    recebidas: new Set(ED),
    clicadas: new Set(clicadas),
    links: new Map(clicadas.map((e) => [e, o.links ?? 6])),
    minutos: new Map((o.minutos ?? [2, 3, 4]).map((m, i) => [ED[i], m])),
    leitor: { status: "active", totalReceived: 25, totalUniqueClicked: clicadas.length },
  };
}

test("marca só quem tem frequência, muitos links e clique rápido", () => {
  const pessoas = [
    pessoa("robo"),
    pessoa("humano-lento", { minutos: [240, 600, 900] }),
    pessoa("um-link", { links: 1 }),
    pessoa("raro", { clicadas: 5 }),
    pessoa("sem-horario", { minutos: [] }),
  ];
  assert.deepEqual([...marcar(pessoas, estrito)], ["robo"]);
  assert.equal(temComportamento(pessoas[1], estrito), true);
  assert.equal(classificarTempo(pessoas[4], estrito), "sem-medida");
});

test("menos de 5 edições recebidas não conta, mesmo clicando em todas", () => {
  const p = { ...pessoa("novo"), recebidas: new Set(ED.slice(0, 2)) };
  assert.equal(temComportamento(p, estrito), false);
});

test("impacto: leitores e CTR sem os marcados", () => {
  const pessoas = [pessoa("robo"), pessoa("humano", { clicadas: 5, links: 1 }), pessoa("mudo", { clicadas: 0 })];
  const i = medirImpacto(pessoas, new Set(["robo"]), ED);
  assert.equal(i.leitores, 2);
  assert.equal(i.leitoresSemMarcados, 1);
  assert.equal(i.ctrBasePct, (30 / 75) * 100);
  assert.equal(i.ctrBaseSemMarcadosPct, 10);
  assert.equal(i.cliquesPorLinkDosMarcadosPct, (150 / 155) * 100);
  assert.ok(i.ctrEdicaoSemMarcadosPct < i.ctrEdicaoPct);
});

test("saída agregada não leva domínio nem chave; provedor público fica fora do grupo", () => {
  const r = avaliarNivel(
    [
      pessoa("k1", { dominio: "empresa-ficticia.example" }),
      pessoa("k2", { dominio: "empresa-ficticia.example" }),
      pessoa("k3"),
      pessoa("k4"),
      pessoa("k5", { dominio: "outra.example" }),
    ],
    ED,
    estrito,
  );
  assert.equal(r.marcados, 5);
  assert.equal(r.marcadosEmGrupo, 2);
  assert.deepEqual(r.concentracao, {
    grupos: [{ rotulo: "domínio corporativo A", pessoas: 2 }],
    emGrupo: 2,
    provedorPublico: 2,
    corporativoIsolado: 1,
  });
  assert.doesNotMatch(JSON.stringify(r), /example|gmail|k[1-5]"/);
});

test("minutos saem do próprio envio; dois envios no dia ficam sem medida", () => {
  const stats = { sent: 1, last_sent: "2026-12-23T09:00:00Z", last_clicked: "2026-12-23T09:05:00Z" };
  assert.equal(minutosDoStats({ subscriber: { stats } }), 5);
  assert.equal(minutosDoStats({ subscriber: { stats: { ...stats, sent: 2 } } }), null);
  assert.equal(minutosDoStats({ subscriber: { stats: { ...stats, last_clicked: null } } }), null);
  assert.equal(diaSeguinte("2026-12-31"), "2027-01-01");
});

test("coletar: só edições com 10+ links, links por edição e internos fora", () => {
  const db = openDiariaSubscribersDb(":memory:");
  const id = ensureSubscriber(db, "kit", "101", "pessoa@example.org");
  ensureSubscriber(db, "kit", "102", "vjpixel@gmail.com");
  upsertSubscription(db, id, "kit", { status: "active", enteredAt: null, exitedAt: null, source: null });
  let n = 0;
  const ev = (type: "delivered" | "click", edicao: string, url?: string) =>
    recordEvent(db, {
      subscriberId: id,
      platform: "kit",
      type,
      edicao,
      url,
      externalEventId: `e${n++}`,
      ts: "2026-12-01T09:00:00Z",
    });
  ev("delivered", "900");
  ev("delivered", "901");
  for (let i = 0; i < 10; i++) ev("click", "900", `https://example.org/${i}`);
  ev("click", "901", "https://example.org/aviso");
  const c = coletar(db);
  assert.deepEqual(c.edicoes, ["900"]);
  assert.equal(c.internos, 1);
  assert.equal(c.pessoas.length, 1);
  assert.equal(c.pessoas[0].links.get("900"), 10);
  assert.equal(c.pessoas[0].recebidas.size, 1);
  assert.equal(c.kitIds.get(String(id)), "101");
  assert.equal(c.pessoas[0].leitor?.status, "active");
  db.close();
});

test("amostra: frequentes e controle separados e determinísticos", () => {
  const pessoas = [pessoa("1"), pessoa("2", { clicadas: 3 }), pessoa("3", { clicadas: 0 }), pessoa("4", { clicadas: 4 })];
  const a = selecionarAmostra(pessoas, 1);
  assert.deepEqual(a.frequentes.map((p) => p.key), ["1"]);
  assert.deepEqual(a.controle.map((p) => p.key), ["2"]);
});
