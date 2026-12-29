/**
 * #17705: com a atualização automática desligada nas chamadas isoladas (#17689),
 * o preflight avisa de `agy` antigo, sem rodar o CLI. Arquivos falsos em tmp.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGY_MAX_AGE_DAYS, agyVersionNotice, knownAgyVersion } from "../scripts/lib/agy-version.ts";
import { checkApiKeyLocks, formatRow, isBlockingLock } from "../scripts/lib/preflight-external-locks.ts";
import { checkImageGenerators, formatImageGeneratorNotice } from "../scripts/lib/image-generator-availability.ts";

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();

/** `agy` falso (arquivo comum) no PATH e HOME com o que o CLI grava. */
function fixture(t: { after: (fn: () => void) => void }, installedDaysAgo: number) {
  const root = mkdtempSync(join(tmpdir(), "agy-versao-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const cli = join(home, ".gemini", "antigravity-cli");
  mkdirSync(bin);
  mkdirSync(join(cli, "log"), { recursive: true });
  mkdirSync(join(cli, "updater"), { recursive: true });
  const touch = (file: string, daysAgo: number, content = "") => {
    writeFileSync(file, content);
    utimesSync(file, new Date(NOW - daysAgo * DAY), new Date(NOW - daysAgo * DAY));
  };
  touch(join(bin, "agy"), installedDaysAgo);
  return {
    opts: { env: { PATH: bin }, home, now: NOW, platform: "linux" as const },
    log: (stamp: string, version: string) =>
      writeFileSync(join(cli, "log", `cli-${stamp}.log`), `I1229 1 server.go:1] Language server version: ${version}\n`),
    status: (daysAgo: number, message: string, success = true) =>
      touch(join(cli, "updater", "update_status.json"), daysAgo, JSON.stringify({ success, message })),
  };
}

describe("agyVersionNotice (#17705)", () => {
  it("dentro do limite não avisa; acima, diz versão, idade e comando", (t) => {
    assert.equal(agyVersionNotice(fixture(t, AGY_MAX_AGE_DAYS).opts), null);
    const old = fixture(t, 30);
    old.log("20261201_100000", "1.6.5");
    const notice = agyVersionNotice(old.opts)!;
    assert.match(notice, /agy 1\.6\.5 instalado há 30 dias/);
    assert.match(notice, /`agy update`/);
  });

  it("atualizador que confirmou a última versão há pouco cala o aviso; confirmação velha ou falha, não", (t) => {
    const f = fixture(t, 40);
    f.status(2, "Already on the latest version.");
    assert.equal(agyVersionNotice(f.opts), null);
    f.status(2, "Already on the latest version.", false);
    assert.match(agyVersionNotice(f.opts)!, /há 40 dias/);
    f.status(20, "Already on the latest version.");
    assert.match(agyVersionNotice(f.opts)!, /há 40 dias, sem atualização nem confirmação de versão há 20/);
  });

  it("log anterior ao binário atual não vale como versão dele", (t) => {
    const f = fixture(t, 30);
    f.log("20261101_100000", "1.5.0");
    assert.equal(knownAgyVersion(f.opts), undefined);
    assert.match(agyVersionNotice(f.opts)!, /versão não identificada/);
    f.log("20261220_100000", "1.6.5");
    assert.equal(knownAgyVersion(f.opts), "1.6.5");
  });

  it("sem binário no PATH: 'Não deu para verificar', nunca 'em dia'", (t) => {
    const f = fixture(t, 1);
    const notice = agyVersionNotice({ ...f.opts, env: { PATH: join(f.opts.home, "vazio") } })!;
    assert.match(notice, /Não deu para verificar/);
    assert.match(notice, /`agy update`/);
  });
});

describe("aviso de agy antigo no preflight (#17705)", () => {
  const AVISO = "agy 1.6.5 instalado há 30 dias";
  const config = (t: { after: (fn: () => void) => void }) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-cfg-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "platform.config.json");
    writeFileSync(file, JSON.stringify({ image_generator: "antigravity", antigravity: { fallback: "codex" } }));
    return file;
  };
  const deps = (agyOk: boolean) => ({
    runAgyUsage: () => ({ status: agyOk ? 0 : 1, stdout: agyOk ? "Weekly Limit Remaining" : "" }),
    runCodexStatus: () => ({ status: 0, stdout: "Logged in using ChatGPT" }),
    readCodexAuth: () => ({ kind: "fresh" as const, detail: "ok" }),
    agyVersion: () => AVISO,
  });

  it("aparece na linha do agy sem mudar estado nem bloquear", (t) => {
    const agy = checkApiKeyLocks({ configPath: config(t), ...deps(true) }).find((r) => r.dependency.startsWith("Antigravity"))!;
    assert.equal(agy.state, "ok");
    assert.equal(isBlockingLock(agy), false);
    assert.ok(formatRow(agy).includes(`AVISO: ${AVISO}`));
  });

  it("sonda falhando também mostra a idade: versão recusada apareceria assim", (t) => {
    const rows = checkApiKeyLocks({ configPath: config(t), ...deps(false) });
    const agy = rows.find((r) => r.dependency.startsWith("Antigravity"))!;
    assert.equal(agy.state, "missing");
    assert.ok(formatRow(agy).includes(`AVISO: ${AVISO}`));
  });

  it("CLI não instalado não ganha aviso de versão", (t) => {
    const rows = checkApiKeyLocks({
      configPath: config(t),
      ...deps(true),
      runAgyUsage: () => ({ status: null, error: { code: "ENOENT", message: "agy" } }),
    });
    assert.equal(rows.some((r) => r.agy_notice), false);
  });

  it("chega ao aviso da Etapa 0 mesmo com os geradores ok", (t) => {
    const check = checkImageGenerators({ configPath: config(t), ...deps(true) });
    assert.equal(check.status, "ok");
    assert.equal(formatImageGeneratorNotice(check, "261230"), `AVISO (#17705): ${AVISO}`);
  });
});
