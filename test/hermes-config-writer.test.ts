/**
 * test/hermes-config-writer.test.ts (#6817 item 3)
 *
 * Cobre o miolo puro (`scripts/lib/hermes-config-writer.ts`) e o CLI
 * (`scripts/write-hermes-config.ts`) — verbo único de escrita de config de
 * runtime do Hermes (backup, validate/smoke/revert, eco redigido).
 *
 * Os testes E2E do CLI operam sob `data/` (raiz `diaria-studio`, sempre
 * `enabled: true`) — nunca sob `~/.hermes`/`~/hermes-agent` reais, que numa
 * máquina de desenvolvimento podem ser diretórios de produção de verdade.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  BACKUP_NAME_MAX_SLUG,
  DEFAULT_SENSITIVE_CONFIG_KEYS,
  REASON_SIDE_SUFFIX,
  UnsafeMultilineSecretError,
  UnsafeRedactionError,
  configFormatFromPath,
  buildBackupFileName,
  findMostRecentBackup,
  formatBackupTimestamp,
  redactConfigText,
  slugifyMotivo,
} from "../scripts/lib/hermes-config-writer.ts";

/** #11243: pulado só no Windows (Neo); no CI Linux e no `300` roda normal. */
const SKIP_WIN32 = process.platform === "win32" && "#11243: CLI do Hermes, que só roda no 300 (Linux): allowlist ancorada em ~/.hermes e caminhos POSIX";

describe("slugifyMotivo", () => {
  it("minúsculas, espaços e pontuação viram hífen único", () => {
    assert.equal(slugifyMotivo("Trocar Modelo do Profile Coding!"), "trocar-modelo-do-profile-coding");
  });
  it("hífens nas pontas são removidos", () => {
    assert.equal(slugifyMotivo("  --teste-- "), "teste");
  });
  it("motivo vazio ou só símbolos vira 'sem-motivo'", () => {
    assert.equal(slugifyMotivo(""), "sem-motivo");
    assert.equal(slugifyMotivo("!!!"), "sem-motivo");
  });
});

describe("formatBackupTimestamp", () => {
  it("produz string só de dígitos + T/Z, ordenável lexicograficamente = cronologicamente", () => {
    const a = formatBackupTimestamp(new Date("2026-09-04T04:08:32.123Z"));
    const b = formatBackupTimestamp(new Date("2026-09-04T05:00:00.000Z"));
    assert.equal(a, "20260904T040832Z");
    assert.equal(b, "20260904T050000Z");
    assert.ok(a < b);
  });
});

describe("buildBackupFileName", () => {
  it("monta <basename>.bak-<motivo>-<data>", () => {
    const r = buildBackupFileName("config.yaml", "trocar modelo", "20260904T040832Z");
    assert.equal(r.fileName, "config.yaml.bak-trocar-modelo-20260904T040832Z");
    assert.equal(r.reason, "trocar modelo");
  });

  it("trunca o slug do motivo em BACKUP_NAME_MAX_SLUG (#7543 — razão longa não estoura ENAMETOOLONG)", () => {
    const longReason =
      "7527 janela e threshold do modelo local pro contínuo, compressão só dispara acima do valor errado e o modelo trunca em silêncio mantendo metade";
    const r = buildBackupFileName("config.yaml", longReason, "20260906T200000Z");
    // `fileName` = `config.yaml.bak-<slug>-<timestamp>` — o `-1` no slice
    // exclui o separador `-` entre slug e timestamp.
    const slugPart = r.fileName.slice("config.yaml.bak-".length, -"20260906T200000Z".length - 1);
    assert.ok(slugPart.length <= BACKUP_NAME_MAX_SLUG, `slug ${slugPart.length} excede ${BACKUP_NAME_MAX_SLUG}`);
    assert.ok(r.fileName.length < 255, `nome inteiro ${r.fileName.length} passa do limite do filesystem`);
    // A razão COMPLETA sobrevive no sidecar — não no nome (#7543).
    assert.equal(r.reason, longReason);
  });

  it("razão de ~300 caracteres (caso que quebra, do corpo da issue) — slug truncate, razão inteira preservada", () => {
    const reason =
      "hermes resolve a janela deste modelo como 131.072 por match de substring numa tabela estática, a real medida por sonagem é 92.700, threshold tokens 150.000 fica acima até do valor errado então a compressão nunca dispara e o modelo trunca em silêncio mantendo metade; remover o threshold faz o hermes derivar 80 da janela 74.160 que dispara antes da truncagem";
    assert.ok(reason.length >= 300, `razão de teste tem ${reason.length} chars, esperava ≥300`);
    const r = buildBackupFileName("config.yaml", reason, "20260906T202350Z");
    assert.ok(r.fileName.length < 255);
    assert.equal(r.reason, reason);
  });

  it("slug truncado no meio de palavra não deixa hífen nas pontas", () => {
    const r = buildBackupFileName("config.yaml", "a".repeat(BACKUP_NAME_MAX_SLUG + 50), "20260906T200000Z");
    // `fileName` = `config.yaml.bak-<slug>-<timestamp>` — o `-1` no slice
    // exclui o separador `-` entre slug e timestamp.
    const slugPart = r.fileName.slice("config.yaml.bak-".length, -"20260906T200000Z".length - 1);
    assert.ok(!slugPart.startsWith("-"));
    assert.ok(!slugPart.endsWith("-"));
  });
});

describe("findMostRecentBackup", () => {
  it("escolhe o backup mais recente por ordenação lexicográfica do timestamp", () => {
    const files = [
      "config.yaml.bak-a-20260904T040000Z",
      "config.yaml.bak-b-20260904T090000Z",
      "config.yaml.bak-c-20260903T235959Z",
      "outro-arquivo.txt",
    ];
    assert.equal(findMostRecentBackup("config.yaml", files), "config.yaml.bak-b-20260904T090000Z");
  });

  it("nenhum backup no diretório -> undefined", () => {
    assert.equal(findMostRecentBackup("config.yaml", ["outro.txt"]), undefined);
  });

  it("filtra sidecar .reason do --revert auto (#7543)", () => {
    const files = [
      "config.yaml.bak-a-20260904T040000Z",
      "config.yaml.bak-a-20260904T040000Z.reason",
      "config.yaml.bak-b-20260904T090000Z",
      "config.yaml.bak-b-20260904T090000Z.reason",
    ];
    assert.equal(findMostRecentBackup("config.yaml", files), "config.yaml.bak-b-20260904T090000Z");
  });
});

describe("redactConfigText", () => {
  it("redige chave sensível top-level, preserva indentação e o resto do arquivo", () => {
    const text = ["dashboard:", "  basic_auth:", "    password_hash: abc123XYZ", "  port: 8080"].join("\n");
    const { redacted, matchedKeys } = redactConfigText(text, DEFAULT_SENSITIVE_CONFIG_KEYS);
    assert.match(redacted, /password_hash: <redacted>/);
    assert.match(redacted, /port: 8080/, "chave não-sensível não deve ser tocada");
    assert.deepEqual(matchedKeys, ["password_hash"]);
    assert.equal(redacted.includes("abc123XYZ"), false);
  });

  it("case-insensitive no nome da chave", () => {
    const { redacted } = redactConfigText("API_KEY: sk-live-xyz", ["api_key"]);
    assert.match(redacted, /API_KEY: <redacted>/);
  });

  it("chave sensível sem valor na mesma linha (bloco aninhado abaixo) não é tocada", () => {
    const text = "token:\n  value: abc\n  expires: 2026-01-01";
    const { redacted, matchedKeys } = redactConfigText(text, ["token"]);
    assert.equal(redacted, text);
    assert.deepEqual(matchedKeys, []);
  });

  it("linha sem formato chave:valor passa intacta (comentário, lista, etc)", () => {
    const text = "# comentário sobre token\n- item de lista\ntoken: real-secret";
    const { redacted } = redactConfigText(text, ["token"]);
    assert.match(redacted, /# comentário sobre token/);
    assert.match(redacted, /- item de lista/);
    assert.match(redacted, /token: <redacted>/);
  });

  it("nenhuma chave sensível casa -> matchedKeys vazio, texto idêntico", () => {
    const text = "model: sonnet\nprovider: anthropic";
    const { redacted, matchedKeys } = redactConfigText(text, DEFAULT_SENSITIVE_CONFIG_KEYS);
    assert.equal(redacted, text);
    assert.deepEqual(matchedKeys, []);
  });

  it("SEGURANÇA: block scalar (`token: |`) lança UnsafeMultilineSecretError em vez de fingir que redigiu", () => {
    const text = ["token: |", "  linha-1-do-segredo-de-verdade", "  linha-2-do-segredo"].join("\n");
    assert.throws(
      () => redactConfigText(text, ["token"]),
      (err: unknown) => {
        assert.ok(err instanceof UnsafeMultilineSecretError);
        assert.equal(err.key, "token");
        assert.match(err.message, /não é seguro redigir valor multi-linha/);
        return true;
      },
    );
  });

  it("SEGURANÇA: folded scalar (`token: >-`) também lança", () => {
    const text = ["token: >-", "  segredo continua aqui"].join("\n");
    assert.throws(() => redactConfigText(text, ["token"]), UnsafeMultilineSecretError);
  });

  it("SEGURANÇA: chave sem valor seguida de continuação indentada SEM cara de mapeamento/sequência lança (ambíguo — pode ser escalar plano multi-linha)", () => {
    const text = ["token:", "  este-texto-não-tem-cara-de-sub-chave-yaml-valida"].join("\n");
    assert.throws(() => redactConfigText(text, ["token"]), UnsafeMultilineSecretError);
  });

  it("chave sem valor seguida de SUB-CHAVES legítimas continua passando intacta (regressão — não deve virar falso positivo)", () => {
    const text = ["token:", "  value: abc", "  expires: 2026-01-01"].join("\n");
    const { redacted, matchedKeys } = redactConfigText(text, ["token"]);
    assert.equal(redacted, text);
    assert.deepEqual(matchedKeys, []);
  });

  it("#16431: lista sob chave sensível tem os itens redigidos", () => {
    const { redacted, matchedKeys } = redactConfigText(["token:", "  - a1b2", "  - c3d4", "model: x"].join("\n"), ["token"]);
    assert.equal(redacted, ["token:", "  - <redacted>", "  - <redacted>", "model: x"].join("\n"));
    assert.deepEqual(matchedKeys, ["token"]);
    assert.equal(redactConfigText("api_keys:\n- abc123", []).redacted, "api_keys:\n- <redacted>");
    assert.equal(redactConfigText("api_keys: [abc123, def456]").redacted, "api_keys: <redacted>");
  });

  it("#16431: chave em item de lista é redigida", () => {
    const { redacted, matchedKeys } = redactConfigText("keys:\n  - api_key: valor-ficticio\n    label: prod", ["api_key"]);
    assert.equal(redacted, "keys:\n  - api_key: <redacted>\n    label: prod");
    assert.deepEqual(matchedKeys, ["api_key"]);
  });

  it("#16431: chave composta casa por sufixo; contagem de tokens não", () => {
    const text = 'bot_token: abc\nclient-secret: def\n"openrouter_api_key": ghi\nsmtp_password: jkl\nmax_tokens: 4096';
    const { redacted } = redactConfigText(text);
    assert.equal(
      redacted,
      'bot_token: <redacted>\nclient-secret: <redacted>\n"openrouter_api_key": <redacted>\nsmtp_password: <redacted>\nmax_tokens: 4096',
    );
  });

  it("#16431: JSON é redigido por chave, em qualquer profundidade", () => {
    const text = JSON.stringify({ jobs: [{ bot_token: "abc", env: { API_KEY: "def" }, name: "n" }], api_keys: ["ghi"] });
    const { redacted } = redactConfigText(text);
    assert.deepEqual(JSON.parse(redacted), {
      jobs: [{ bot_token: "<redacted>", env: { API_KEY: "<redacted>" }, name: "n" }],
      api_keys: "<redacted>",
    });
  });

  it("#16431: forma que não dá pra redigir por linha recusa a cópia", () => {
    for (const text of [
      "extra: {api_key: abc}",
      "- {token: abc}",
      "token: abc\n  continuacao",
      'token: "abre\nfecha"',
      "token: &a |\n  linha",
      "token:\n  - value: abc",
    ]) {
      assert.throws(() => redactConfigText(text), UnsafeRedactionError, text);
    }
    assert.throws(() => redactConfigText("{quebrado", undefined, "json"), UnsafeRedactionError);
    assert.equal(configFormatFromPath("x/.env"), null);
    assert.equal(configFormatFromPath("x/config.yaml.tmp"), null);
  });
});

describe("CLI write-hermes-config.ts", { skip: SKIP_WIN32 }, () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const script = resolve(repoRoot, "scripts/write-hermes-config.ts");

  function runCli(args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: repoRoot, encoding: "utf8" });
  }

  function withTmpDataDir<T>(fn: (dir: string) => T): T {
    // data/ é gitignored e não existe em clone fresco (CI): cria antes do
    // mkdtemp em vez de depender de outro teste do mesmo shard tê-la criado
    // (#14003). Só o tmp dir é removido no finally, nunca data/ inteira.
    const dataDir = join(repoRoot, "data");
    mkdirSync(dataDir, { recursive: true });
    const dir = mkdtempSync(join(dataDir, "tmp-write-hermes-config-test-"));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("path fora da allowlist (/tmp) -> denied, exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-config-writer-"));
    try {
      const target = join(dir, "config.yaml");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "teste"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /denied/);
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("1ª escrita (arquivo não existia): escreve, sem backup, relata isso", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "primeira escrita"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /não existia — sem backup/);
      assert.equal(readFileSync(target, "utf8"), "model: sonnet\n");
    });
  });

  it("escrita sobre arquivo existente cria backup com o conteúdo ANTERIOR", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "trocar modelo"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(target, "utf8"), "model: sonnet\n");
      const backupMatch = /backup criado e conferido: (\S+)/.exec(r.stdout);
      assert.ok(backupMatch, "stdout deveria citar o path do backup");
      assert.equal(readFileSync(backupMatch![1], "utf8"), "model: haiku\n");
    });
  });

  it("escrita sobre arquivo existente cria sidecar .reason com a razão COMPLETA ao lado do backup (#7543)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "trocar modelo do profile coding"]);
      assert.equal(r.status, 0, r.stderr);
      const backupMatch = /backup criado e conferido: (\S+)/.exec(r.stdout);
      assert.ok(backupMatch, "stdout deveria citar o path do backup");
      const backupPath = backupMatch![1];
      const reasonSidecarPath = `${backupPath}${REASON_SIDE_SUFFIX}`;
      assert.equal(existsSync(reasonSidecarPath), true, "sidecar .reason deveria existir ao lado do backup");
      assert.equal(readFileSync(reasonSidecarPath, "utf8"), "trocar modelo do profile coding");
    });
  });

  it("razão de ~300 caracteres: nome do backup é truncado mas o .reason sidecar preserva a razão inteira (#7543 — caso que quebra)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const longReason =
        "hermes resolve a janela deste modelo como 131.072 por match de substring numa tabela estática, a real medida por sonagem é 92.700, threshold tokens 150.000 fica acima até do valor errado então a compressão nunca dispara e o modelo trunca em silêncio mantendo metade; remover o threshold faz o hermes derivar 80 da janela 74.160 que dispara antes da truncagem";
      assert.ok(longReason.length >= 300, `razão de teste tem ${longReason.length} chars, esperava ≥300`);
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", longReason]);
      assert.equal(r.status, 0, r.stderr);
      const backupMatch = /backup criado e conferido: (\S+)/.exec(r.stdout);
      assert.ok(backupMatch, "stdout deveria citar o path do backup");
      const backupPath = backupMatch![1];
      // Nome do arquivo cabe no limite do filesystem (255 bytes)
      assert.ok(basename(backupPath).length < 255, `nome do backup (${basename(backupPath).length}) passa do limite do filesystem`);
      // A razão COMPLETA sobrevive no sidecar
      const reasonSidecarPath = `${backupPath}${REASON_SIDE_SUFFIX}`;
      assert.equal(existsSync(reasonSidecarPath), true, "sidecar .reason deveria existir");
      assert.equal(readFileSync(reasonSidecarPath, "utf8"), longReason, "sidecar deveria conter a razão COMPLETA, não truncada");
    });
  });

  it("--revert de backup com .reason sidecar inclui o motivo completo no log de saída", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const longReason = "remover threshold_tokens e ajustar janela do modelo local pro contínuo, compressão só dispara acima do valor errado";
      const write = runCli(["--path", target, "--content-file", contentFile, "--reason", longReason]);
      assert.equal(write.status, 0, write.stderr);

      const revert = runCli(["--path", target, "--revert"]);
      assert.equal(revert.status, 0, revert.stderr);
      assert.match(revert.stdout, /revert ok/);
      assert.match(revert.stdout, new RegExp(`motivo: ${longReason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "log do revert deveria incluir a razão completa do sidecar");
    });
  });

  it("--revert com .reason ausente (backup legado) ainda restaura, sem incluir motivo no log", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const write = runCli(["--path", target, "--content-file", contentFile, "--reason", "antes do revert legado"]);
      assert.equal(write.status, 0, write.stderr);
      const backupMatch = /backup criado e conferido: (\S+)/.exec(write.stdout);
      assert.ok(backupMatch);
      const backupPath = backupMatch![1];

      // Remove o sidecar para simular backup criado antes da #7543
      rmSync(`${backupPath}${REASON_SIDE_SUFFIX}`, { force: true });

      const revert = runCli(["--path", target, "--revert"]);
      assert.equal(revert.status, 0, revert.stderr);
      assert.equal(readFileSync(target, "utf8"), "model: haiku\n", "revert deve restaurar mesmo sem sidecar");
      assert.doesNotMatch(revert.stdout, /motivo:/, "sem sidecar, log não inclui a seção (motivo:)");
    });
  });

  it("--validate-cmd que falha -> REVERT automático, exit 1, arquivo volta ao estado anterior", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: BROKEN\n");
      const r = runCli([
        "--path", target,
        "--content-file", contentFile,
        "--reason", "quebra de propósito",
        "--validate-cmd", "false",
      ]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /REVERTIDO/);
      assert.equal(readFileSync(target, "utf8"), "model: haiku\n", "arquivo deveria ter voltado ao conteúdo original");
    });
  });

  it("--validate-cmd que falha numa 1ª escrita (sem backup) -> REVERT remove o arquivo", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: BROKEN\n");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "teste", "--validate-cmd", "false"]);
      assert.equal(r.status, 1);
      assert.equal(existsSync(target), false, "arquivo criado nesta escrita deveria ter sido removido no revert");
    });
  });

  it("--validate-cmd ok + --smoke-cmd que falha -> ainda reverte (a segunda checagem também vale)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli([
        "--path", target,
        "--content-file", contentFile,
        "--reason", "smoke falha",
        "--validate-cmd", "true",
        "--smoke-cmd", "false",
      ]);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /validate-cmd ok/);
      assert.match(r.stderr, /REVERTIDO/);
      assert.equal(readFileSync(target, "utf8"), "model: haiku\n");
    });
  });

  it("validate + smoke ok -> sucesso, arquivo com o conteúdo novo", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const r = runCli([
        "--path", target,
        "--content-file", contentFile,
        "--reason", "tudo ok",
        "--validate-cmd", "true",
        "--smoke-cmd", "true",
      ]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /sucesso/);
      assert.equal(readFileSync(target, "utf8"), "model: sonnet\n");
    });
  });

  it("--echo-to sob raiz permitida escreve cópia redigida; --echo-to negado só avisa (não reverte a escrita principal)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\ntoken: super-secret\n");

      // echo-to sob /tmp -> allowlist nega -> aviso, mas escrita principal segue de pé
      const echoDenied = join(mkdtempSync(join(tmpdir(), "hermes-echo-")), "echo.yaml");
      const r1 = runCli(["--path", target, "--content-file", contentFile, "--reason", "eco negado", "--echo-to", echoDenied]);
      assert.equal(r1.status, 0, r1.stderr);
      assert.match(r1.stderr, /eco pra .* PULADO/);
      assert.equal(existsSync(echoDenied), false);
      assert.equal(readFileSync(target, "utf8"), "model: sonnet\ntoken: super-secret\n", "escrita principal não deveria ser afetada pelo eco negado");

      // echo-to sob data/ (raiz permitida) -> escreve, redigindo `token`
      const echoAllowed = join(dir, "echo-destino", "config.yaml");
      const r2 = runCli(["--path", target, "--content-file", contentFile, "--reason", "eco ok", "--echo-to", echoAllowed]);
      assert.equal(r2.status, 0, r2.stderr);
      assert.ok(existsSync(echoAllowed));
      const echoed = readFileSync(echoAllowed, "utf8");
      assert.match(echoed, /token: <redacted>/);
      assert.equal(echoed.includes("super-secret"), false);
    });
  });

  it("tentativa de escrever ~/.hermes/auth.json via este verbo é negada (hard-deny vence mesmo pelo caminho oficial)", () => {
    withTmpDataDir((dir) => {
      // Simula o hard-deny usando o path real (~/.hermes/auth.json) — não
      // precisamos que o arquivo exista de verdade, isPathAllowed nega
      // antes de qualquer I/O.
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "sk-or-fake\n");
      const target = resolve(process.env.HOME ?? "/root", ".hermes", "auth.json");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "tentativa negada"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /NEGADO permanentemente/);
    });
  });

  it("modo --revert restaura o backup mais recente quando --backup é omitido", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, "model: sonnet\n");
      const write = runCli(["--path", target, "--content-file", contentFile, "--reason", "antes do revert manual"]);
      assert.equal(write.status, 0, write.stderr);
      assert.equal(readFileSync(target, "utf8"), "model: sonnet\n");

      const revert = runCli(["--path", target, "--revert"]);
      assert.equal(revert.status, 0, revert.stderr);
      assert.match(revert.stdout, /revert ok/);
      assert.equal(readFileSync(target, "utf8"), "model: haiku\n");
    });
  });

  it("--revert sem nenhum backup existente -> exit 2, mensagem clara", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: haiku\n");
      const r = runCli(["--path", target, "--revert"]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /nenhum backup encontrado/);
    });
  });

  it("modo --revert com --backup EXPLÍCITO restaura o backup nomeado (não o mais recente)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: original\n");
      const contentFile1 = join(dir, "v1.yaml");
      writeFileSync(contentFile1, "model: v1\n");
      const w1 = runCli(["--path", target, "--content-file", contentFile1, "--reason", "primeira troca"]);
      assert.equal(w1.status, 0, w1.stderr);
      const backup1 = /backup criado e conferido: (\S+)/.exec(w1.stdout)![1];

      const contentFile2 = join(dir, "v2.yaml");
      writeFileSync(contentFile2, "model: v2\n");
      const w2 = runCli(["--path", target, "--content-file", contentFile2, "--reason", "segunda troca"]);
      assert.equal(w2.status, 0, w2.stderr);
      assert.equal(readFileSync(target, "utf8"), "model: v2\n");

      // Sem --backup, o revert pegaria o backup MAIS RECENTE (o da 2ª
      // troca, conteúdo "v1"). Passando --backup explícito com o nome do
      // 1º backup (conteúdo "original"), o revert deve honrar o nome
      // pedido, não o mais recente.
      const revert = runCli(["--path", target, "--revert", "--backup", basename(backup1)]);
      assert.equal(revert.status, 0, revert.stderr);
      assert.equal(readFileSync(target, "utf8"), "model: original\n");
    });
  });

  it("SEGURANÇA: --content-file apontando pra fora da allowlist (simulando ~/.hermes/auth.json) é negado, mesmo com --path permitido", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const secretsDir = mkdtempSync(join(tmpdir(), "hermes-secrets-"));
      try {
        const contentFile = join(secretsDir, "auth.json");
        writeFileSync(contentFile, '{"oauth_token":"segredo-real"}');
        const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "tentativa de exfiltrar via content-file"]);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /denied.*leitura/);
        assert.equal(existsSync(target), false, "nada deveria ter sido escrito — a leitura da fonte foi negada antes de qualquer I/O de destino");
      } finally {
        rmSync(secretsDir, { recursive: true, force: true });
      }
    });
  });

  it("SEGURANÇA: --revert --backup com path ABSOLUTO escapando pra fora da allowlist é negado (não copia o conteúdo do arquivo apontado)", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      writeFileSync(target, "model: estado-atual\n");
      const secretsDir = mkdtempSync(join(tmpdir(), "hermes-secrets-"));
      try {
        const outsideFile = join(secretsDir, "auth.json");
        writeFileSync(outsideFile, '{"oauth_token":"segredo-real"}');
        // `resolve(dir, backup)` descarta `dir` quando `backup` é
        // absoluto — é exatamente essa propriedade que o gate precisa
        // fechar.
        const r = runCli(["--path", target, "--revert", "--backup", outsideFile]);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /denied.*leitura/);
        assert.equal(readFileSync(target, "utf8"), "model: estado-atual\n", "target não deveria ter sido tocado");
      } finally {
        rmSync(secretsDir, { recursive: true, force: true });
      }
    });
  });

  it("SEGURANÇA: --echo-to com conteúdo contendo block scalar sensível pula o eco (não escreve segredo em claro), mas mantém a escrita principal", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const contentFile = join(dir, "novo.yaml");
      writeFileSync(contentFile, ["token: |", "  segredo-multi-linha-de-verdade"].join("\n"));
      const echoAllowed = join(dir, "echo-destino", "config.yaml");
      const r = runCli(["--path", target, "--content-file", contentFile, "--reason", "eco com block scalar", "--echo-to", echoAllowed]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /eco pra .* PULADO/);
      assert.match(r.stderr, /não é seguro redigir valor multi-linha/);
      assert.equal(existsSync(echoAllowed), false, "eco não deveria ter sido escrito — teria vazado o segredo multi-linha em claro");
      assert.equal(readFileSync(target, "utf8"), "token: |\n  segredo-multi-linha-de-verdade", "escrita principal segue de pé — só o eco foi pulado");
    });
  });

  it("uso inválido (sem --path) -> exit 2", () => {
    const r = runCli([]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /uso:/);
  });

  it("modo escrita sem --reason ou sem --content-file -> exit 2", () => {
    withTmpDataDir((dir) => {
      const target = join(dir, "config.yaml");
      const r1 = runCli(["--path", target, "--content-file", join(dir, "x.yaml")]);
      assert.equal(r1.status, 2);
      mkdirSync(dir, { recursive: true });
      const r2 = runCli(["--path", target, "--reason", "sem content file"]);
      assert.equal(r2.status, 2);
    });
  });

  describe("guard de promoção do modelo local (#7568)", () => {
    const FABRICATION_ENV = "CONTINUO_MODEL_PROMOTION_FABRICATION_CMD";
    // Comandos-stub que devolvem JSON fixo sem chamar python3/gh reais —
    // mesmo racional de exec injetável do módulo puro, só que aqui via
    // env var (o CLI real só sabe rodar um comando de shell).
    const STUB_FABRICATION_SUSPECTED = `node -e "console.log(JSON.stringify({status:'fabrication_suspected'}))"`;
    const STUB_OK = `node -e "console.log(JSON.stringify({status:'ok'}))"`;

    function runCliWithFabricationStub(args: string[], stubCmd: string) {
      return spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, [FABRICATION_ENV]: stubCmd },
      });
    }

    it("promoção pro modelo local + alarme ATIVO -> BLOQUEADO, exit 1, arquivo não tocado", () => {
      withTmpDataDir((dir) => {
        const target = join(dir, "config.yaml");
        writeFileSync(target, "model:\n  default: gpt-5.6-luna\n");
        const contentFile = join(dir, "novo.yaml");
        writeFileSync(contentFile, "model:\n  default: custom/qwen-64k:latest\n");
        const r = runCliWithFabricationStub(
          ["--path", target, "--content-file", contentFile, "--reason", "promover modelo local"],
          STUB_FABRICATION_SUSPECTED,
        );
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, /BLOQUEADO/);
        assert.equal(readFileSync(target, "utf8"), "model:\n  default: gpt-5.6-luna\n", "config não deveria ter sido tocado");
      });
    });

    it("promoção pro modelo local + alarme ok -> escreve normalmente", () => {
      withTmpDataDir((dir) => {
        const target = join(dir, "config.yaml");
        writeFileSync(target, "model:\n  default: gpt-5.6-luna\n");
        const contentFile = join(dir, "novo.yaml");
        writeFileSync(contentFile, "model:\n  default: custom/qwen-64k:latest\n");
        const r = runCliWithFabricationStub(
          ["--path", target, "--content-file", contentFile, "--reason", "promover modelo local"],
          STUB_OK,
        );
        assert.equal(r.status, 0, r.stderr);
        assert.equal(readFileSync(target, "utf8"), "model:\n  default: custom/qwen-64k:latest\n");
      });
    });

    it("--force-model-promotion sobrepõe o bloqueio mesmo com alarme ATIVO", () => {
      withTmpDataDir((dir) => {
        const target = join(dir, "config.yaml");
        writeFileSync(target, "model:\n  default: gpt-5.6-luna\n");
        const contentFile = join(dir, "novo.yaml");
        writeFileSync(contentFile, "model:\n  default: custom/qwen-64k:latest\n");
        const r = runCliWithFabricationStub(
          ["--path", target, "--content-file", contentFile, "--reason", "override deliberado", "--force-model-promotion"],
          STUB_FABRICATION_SUSPECTED,
        );
        assert.equal(r.status, 0, r.stderr);
        assert.equal(readFileSync(target, "utf8"), "model:\n  default: custom/qwen-64k:latest\n");
      });
    });

    it("escrita de config.yaml que NÃO mexe em model.default passa direto (alarme ativo é irrelevante)", () => {
      withTmpDataDir((dir) => {
        const target = join(dir, "config.yaml");
        writeFileSync(target, "model:\n  default: gpt-5.6-luna\n  max_tokens: 8192\n");
        const contentFile = join(dir, "novo.yaml");
        writeFileSync(contentFile, "model:\n  default: gpt-5.6-luna\n  max_tokens: 16384\n");
        const r = runCliWithFabricationStub(
          ["--path", target, "--content-file", contentFile, "--reason", "so trocar max_tokens"],
          STUB_FABRICATION_SUSPECTED,
        );
        assert.equal(r.status, 0, r.stderr);
        assert.equal(readFileSync(target, "utf8"), "model:\n  default: gpt-5.6-luna\n  max_tokens: 16384\n");
      });
    });
  });
});
