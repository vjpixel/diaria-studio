// #16371: o e-mail do cadastro vai pro dataLayer só como SHA-256.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pushSignupConversionEventJs, SHA256_EMAIL_JS } from "../scripts/lib/shared/seo-meta.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function runPush(email: string): unknown[] {
  const window: { dataLayer?: unknown[] } = {};
  new Function("window", "email", pushSignupConversionEventJs("email", "'evt'"))(window, email);
  return window.dataLayer ?? [];
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name.startsWith(".")) return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.(html|ts)$/.test(e.name) ? [p] : [];
  });
}

describe("#16371 — e-mail em hash no dataLayer", () => {
  it("SHA256_EMAIL_JS bate com o node:crypto (minúsculas, sem espaços, UTF-8, vários blocos)", () => {
    const fn = new Function(`return ${SHA256_EMAIL_JS}`)() as (s: string) => string;
    for (let n = 0; n <= 130; n++) {
      const email = `${"a".repeat(n)}é€😀@example.com`;
      assert.equal(fn(email), sha(email), `comprimento ${n}`);
      assert.equal(fn(`  ${email.replace("a", "A").replace("example", "EXAMPLE")}\t`), sha(email));
    }
  });

  it("o push é síncrono e leva o hash, nunca o texto claro", () => {
    const layer = runPush("  Leitor@Example.com ");
    assert.deepEqual(layer, [{ event: "signedUp", eventProps: { email: sha("leitor@example.com"), event_id: "evt" } }]);
    assert.doesNotMatch(JSON.stringify(layer), /@/);
  });

  it("páginas geradas com GTM não empurram o e-mail em claro", () => {
    let checked = 0;
    for (const file of files(join(ROOT, "workers"))) {
      const content = readFileSync(file, "utf8");
      if (!content.includes("googletagmanager.com") || !content.includes("signedUp")) continue;
      checked++;
      assert.doesNotMatch(content, /eventProps: \{ email: email\b/, `${file}: regenerar a página`);
    }
    assert.ok(checked >= 20, `só ${checked} páginas conferidas`);
  });
});
