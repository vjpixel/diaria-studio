/**
 * #16242 — cada renovação deixa em data/ se veio refresh_token e a validade; nunca valor de token.
 *
 * Formato das respostas simuladas, na doc oficial (consultada em 2026-12-23):
 * - token: `access_token`, `expires_in`, `scope` ("URL-encoded, space-delimited");
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
 * - `refresh_token`/`refresh_token_expires_in` só vêm se o app tem refresh
 *   programático habilitado (parceiros MDP);
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens
 * - `organizationAcls`: a página vem em `elements[].organization` ou em
 *   `elements[].organizationTarget` (a doc usa os dois);
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-access-control-by-role
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/linkedin-page-oauth.ts";
import { evaluateDopplerExpiries } from "../scripts/doppler-token-expiry-alarm.ts";
import { renewalRecordNote } from "../scripts/lib/linkedin-page-renewal-record.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "li-renew-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const SECRETS = ["AT-secreto", "RT-secreto", "CS-secreto", "CODE-secreto"];
const semSegredo = (s: string) => { for (const v of SECRETS) assert.ok(!s.includes(v), "valor de segredo vazou"); };

async function renovar(recordPath: string, refresh: boolean) {
  const out: string[] = [];
  const code = await main({
    argv: ["--org", "urn:li:organization:1"],
    env: { LINKEDIN_PAGE_CLIENT_SECRET: "CS-secreto" },
    waitForCode: async () => "CODE-secreto",
    fetchFn: async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("organizationAcls")
            ? { elements: [{ organization: "urn:li:organization:1" }] }
            : {
                access_token: "AT-secreto", expires_in: 5184000, scope: "w_organization_social",
                ...(refresh ? { refresh_token: "RT-secreto", refresh_token_expires_in: 31536000 } : {}),
              },
        ),
        { status: 200 },
      ),
    recordPath,
    persist: () => 0,
    log: (m) => out.push(m),
    err: (m) => out.push(m),
  });
  return { code, out: out.join("\n") };
}

const alarme = (note: string) =>
  evaluateDopplerExpiries({ LINKEDIN_TOKEN_EXPIRES_AT: "2026-12-30T00:00:00Z" }, new Date("2026-12-22T00:00:00Z"), note)[0].body;

describe("registro das renovações da página (#16242)", () => {
  it("uma linha por renovação, só com datas e booleano; nada de token no arquivo, na saída ou no alarme", async () => {
    const path = join(dir, "r.jsonl");
    assert.equal((await renovar(path, false)).code, 0);
    const r = await renovar(path, true);
    const raw = readFileSync(path, "utf8");
    const [a, b] = raw.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(Object.keys(a).sort(), ["hasRefreshToken", "renewedAt", "tokenExpiresAt"]);
    assert.equal(a.hasRefreshToken, false);
    assert.equal(b.hasRefreshToken, true);
    assert.equal(Date.parse(b.refreshTokenExpiresAt) - Date.parse(b.renewedAt), 31536000 * 1000);
    const body = alarme(renewalRecordNote(path));
    assert.match(body, /data\/linkedin-page-token-renewals\.jsonl/);
    assert.match(body, /trouxe refresh_token \(válido até \d{4}-\d{2}-\d{2}\)/);
    assert.match(body, /#16245/);
    semSegredo(raw + r.out + body);
  });

  it("sem o diretório do registro: não cria data/, avisa e a renovação segue", async () => {
    const path = join(dir, "data", "r.jsonl");
    const r = await renovar(path, true);
    assert.equal(r.code, 0);
    assert.ok(!existsSync(join(dir, "data")));
    assert.match(r.out, /NÃO registrada/);
    semSegredo(r.out);
  });

  it("registro ausente, vazio ou ilegível não quebra o alarme nem ecoa o conteúdo", () => {
    const path = join(dir, "r.jsonl");
    assert.match(alarme(renewalRecordNote(path)), /ainda não há nenhum/);
    writeFileSync(path, "\n");
    assert.match(alarme(renewalRecordNote(path)), /vazio/);
    for (const lixo of ["RT-secreto{", '{"renewedAt":"RT-secreto","hasRefreshToken":true}', "null"]) {
      writeFileSync(path, lixo);
      const body = alarme(renewalRecordNote(path));
      assert.match(body, /ilegível/);
      semSegredo(body);
    }
    assert.match(renewalRecordNote(dir), /ilegível/);
  });

  it("a nota só entra no campo da página", () => {
    const f = evaluateDopplerExpiries({ FOO_EXPIRES_AT: "2026-12-30T00:00:00Z" }, new Date("2026-12-22T00:00:00Z"), "NOTA");
    assert.ok(!f[0].body.includes("NOTA"));
  });
});
