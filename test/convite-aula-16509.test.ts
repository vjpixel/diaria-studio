import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  chaveEmail,
  lerContatosBrevo,
  lerKitDiaria,
  lerSnapshotBeehiiv,
  linkAssinatura,
  montarConvite,
  resumo,
  PISO_ATIVOS_KIT_DIARIA,
  type ContatoBrevo,
  type Fontes,
} from "../scripts/lib/convite-aula.ts";
import { run } from "../scripts/list-convite-aula.ts";
import { resolveSubscribeUtm } from "../workers/poll/src/subscribe.ts";

// Formas das respostas: GET /v3/contacts
// (https://developers.brevo.com/reference/get-contacts), GET /v3/smtp/blockedContacts
// (https://developers.brevo.com/reference/get-transac-blocked-contacts) e os estados de
// assinante do Kit (https://developers.kit.com/api-reference/subscribers/list-subscribers).
const inscrito = (email: string, estado = "active") => ({ email, estado, nome: null });
const contato = (id: number, email: string, extra: Partial<ContatoBrevo> = {}): ContatoBrevo => ({
  id,
  email,
  emailBlacklisted: false,
  listIds: [],
  ...extra,
});

const base = Array.from({ length: PISO_ATIVOS_KIT_DIARIA }, (_, i) => ({
  email_address: `base${i}@example.com.br`,
  state: "active",
}));

function fontes(emails: string[], extra: Partial<Fontes> = {}): Fontes {
  return {
    inscritos: emails.map((e) => inscrito(e)),
    kitCursos: emails.map((e) => ({ email_address: e, state: "active" })),
    kitDiaria: base,
    brevo: [contato(1, "fora@example.com.br")],
    brevoBloqueados: [],
    listasDiaria: [7],
    equipe: [],
    esquecido: () => false,
    lgpd: { ledger_existe: true, pedidos_carregados: 0 },
    beehiiv: { data: "2026-12-20", assinantes: [{ email: "velho@example.com.br", status: "active" }] },
    kitDiariaTotalConferido: true,
    ...extra,
  };
}

const so = (f: Fontes) => {
  const r = montarConvite(f);
  return { emails: r.convidados.map((c) => c.email).sort(), excluidos: r.excluidos };
};

describe("montarConvite (#16509)", () => {
  it("tira assinante do Kit, inclusive por variação de Gmail", () => {
    const r = so(
      fontes(["mariasouza+news@GMAIL.com", "Leitor.Ficticio@googlemail.com", "livre@example.com.br"], {
        kitDiaria: [
          ...base,
          { email_address: "maria.souza@gmail.com", state: "active" },
          { email_address: "leitorficticio@gmail.com", state: "active" },
        ],
      }),
    );
    assert.deepEqual(r.emails, ["livre@example.com.br"]);
    assert.equal(r.excluidos["assina-kit"], 2);
  });

  it("ignora +tag também fora do Gmail, mas não os pontos", () => {
    assert.equal(chaveEmail("Bia+x@example.com.br"), "bia@example.com.br");
    assert.notEqual(chaveEmail("b.ia@example.com.br"), chaveEmail("bia@example.com.br"));
  });

  it("tira quem lê só pela Brevo da diária, não quem está em outra lista", () => {
    const r = so(
      fontes(["brevo@example.com.br", "outralista@example.com.br"], {
        brevo: [contato(1, "brevo@example.com.br", { listIds: [7] }), contato(2, "outralista@example.com.br", { listIds: [8] })],
      }),
    );
    assert.deepEqual(r.emails, ["outralista@example.com.br"]);
    assert.equal(r.excluidos["le-pela-brevo"], 1);
  });

  it("tira quem saiu, marcou spam ou teve devolução em qualquer conta", () => {
    const todos = ["c@example.com.br", "k@example.com.br", "b@example.com.br", "u@example.com.br", "t@example.com.br", "i@example.com.br", "ok@example.com.br"];
    const f = fontes(todos, {
      kitDiaria: [...base, { email_address: "k@example.com.br", state: "complained" }],
      brevo: [contato(1, "b@example.com.br", { emailBlacklisted: true }), contato(2, "u@example.com.br", { listUnsubscribed: [7] })],
      brevoBloqueados: [{ email: "t@example.com.br" }],
    });
    f.kitCursos[0] = { email_address: "c@example.com.br", state: "cancelled" };
    f.inscritos[5] = inscrito("i@example.com.br", "inactive");
    const r = so(f);
    assert.deepEqual(r.emails, ["ok@example.com.br"]);
    assert.equal(r.excluidos["saiu-cursos"], 1);
    assert.equal(r.excluidos["saiu-kit"], 1);
    assert.equal(r.excluidos["saiu-brevo"], 3);
    assert.equal(r.excluidos["cursos-nao-ativo"], 1);
  });

  it("tira equipe, teste, pedido de exclusão e duplicado", () => {
    const r = so(
      fontes(["vjpixel+test1@gmail.com", "a@diar.ia.br", "t@example.com", "lgpd@example.com.br", "dupla.a@gmail.com", "duplaa@gmail.com"], {
        equipe: ["vj.pixel@gmail.com"],
        esquecido: (e) => e === "lgpd@example.com.br",
      }),
    );
    assert.equal(r.emails.length, 1);
    assert.equal(r.excluidos["equipe-ou-teste"], 3);
    assert.equal(r.excluidos["pediu-exclusao-lgpd"], 1);
    assert.equal(r.excluidos.duplicado, 1);
  });

  it("tira inactive e invalid da Beehiiv, depois de assina-kit; pending fica", () => {
    const r = so(
      fontes(["saiu@example.com.br", "devolvido@example.com.br", "voltou@example.com.br", "pendente@example.com.br"], {
        kitDiaria: [...base, { email_address: "voltou@example.com.br", state: "active" }],
        beehiiv: {
          data: "2026-12-20",
          assinantes: [
            { email: "saiu@example.com.br", status: "inactive" },
            { email: "devolvido@example.com.br", status: "invalid" },
            { email: "voltou@example.com.br", status: "inactive" },
            { email: "pendente@example.com.br", status: "pending" },
          ],
        },
      }),
    );
    assert.deepEqual(r.emails, ["pendente@example.com.br"]);
    assert.equal(r.excluidos["saiu-beehiiv"], 2);
    assert.equal(r.excluidos["assina-kit"], 1);
  });

  it("lança em state desconhecido, ativos abaixo do piso e Beehiiv vazia", () => {
    const estranho = [...base, { email_address: "z@example.com.br", state: "paused" }];
    assert.throws(() => montarConvite(fontes(["a@example.com.br"], { kitDiaria: estranho })), /desconhecido/);
    assert.throws(() => montarConvite(fontes(["a@example.com.br"], { kitDiaria: base.slice(1) })), /piso/);
    assert.throws(
      () => montarConvite(fontes(["a@example.com.br"], { beehiiv: { data: "2026-12-20", assinantes: [] } })),
      /nenhuma lista/,
    );
  });

  it("devolve uma lista só, sem divisão em versões", () => {
    const emails = Array.from({ length: 11 }, (_, i) => `p${i}@example.com.br`);
    const r = montarConvite(fontes(emails));
    assert.deepEqual(
      r.convidados,
      emails.map((email) => ({ email, nome: null })),
    );
    assert.equal(resumo(r).convidados, 11);
    assert.equal("por_versao" in resumo(r), false);
  });

  it("conta Hotmail e Outlook na lista", () => {
    const r = montarConvite(fontes(["a@hotmail.example.com", "b@outlook.example.com.br", "c@example.com.br"]));
    assert.equal(resumo(r).hotmail_outlook, 2);
  });

  it("fonte vazia ou parcial não gera lista", () => {
    assert.throws(() => montarConvite(fontes(["a@example.com.br"], { kitDiaria: [] })), /nenhuma lista/);
    assert.throws(() => montarConvite(fontes(["a@example.com.br"], { brevo: [] })), /nenhuma lista/);
    assert.throws(() => montarConvite(fontes(["a@example.com.br"], { kitCursos: [] })), /nenhuma lista/);
    assert.throws(() => montarConvite(fontes([])), /nenhuma lista/);
  });
});

describe("lerContatosBrevo (#16509)", () => {
  const pagina = (contacts: unknown[], count: number) => ({ status: 200, body: { contacts, count } });

  it("pagina até o fim", async () => {
    const paginas = [pagina([contato(1, "a@example.com.br"), contato(2, "b@example.com.br")], 3), pagina([contato(3, "c@example.com.br")], 3)];
    const lidos = await lerContatosBrevo(async () => paginas.shift()!, 2);
    assert.equal(lidos.length, 3);
  });

  it("lança em total que não fecha, HTTP de erro ou campo ausente", async () => {
    await assert.rejects(lerContatosBrevo(async () => pagina([contato(1, "a@example.com.br")], 2)), /truncada/);
    await assert.rejects(lerContatosBrevo(async () => ({ status: 404, body: {} })), /inválido/);
    await assert.rejects(lerContatosBrevo(async () => pagina([{ id: 1, email: "a@example.com.br" }], 1)), /emailBlacklisted/);
  });
});

// Forma do snapshot: scripts/backup-beehiiv.ts (subscribers.jsonl e manifest.json).
describe("lerSnapshotBeehiiv (#16509)", () => {
  const snapshot = (linhas: string[], count: number, data = "2026-12-20") => {
    const dir = mkdtempSync(join(tmpdir(), "beehiiv-16509-"));
    mkdirSync(join(dir, data));
    writeFileSync(join(dir, data, "subscribers.jsonl"), linhas.join("\n"));
    writeFileSync(
      join(dir, data, "manifest.json"),
      JSON.stringify({ endpoints: [{ key: "subscribers", file: "subscribers.jsonl", status: "ok", count }] }),
    );
    return dir;
  };
  const linha = JSON.stringify({ email: "a@example.com.br", status: "inactive" });

  it("lê o mais recente", () => {
    assert.equal(lerSnapshotBeehiiv(snapshot([linha], 1)).assinantes.length, 1);
  });

  it("lança se faltar, vier vazio ou parcial", () => {
    assert.throws(() => lerSnapshotBeehiiv(join(tmpdir(), "nao-existe-16509")), /nenhum snapshot/);
    assert.throws(() => lerSnapshotBeehiiv(snapshot([], 0)), /inutilizável/);
    assert.throws(() => lerSnapshotBeehiiv(snapshot([linha, "{cortada"], 2)), /parcial/);
    assert.throws(() => lerSnapshotBeehiiv(snapshot([linha], 2)), /parcial/);
  });
});

// Forma: https://developers.kit.com/api-reference/subscribers/list-subscribers
describe("lerKitDiaria (#16509)", () => {
  const pessoa = { email_address: "a@example.com.br", state: "active" };
  const fim = { has_next_page: false, end_cursor: null };

  it("confere o total quando o Kit o devolve e marca quando não devolve", async () => {
    await assert.rejects(lerKitDiaria(async () => ({ subscribers: [pessoa], pagination: fim, total_count: 2 })), /truncado/);
    assert.equal((await lerKitDiaria(async () => ({ subscribers: [pessoa], pagination: fim }))).totalConferido, false);
  });

  it("lança em página sem cursor ou sem envelope", async () => {
    const semCursor = { subscribers: [pessoa], pagination: { has_next_page: true, end_cursor: null } };
    await assert.rejects(lerKitDiaria(async () => semCursor), /truncado/);
    await assert.rejects(lerKitDiaria(async () => undefined), /inválida/);
  });
});

describe("run (#16509)", () => {
  const root = () => mkdtempSync(join(tmpdir(), "convite-16509-"));

  it("grava a lista e imprime só contagens", async () => {
    const dir = root();
    const saida: string[] = [];
    const code = await run(["--out", "data/l.json"], {
      root: dir,
      coletar: async () => fontes(["pessoa@example.com.br"]),
      log: (s) => saida.push(s),
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, "data/l.json"), "utf8")).convidados.length, 1);
    assert.ok(!saida.join("").includes("pessoa@example.com.br"));
  });

  it("todo convidado recebe o link -a e nenhuma versão B sai", async () => {
    for (const [turma, campanha] of [
      ["sem-campo", "evento-email-2027-delegueclaude-1712-a"],
      ["2027-01-14", "evento-email-2027-delegueclaude-1401-a"],
    ] as const) {
      const dir = root();
      const saida: string[] = [];
      const emails = ["a@example.com.br", "b@example.com.br", "c@example.com.br"];
      const code = await run(["--turma", turma, "--out", "data/l.json"], {
        root: dir,
        coletar: async () => fontes(emails),
        log: (s) => saida.push(s),
      });
      assert.equal(code, 0);
      const texto = readFileSync(join(dir, "data/l.json"), "utf8");
      const lista = JSON.parse(texto);
      assert.equal(new URL(lista.link).searchParams.get("utm_campaign"), campanha);
      assert.equal(lista.convidados.length, emails.length);
      // Um link só para a lista inteira: nada por pessoa nem por metade.
      assert.equal("links" in lista, false);
      assert.ok(lista.convidados.every((c: object) => !("versao" in c) && !("link" in c)));
      assert.equal(JSON.parse(saida.join("")).link, lista.link);
      assert.ok(!(texto + saida.join("")).includes(`${campanha.slice(0, -2)}-b`));
    }
  });

  it("falha de API: exit 1, sem lista, e apaga a lista anterior", async () => {
    const dir = root();
    const fora = `${dir}-l.json`;
    writeFileSync(fora, "velha");
    const code = await run(["--out", fora], {
      root: dir,
      coletar: async () => {
        throw new Error("Brevo HTTP 500");
      },
    });
    assert.equal(code, 1);
    assert.equal(existsSync(fora), false);
  });

  it("recusa --out versionado", async () => {
    assert.equal(await run(["--out", "docs/l.json"], { root: root(), coletar: async () => fontes(["a@example.com.br"]) }), 2);
  });
});

describe("onda anterior (#17288)", () => {
  const root = () => mkdtempSync(join(tmpdir(), "convite-17288-"));
  const rodar = async (dir: string, argv: string[], emails: string[]) => {
    const saida: string[] = [];
    let coletou = false;
    const code = await run(argv, {
      root: dir,
      coletar: async () => ((coletou = true), fontes(emails)),
      log: (s) => saida.push(s),
    });
    return { code, coletou, saida: saida.join("") };
  };
  const ler = (p: string) => JSON.parse(readFileSync(p, "utf8"));

  it("quem recebeu na primeira onda, agora com turma nova, não entra na segunda", async () => {
    const dir = root();
    assert.equal((await rodar(dir, ["--out", "data/1712.json"], ["leitor.ficticio+x@gmail.com"])).code, 0);
    // A saída da 1ª onda entra direto; o e-mail volta escrito de outro jeito.
    const r = await rodar(
      dir,
      ["--turma", "2027-01-14", "--onda-anterior", "data/1712.json", "--out", "data/1401.json"],
      ["Leitor.Ficticio@googlemail.com", "novo@example.com.br"],
    );
    assert.equal(r.code, 0);
    const lista = ler(join(dir, "data/1401.json"));
    assert.deepEqual(
      lista.convidados.map((c: { email: string }) => c.email),
      ["novo@example.com.br"],
    );
    assert.equal(lista.excluidos["ja-convidado"], 1);
    assert.equal(JSON.parse(r.saida).excluidos["ja-convidado"], 1);
    assert.equal(JSON.parse(r.saida).convidados, 1);
    assert.ok(!/fictici|novo@/i.test(r.saida));
  });

  it("repetida, soma as listas", async () => {
    const dir = root();
    await rodar(dir, ["--out", "data/a.json"], ["a@example.com.br"]);
    await rodar(dir, ["--out", "data/b.json"], ["b@example.com.br"]);
    const r = await rodar(
      dir,
      ["--onda-anterior", "data/a.json", "--onda-anterior=data/b.json"],
      ["a@example.com.br", "b@example.com.br", "c@example.com.br"],
    );
    assert.equal(JSON.parse(r.saida).excluidos["ja-convidado"], 2);
    assert.equal(JSON.parse(r.saida).convidados, 1);
  });

  it("sem a opção, a saída não ganha o motivo", async () => {
    const dir = root();
    const r = await rodar(dir, ["--out", "data/l.json"], ["a@example.com.br"]);
    assert.equal("ja-convidado" in JSON.parse(r.saida).excluidos, false);
    assert.equal("ja-convidado" in ler(join(dir, "data/l.json")).excluidos, false);
  });

  it("lista anterior ausente, vazia ou ilegível: exit 1, sem lista", async (t) => {
    const erros: string[] = [];
    t.mock.method(process.stderr, "write", (s: string) => (erros.push(String(s)), true));
    for (const conteudo of [
      undefined,
      "",
      "segredo@example.com.br {",
      "null",
      "{}",
      '{"convidados":[]}',
      '{"convidados":[{"nome":"x"}]}',
      '{"convidados":[null]}',
    ]) {
      const dir = root();
      mkdirSync(join(dir, "data"));
      if (conteudo !== undefined) writeFileSync(join(dir, "data/ant.json"), conteudo);
      writeFileSync(join(dir, "data/l.json"), "velha");
      const r = await rodar(dir, ["--onda-anterior", "data/ant.json", "--out", "data/l.json"], ["a@example.com.br"]);
      assert.equal(r.code, 1, String(conteudo));
      assert.equal(r.coletou, false);
      assert.equal(existsSync(join(dir, "data/l.json")), false);
    }
    assert.equal(erros.length, 8);
    assert.ok(!erros.join("").includes("segredo"));
  });

  it("recusa --out igual à lista anterior, sem apagá-la", async () => {
    const dir = root();
    await rodar(dir, ["--out", "data/1712.json"], ["a@example.com.br"]);
    const antes = readFileSync(join(dir, "data/1712.json"), "utf8");
    const r = await rodar(dir, ["--onda-anterior", "data/1712.json", "--out", "data/../data/1712.json"], ["b@example.com.br"]);
    assert.equal(r.code, 2);
    assert.equal(readFileSync(join(dir, "data/1712.json"), "utf8"), antes);
  });

  it("flag sem valor é erro de argumento", async () => {
    assert.equal((await rodar(root(), ["--onda-anterior"], ["a@example.com.br"])).code, 2);
  });
});

describe("linkAssinatura (#16509)", () => {
  it("o apex mantém a UTM do convite (não cai em diaria-apex)", () => {
    for (const [turma, campanha] of [
      ["sem-campo", "evento-email-2027-delegueclaude-1712-a"],
      ["2027-01-14", "evento-email-2027-delegueclaude-1401-a"],
    ] as const) {
      const p = new URL(linkAssinatura(turma)).searchParams;
      const utm = resolveSubscribeUtm("apex", {
        source: p.get("utm_source")!,
        medium: p.get("utm_medium")!,
        campaign: p.get("utm_campaign")!,
      });
      assert.equal(utm.source, "evento-email");
      assert.equal(utm.campaign, campanha);
    }
  });
});
