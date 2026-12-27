/**
 * vjpixel/fluxo-criativo#76: a inscrição da aula grava o tipo de aparelho no
 * Kit. Roda a expressão que está na página, não uma cópia dela.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(resolve(ROOT, "workers/site/public/evento/delegueclaude/index.html"), "utf8");
const m = html.match(/dados\.set\('fields\[aparelho\]',(.+?)\);/);
const classificar = (ua: string): string => new Function("ua", `return ${m?.[1]}`)(ua);

describe("fluxo-criativo#76: tipo de aparelho na inscrição", () => {
  it("separa iPhone, Android e o resto, inclusive dentro do Instagram", () => {
    assert.ok(m, "campo aparelho sumiu do envio");
    assert.equal(classificar("Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 410.0"), "iphone");
    assert.equal(classificar("Mozilla/5.0 (Linux; Android 16; SM-S931B) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36 [FB_IAB/FB4A]"), "android");
    assert.equal(classificar("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0"), "outro");
    assert.equal(classificar(""), "outro");
  });

  it("entra no envio antes do fetch", () => {
    assert.ok(html.indexOf("fields[aparelho]") < html.indexOf("fetch(f.action"));
  });
});
