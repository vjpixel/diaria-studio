/**
 * #18227 — os Workers que cadastram no Kit liam só `res.ok`: custom field
 * descartado sumia sem aviso. Mock de fetch, sem rede.
 *
 * Fonte do formato (`warnings: string[]` no 201, "Each entry names an unknown
 * key that was ignored"):
 * https://developers.kit.com/api-reference/subscribers/create-a-subscriber,
 * conferida em 02/01/2027. O TEXTO da entrada não é especificado: as strings
 * abaixo são ilustrativas.
 */
import { describe, it, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { subscribeViaConfiguredBackend as subscribePoll } from "../workers/poll/src/subscribe.ts";
import { subscribeViaConfiguredBackend as subscribeCursos } from "../workers/cursos/src/subscribe.ts";
import { createKitSubscriberFromLead } from "../workers/meta-leads/src/kit.ts";

const EMAIL = "pessoa@example.com";
const NAME = "Fulana";

function fetchReturning(body: string, status = 201): typeof fetch {
  return (async () => new Response(body, { status })) as typeof fetch;
}

const withWarnings = JSON.stringify({
  subscriber: { id: 1, email_address: EMAIL },
  warnings: [`Custom field "campo_nome" does not exist (${NAME}, ${EMAIL})`],
});

const kitVars = {
  SUBSCRIBE_BACKEND: "kit",
  KIT_API_KEY: "test-kit-key",
  KIT_API_URL: "https://kit.test/v4",
  KIT_NAME_FIELD: "campo_nome",
  KIT_UTM_SOURCE_FIELD: "campo_origem",
};

const utm = { source: "s", medium: "m", campaign: "c", referringSite: "r" };

const workers: Array<[string, (f: typeof fetch) => Promise<{ ok: boolean }>]> = [
  ["poll", (f) => subscribePoll({ ...kitVars } as never, { name: NAME, email: EMAIL, country: "BR" }, f)],
  ["cursos", (f) => subscribeCursos({ ...kitVars } as never, { name: NAME, email: EMAIL, country: "BR" }, f)],
  ["meta-leads", (f) => createKitSubscriberFromLead({ ...kitVars }, { email: EMAIL, name: NAME }, utm, f)],
];

function captureLogs(): () => string {
  const lines: string[] = [];
  for (const m of ["log", "warn", "error"] as const) {
    mock.method(console, m, (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  }
  return () => lines.join("\n");
}

afterEach(() => mock.restoreAll());

for (const [worker, run] of workers) {
  describe(`warnings num 2xx do Kit — ${worker} (#18227)`, () => {
    it("loga o nome do campo descartado, sem valor nem e-mail, e o cadastro segue", async () => {
      const logs = captureLogs();
      const r = await run(fetchReturning(withWarnings));
      assert.equal(r.ok, true);
      const line = logs().split("\n").find((l) => l.includes("(warnings)"));
      assert.ok(line, "esperava a linha de warnings");
      assert.match(line, /: campo_nome —/);
      assert.ok(!logs().includes(NAME));
      assert.ok(!logs().includes(EMAIL));
    });

    it("2xx sem warnings não loga campo ignorado", async () => {
      const logs = captureLogs();
      const r = await run(fetchReturning(JSON.stringify({ subscriber: { id: 1 } })));
      assert.equal(r.ok, true);
      assert.ok(!logs().includes("(warnings)"));
    });

    it("2xx com corpo ilegível não derruba o cadastro e deixa rastro", async () => {
      const logs = captureLogs();
      const r = await run(fetchReturning(`<html>${EMAIL}`));
      assert.equal(r.ok, true);
      assert.match(logs(), /warnings não conferidos/);
      assert.ok(!logs().includes(EMAIL));
    });
  });
}
