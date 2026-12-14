/** #15610 — substituição transacional de post do LinkedIn: o antigo só cai depois do novo verificado. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deleteLinkedInPost,
  replacementIdempotencyKey,
  runReplacement,
  verifyLinkedInPost,
  type ReplacementDeps,
} from "../scripts/lib/linkedin-post-replacement.ts";
import { resolveOldUrn } from "../scripts/replace-linkedin-post.ts";

const OLD = "urn:li:share:111";
const NEW = "urn:li:share:222";

function deps(over: Partial<ReplacementDeps> = {}) {
  const calls: string[] = [];
  const d: ReplacementDeps = {
    alreadyPublished: false,
    publishReplacement: async () => (calls.push("publish"), { ok: true }),
    resolveNewUrn: async () => (calls.push("resolve"), NEW),
    verifyNew: async () => (calls.push("verify"), { ok: true }),
    deleteOld: async () => (calls.push("delete"), { outcome: "deleted" }),
    record: () => void calls.push("record"),
    ...over,
  };
  return { d, calls };
}

describe("runReplacement (#15610)", () => {
  it("dry-run não chama nada", async () => {
    const { d, calls } = deps();
    const r = await runReplacement(OLD, false, d);
    assert.equal(r.status, "dry_run");
    assert.deepEqual(calls, []);
  });
  it("ordem: publica, resolve, verifica, apaga, registra", async () => {
    const { d, calls } = deps();
    const r = await runReplacement(OLD, true, d);
    assert.equal(r.status, "replaced");
    assert.deepEqual(calls, ["publish", "resolve", "verify", "delete", "record"]);
  });
  it("publicação falhou: antigo intacto", async () => {
    const { d, calls } = deps({ publishReplacement: async () => ({ ok: false, reason: "x" }) });
    assert.equal((await runReplacement(OLD, true, d)).status, "publish_failed");
    assert.ok(!calls.includes("delete"));
  });
  it("sem URN novo: para em awaiting_new_urn sem apagar", async () => {
    const { d, calls } = deps({ resolveNewUrn: async () => null });
    assert.equal((await runReplacement(OLD, true, d)).status, "awaiting_new_urn");
    assert.ok(!calls.includes("delete") && !calls.includes("verify"));
  });
  it("verificação falhou: NÃO apaga o antigo", async () => {
    const { d, calls } = deps({ verifyNew: async () => ({ ok: false, reason: "lifecycleState=DRAFT" }) });
    assert.equal((await runReplacement(OLD, true, d)).status, "verify_failed");
    assert.ok(!calls.includes("delete") && !calls.includes("record"));
  });
  it("retomada não republica; URN novo igual ao antigo é recusado", async () => {
    const a = deps({ alreadyPublished: true });
    await runReplacement(OLD, true, a.d);
    assert.ok(!a.calls.includes("publish"));
    const b = deps({ resolveNewUrn: async () => OLD });
    assert.equal((await runReplacement(OLD, true, b.d)).status, "verify_failed");
  });
  it("delete com erro não registra; 404 registra", async () => {
    const e = deps({ deleteOld: async () => ({ outcome: "error", error: "HTTP 500" }) });
    assert.equal((await runReplacement(OLD, true, e.d)).status, "delete_failed");
    assert.ok(!e.calls.includes("record"));
    const n = deps({ deleteOld: async () => ({ outcome: "not_found" }) });
    assert.equal((await runReplacement(OLD, true, n.d)).status, "replaced");
  });
});

describe("helpers (#15610)", () => {
  it("chave própria, distinta da diária", () => {
    assert.equal(replacementIdempotencyKey("261214", "um"), "linkedin-daily-replace:261214:um:main");
    assert.equal(replacementIdempotencyKey("261214", "um", 2), "linkedin-daily-replace-2:261214:um:main");
  });
  it("verify/delete via fetch injetado", async () => {
    const f = (status: number, body = "") => (async () => new Response(status === 204 ? null : body, { status })) as unknown as typeof fetch;
    assert.deepEqual(await verifyLinkedInPost(NEW, "t", "v", f(200, '{"lifecycleState":"PUBLISHED"}')), { ok: true });
    assert.equal((await verifyLinkedInPost(NEW, "t", "v", f(200, '{"lifecycleState":"DRAFT"}'))).ok, false);
    assert.equal((await deleteLinkedInPost(OLD, "t", "v", f(204))).outcome, "deleted");
    assert.equal((await deleteLinkedInPost(OLD, "t", "v", f(404))).outcome, "not_found");
    assert.equal((await deleteLinkedInPost(OLD, "t", "v", f(500, "no"))).outcome, "error");
  });
  it("resolveOldUrn: flag vence; campo da entry; ausente = null", () => {
    const e = { platform: "linkedin", destaque: "um", url: null, status: "published", scheduled_at: null, linkedin_post_urn: OLD } as const;
    assert.equal(resolveOldUrn(e, "urn:li:share:9"), "urn:li:share:9");
    assert.equal(resolveOldUrn(e, undefined), OLD);
    assert.equal(resolveOldUrn(undefined, undefined), null);
  });
});
