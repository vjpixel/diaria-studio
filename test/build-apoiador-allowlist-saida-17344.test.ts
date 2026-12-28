/**
 * #17344 — a saída padrão e a do `--help` não trazem endereço; a lista só sai
 * com `--list` ou `--out`. Dados fictícios em domínio reservado.
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAllowlist, type AllowlistRunDeps } from "../scripts/build-apoiador-allowlist.ts";
import type { ContactWithStatus } from "../scripts/lib/apoios-data.ts";

function contato(email: string, label = "apoiando", monthlyValue = 25): ContactWithStatus {
  return { emails: [email], status: { label, monthlyValue } } as unknown as ContactWithStatus;
}

const CONTATOS = [contato("ana@example.com"), contato("bia@example.com", "apoiando", 10)];

async function run(argv: string[], over: Partial<AllowlistRunDeps> = {}) {
  let out = "";
  let err = "";
  const writes: string[] = [];
  let loaded = 0;
  const deps: AllowlistRunDeps = {
    repoRoot: tmpdir(),
    loadEnv: () => {},
    loadData: async () => {
      loaded++;
      return { contacts: CONTATOS, error: null };
    },
    readEditors: () => ["editor@example.com"],
    kvNamespaceId: () => "ns-ficticio",
    readKv: async () => null,
    writeKv: async (p) => {
      writes.push(p);
    },
    ...over,
  };
  const log = mock.method(console, "log", (...a: unknown[]) => void (out += a.join(" ") + "\n"));
  const error = mock.method(console, "error", (...a: unknown[]) => void (err += a.join(" ") + "\n"));
  try {
    const code = await runAllowlist(argv, deps);
    return { code, out, err, all: out + err, writes, loaded };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

describe("#17344 — endereço não sai no terminal por padrão", () => {
  it("saída padrão: contagem por nível, sem '@'", async () => {
    const r = await run([]);
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.all, /@/);
    assert.match(r.err, /apoiador=1 · mantenedor=1 · patrono=0/);
    assert.equal(r.writes.length, 0);
  });

  it("--help não lê nada nem imprime '@'", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, 0);
    assert.equal(r.loaded, 0);
    assert.doesNotMatch(r.all, /@/);
    assert.match(r.out, /uso:/);
  });

  it("flag desconhecida recusa sem rodar", async () => {
    const r = await run(["--push", "--dryrun"]);
    assert.equal(r.code, 1);
    assert.equal(r.loaded, 0);
    assert.equal(r.writes.length, 0);
  });

  it("--list imprime o JSON em stdout", async () => {
    const r = await run(["--list"]);
    assert.deepEqual(JSON.parse(r.out), ["ana@example.com", "bia@example.com", "editor@example.com"]);
  });

  it("--out grava dentro de data/ sem imprimir; fora de data/ recusa", async () => {
    const root = mkdtempSync(join(tmpdir(), "allowlist-17344-"));
    try {
      const r = await run(["--out", "data/lista.json"], { repoRoot: root });
      assert.equal(r.code, 0);
      assert.doesNotMatch(r.all, /@/);
      assert.equal(JSON.parse(readFileSync(join(root, "data", "lista.json"), "utf8")).length, 3);
      for (const fora of ["lista.json", "data/../lista.json", "data"]) {
        const x = await run(["--out", fora], { repoRoot: root });
        assert.equal(x.code, 1, fora);
        assert.equal(x.loaded, 0, fora);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--push: diff com quem entra e sai mascarado", async () => {
    const atual = ["ana@example.com", "bia@example.com", "carla@example.com", "editor@example.com"];
    const r = await run(["--push", "--force-blast-radius"], { readKv: async () => JSON.stringify(atual) });
    assert.equal(r.code, 0);
    assert.match(r.err, /-1 saem/);
    assert.match(r.err, /- c\*\*\*@example\.com/);
    assert.doesNotMatch(r.all, /(ana|bia|carla|editor)@/);
    assert.equal(r.writes.length, 1);
  });

  it("recusa por blast radius diz quem sairia, mascarado, e não grava", async () => {
    const atual = ["ana@example.com", "carla@example.com", "dora@example.com"];
    const r = await run(["--push"], { readKv: async () => JSON.stringify(atual) });
    assert.equal(r.code, 1);
    assert.match(r.err, /quem SAIRIA/);
    assert.match(r.err, /- c\*\*\*@example\.com/);
    assert.match(r.err, /- d\*\*\*@example\.com/);
    assert.doesNotMatch(r.all, /(carla|dora)@/);
    assert.equal(r.writes.length, 0);
  });

  it("falha transiente e erro dos dados saem mascarados", async () => {
    const transiente = await run(["--push"], {
      loadData: async () => ({ contacts: [...CONTATOS, contato("eva@example.com", "sem_dados")], error: null }),
    });
    assert.equal(transiente.code, 1);
    assert.match(transiente.err, /e\*\*\*@example\.com/);
    assert.doesNotMatch(transiente.all, /eva@/);

    const erro = await run([], { loadData: async () => ({ contacts: [], error: "falhou em fabi@example.com" }) });
    assert.doesNotMatch(erro.all, /fabi@/);
  });

  it("KV corrompido não vaza o conteúdo na recusa", async () => {
    const r = await run(["--push"], { readKv: async () => "gil@example.com" });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.all, /gil@/);
  });
});
