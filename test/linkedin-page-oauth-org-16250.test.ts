/**
 * #16250 — sem --org, a página vem do LINKEDIN_AUTHOR_URN configurado; sem os dois, avisa antes do navegador.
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
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/linkedin-page-oauth.ts";
import { pickOrgUrn, preConsentOrgWarning } from "../scripts/lib/linkedin-page-oauth.ts";

const A = "urn:li:organization:1";
const B = "urn:li:organization:2";

async function run(env: Record<string, string>, argv: string[] = [], field = "organization", scope = "w_organization_social") {
  const events: string[] = [];
  let saved: Record<string, string> | null = null;
  const code = await main({
    argv,
    env: { LINKEDIN_PAGE_CLIENT_SECRET: "cs", ...env },
    waitForCode: async () => { events.push("navegador"); return "c"; },
    fetchFn: async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("organizationAcls")
            ? { elements: [{ [field]: A }, { [field]: B }] }
            : { access_token: "AT", expires_in: 5184000, scope },
        ),
        { status: 200 },
      ),
    recordPath: join(tmpdir(), "nao-existe-16250", "r.jsonl"),
    persist: (secrets) => { saved = secrets; return 0; },
    log: (m) => events.push(m),
    err: (m) => events.push(m),
  });
  return { code, events, saved: saved as Record<string, string> | null };
}

describe("conta com 2 páginas (#16250)", () => {
  it("com URN configurado: grava nele, diz qual usou e não avisa", async () => {
    const r = await run({ LINKEDIN_AUTHOR_URN: B });
    assert.equal(r.code, 0);
    assert.equal(r.saved?.LINKEDIN_AUTHOR_URN, B);
    assert.ok(r.events.some((e) => e.includes("usando o LINKEDIN_AUTHOR_URN já configurado") && e.includes(B)));
    assert.ok(!r.events.some((e) => e.includes("interrompa agora")));
  });

  it("sem URN configurado: avisa ANTES do navegador e recusa sem gravar", async () => {
    const r = await run({});
    assert.equal(r.code, 1);
    assert.equal(r.saved, null);
    const aviso = r.events.findIndex((e) => e.includes("--org") && e.includes("interrompa agora"));
    assert.ok(aviso >= 0 && aviso < r.events.indexOf("navegador"));
  });

  it("URN configurado fora das páginas administradas: recusa", async () => {
    const r = await run({ LINKEDIN_AUTHOR_URN: "urn:li:organization:9" });
    assert.equal(r.code, 1);
    assert.equal(r.saved, null);
  });

  it("#16337: página em `organizationTarget` é reconhecida", async () => {
    const r = await run({ LINKEDIN_AUTHOR_URN: B }, [], "organizationTarget");
    assert.equal(r.code, 0);
    assert.equal(r.saved?.LINKEDIN_AUTHOR_URN, B);
  });

  it("#16337: `scope` URL-encoded, como a doc descreve, não recusa o token", async () => {
    const r = await run({ LINKEDIN_AUTHOR_URN: B }, [], "organization", "r_organization_social%20w_organization_social");
    assert.equal(r.code, 0);
  });

  it("--org vence o URN configurado", async () => {
    const r = await run({ LINKEDIN_AUTHOR_URN: B }, ["--org", A]);
    assert.equal(r.saved?.LINKEDIN_AUTHOR_URN, A);
    assert.ok(!r.events.some((e) => e.includes("já configurado")));
  });

  it("consulta de páginas falha: o configurado não é aceito sem conferência", () => {
    assert.equal(pickOrgUrn(null, undefined, A).ok, false);
  });

  it("URN configurado que não é de organização conta como ausente no aviso", () => {
    assert.match(preConsentOrgWarning(undefined, "urn:li:person:x") ?? "", /--org/);
    assert.equal(preConsentOrgWarning(A, undefined), null);
  });
});
