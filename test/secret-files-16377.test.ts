/**
 * test/secret-files-16377.test.ts (#16377)
 *
 * Credenciais fora de `data/` com compatibilidade, excluídas do sync, e
 * permissão preservada na regravação. Hermético: tudo em mkdtemp.
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../scripts/lib/atomic-write.ts";
import { DATA_LOCAL_ONLY_PATTERNS } from "../scripts/lib/data-sync-exclusions.ts";
import { readFacebookCredentialsFile } from "../scripts/lib/facebook-pages.ts";
import {
  FB_CREDENTIALS_FILE,
  GOOGLE_CREDENTIALS_FILE,
  resolveSecretFile,
  SECRETS_DIR_OVERRIDE_ENV,
} from "../scripts/lib/secret-files.ts";
// @ts-expect-error -- hook .mjs sem .d.mts (TS7016), mesmo padrão de outros testes de hook.
import { credentialsFilePath } from "../.claude/hooks/notify-continuo-askuserquestion.mjs";

const REPO = join(import.meta.dirname, "..");
const G = GOOGLE_CREDENTIALS_FILE;
const F = FB_CREDENTIALS_FILE;
const ENVS = [SECRETS_DIR_OVERRIDE_ENV, "DIARIA_TEST_CREDENTIALS_PATH"];
const saved: Record<string, string | undefined> = {};
let dir: string;
let secrets: string;
let root: string;

/** Caminho antigo dentro do `root` de fixture. */
const legacyPath = (name: string) => join(root, "data", name);

beforeEach(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  delete process.env.DIARIA_TEST_CREDENTIALS_PATH;
  dir = mkdtempSync(join(tmpdir(), "secret-files-16377-"));
  secrets = join(dir, "config");
  root = join(dir, "repo");
  mkdirSync(secrets);
  mkdirSync(join(root, "data"), { recursive: true });
  process.env[SECRETS_DIR_OVERRIDE_ENV] = secrets;
});
afterEach(() => {
  for (const k of ENVS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("caminho das credenciais (#16377)", () => {
  for (const resolver of [
    { name: "scripts/lib", run: () => resolveSecretFile(G, root) },
    { name: "hook", run: () => credentialsFilePath(root) as string },
  ]) {
    it(`${resolver.name}: caminho antigo segue lido até o arquivo ser movido`, () => {
      assert.equal(resolver.run(), join(secrets, G), "sem nenhum: o novo");
      writeFileSync(legacyPath(G), "{}");
      assert.equal(resolver.run(), legacyPath(G));
      writeFileSync(join(secrets, G), "{}");
      assert.equal(resolver.run(), join(secrets, G));
    });
  }

  it("root de fixture sem override nunca alcança o diretório real", () => {
    delete process.env[SECRETS_DIR_OVERRIDE_ENV];
    assert.equal(resolveSecretFile(G, root), legacyPath(G));
    assert.equal(credentialsFilePath(root), legacyPath(G));
  });

  it("root do próprio repo consulta ~/.config/diaria", () => {
    delete process.env[SECRETS_DIR_OVERRIDE_ENV];
    const exists = (p: string) => p.includes(join(".config", "diaria"));
    assert.ok(resolveSecretFile(G, REPO, exists).includes(join(".config", "diaria")));
  });

  it("avisa uma vez quando o arquivo de data/ é mais novo que o novo", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      writeFileSync(join(secrets, G), "{}");
      writeFileSync(legacyPath(G), "{}");
      utimesSync(legacyPath(G), new Date(1_000_000), new Date(1_000_000));
      resolveSecretFile(G, root);
      assert.equal(warn.mock.callCount(), 0, "antigo mais velho: silêncio");
      const later = new Date(Date.now() + 60_000);
      utimesSync(legacyPath(G), later, later);
      assert.equal(resolveSecretFile(G, root), join(secrets, G));
      resolveSecretFile(G, root);
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      warn.mock.restore();
    }
  });

  it("credencial legada do Facebook é lida dos dois lugares", () => {
    writeFileSync(legacyPath(F), '{"page_id":"antigo"}');
    assert.equal(readFacebookCredentialsFile(root).page_id, "antigo");
    writeFileSync(join(secrets, F), '{"page_id":"novo"}');
    assert.equal(readFacebookCredentialsFile(root).page_id, "novo");
  });
});

describe("exclusão do sync (#16377)", () => {
  const matches = (name: string) =>
    DATA_LOCAL_ONLY_PATTERNS.some((p) =>
      new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(name),
    );

  it("os arquivos de credencial (e conflitos) casam um padrão", () => {
    for (const n of [G, F, `${G}.conflict1`]) assert.ok(matches(n), n);
  });
});

describe("permissão na regravação (#16377)", { skip: process.platform === "win32" }, () => {
  const mode = (p: string) => statSync(p).mode & 0o777;

  it("arquivo 0600 regravado sem `mode` continua 0600", () => {
    const p = join(dir, ".env");
    writeFileSync(p, "a");
    chmodSync(p, 0o600);
    writeFileAtomic(p, "b");
    assert.equal(mode(p), 0o600);
  });

  it("`mode` explícito vence a permissão anterior", () => {
    const p = join(dir, "cred.json");
    writeFileSync(p, "a");
    chmodSync(p, 0o644);
    writeFileAtomic(p, "b", { mode: 0o600 });
    assert.equal(mode(p), 0o600);
  });

  it("arquivo somente leitura continua regravável e mantém o modo", () => {
    const p = join(dir, "ro");
    writeFileSync(p, "a");
    chmodSync(p, 0o400);
    writeFileAtomic(p, "b");
    assert.equal(mode(p), 0o400);
  });
});
