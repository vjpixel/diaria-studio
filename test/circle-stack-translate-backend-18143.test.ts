/**
 * #18143: a tradução dos títulos segue o backend da sessão (`DIARIA_EDITION_BACKEND`).
 * O `spawn` é falso: o contrato dele é o do `scripts/agy-agent.ts` do repo
 * (stdout em JSON com `reply` na última linha), não o do `agy`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  STACK_TITLE_TRANSLATOR_AGENT,
  STACK_TITLE_UNTRUSTED_INPUT_NOTICE,
  translateTitlesViaAgent,
} from "../scripts/lib/circle-stack-translate.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ITEM = { url: "https://example.com/post", title: "How to build agents", body: "Guia de agentes." };

function fakeSpawn(result: { status: number; stdout?: string; stderr?: string }) {
  const calls: { args: string[]; input: string }[] = [];
  const spawn = ((_bin: string, args: string[]) => {
    calls.push({ args, input: readFileSync(args[args.indexOf("--input-file") + 1]!, "utf8") });
    return { stdout: "", stderr: "", ...result };
  }) as unknown as typeof spawnSync;
  return { spawn, calls };
}

test("sessão agy: a tradução vai pelo agy-agent.ts, sem o claude", () => {
  const reply = JSON.stringify({ items: [{ url: ITEM.url, titlePt: "Como criar agentes" }] });
  const { spawn, calls } = fakeSpawn({ status: 0, stdout: JSON.stringify({ reply }) + "\n" });
  const out = translateTitlesViaAgent([ITEM], { rootDir: ROOT, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn });
  assert.equal(out.get(ITEM.url), "Como criar agentes");
  assert.equal(calls.length, 1);
  const { args, input } = calls[0]!;
  assert.ok(args.includes(resolve(ROOT, "scripts", "agy-agent.ts")));
  assert.equal(args[args.indexOf("--agent") + 1], STACK_TITLE_TRANSLATOR_AGENT);
  assert.ok(!args.includes("--image") && !args.includes("--read"));
  assert.ok(input.startsWith(STACK_TITLE_UNTRUSTED_INPUT_NOTICE));
  assert.ok(input.includes(ITEM.title));
});

test("sessão agy: falha do agy lança, sem cair no claude", () => {
  const { spawn } = fakeSpawn({ status: 4, stderr: "cota esgotada" });
  assert.throws(
    () => translateTitlesViaAgent([ITEM], { rootDir: ROOT, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn }),
    /cota esgotada/,
  );
});
