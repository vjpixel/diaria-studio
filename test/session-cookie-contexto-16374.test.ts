/**
 * #16374: a sessão vale só no Worker que a emitiu, mesmo com o mesmo segredo.
 * O formato anterior (sem contexto) vale até o fim da janela.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  LEGACY_SESSION_COOKIE_ACCEPT_UNTIL,
  signSessionCookie,
  verifySessionCookie,
} from "../scripts/lib/shared/session-cookie.ts";
import { CURSOS_SESSION_COOKIE, issueSessionCookie as issueCursos, readSession } from "../workers/cursos/src/cookie.ts";
import {
  ARTIGOS_SESSION_COOKIE,
  issueSessionCookie as issueArtigos,
  readSessionEmail,
} from "../workers/artigos/src/cookie.ts";
import { issueWebSessionCookie, readWebSession, WEB_SESSION_COOKIE } from "../workers/poll/src/web-gate.ts";
import { legacySessionCookie } from "./_helpers/legacy-session-cookie.ts";

const SECRET = "mesmo-segredo";
const EMAIL = "leitora@example.com";
const END = Date.parse(LEGACY_SESSION_COOKIE_ACCEPT_UNTIL);
/** Valor cru do `Set-Cookie`, reapresentado sob o nome que o outro Worker lê. */
const value = (setCookie: string) => setCookie.split(";")[0].split("=").slice(1).join("=");

describe("#16374: contexto por Worker na assinatura", () => {
  it("cookie novo vale no próprio Worker", async () => {
    const poll = value(await issueWebSessionCookie(SECRET, EMAIL, "confirmed"));
    assert.deepEqual(await readWebSession(SECRET, `${WEB_SESSION_COOKIE}=${poll}`), { email: EMAIL, pending: false });
    const cursos = value(await issueCursos(SECRET, EMAIL));
    assert.deepEqual(await readSession(SECRET, `${CURSOS_SESSION_COOKIE}=${cursos}`), { email: EMAIL, pending: false });
    const artigos = value(await issueArtigos(SECRET, EMAIL));
    assert.equal(await readSessionEmail(SECRET, `${ARTIGOS_SESSION_COOKIE}=${artigos}`), EMAIL);
  });

  it("cookie de outro Worker com o mesmo segredo é recusado", async () => {
    const cursos = value(await issueCursos(SECRET, EMAIL));
    assert.equal(await readWebSession(SECRET, `${WEB_SESSION_COOKIE}=${cursos}`), null);
    assert.equal(await readSessionEmail(SECRET, `${ARTIGOS_SESSION_COOKIE}=${cursos}`), null);
    const poll = value(await issueWebSessionCookie(SECRET, EMAIL, "confirmed"));
    assert.equal(await readSession(SECRET, `${CURSOS_SESSION_COOKIE}=${poll}`), null);
  });

  it("formato antigo: aceito na janela (no poll só como pending), recusado depois", async (t) => {
    // Os leitores dos Workers não recebem `now`: sem fixar, a janela fecha no relógio real (#17780).
    t.mock.method(Date, "now", () => END - 86_400_000);
    const old = legacySessionCookie(SECRET, EMAIL, 3600);
    assert.equal((await readWebSession(SECRET, `${WEB_SESSION_COOKIE}=${encodeURIComponent(old)}`))?.pending, true);
    assert.equal((await readSession(SECRET, `${CURSOS_SESSION_COOKIE}=${encodeURIComponent(old)}`))?.pending, false);
    assert.equal(await readSessionEmail(SECRET, `${ARTIGOS_SESSION_COOKIE}=${encodeURIComponent(old)}`), EMAIL);

    const late = legacySessionCookie(SECRET, EMAIL, 3600, END - 1000);
    const at = (ms: number) => verifySessionCookie(SECRET, "cursos", late, () => ms);
    assert.deepEqual(await at(END - 1), { ok: true, email: EMAIL, legacy: true });
    assert.deepEqual(await at(END), { ok: false, reason: "bad_signature" });
  });

  it("assinatura v2 não passa por formato antigo com o contexto movido para o e-mail", async () => {
    const [email, exp, sig] = (await signSessionCookie(SECRET, "cursos", EMAIL, 3600)).split("|");
    const result = await verifySessionCookie(SECRET, "poll-web", `sess:v2:cursos:${email}|${exp}|${sig}`);
    assert.equal(result.ok, false);
  });
});
