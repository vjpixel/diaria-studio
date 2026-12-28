/**
 * test/sync-env.test.ts (#5149, regressão pós-review do PR #5150;
 * backup + guard local-only #5155)
 *
 * O `npm run sync-env` original era `doppler secrets download ... > .env`
 * puro — a redireção de shell trunca `.env` ANTES do comando Doppler rodar,
 * então qualquer falha (sessão expirada, rede, projeto/config errado) zerava
 * as ~40 credenciais em produção. Reproduzido ao vivo no code-review.
 *
 * `scripts/sync-env.ts::syncEnv` escreve em tmp + rename, então `.env` só
 * muda quando o download tem sucesso. Este teste garante que a regressão
 * não volte (ex: alguém "simplificar" de volta pra redireção direta).
 *
 * #5155 — a issue original tinha uma 2ª causa raiz: nenhum backup do `.env`
 * anterior, e nenhuma checagem de chave que existisse só localmente (o
 * cenário real que destruiu `ANTHROPIC_API_KEY` em produção — a chave nunca
 * tinha sido posta no vault, então o 1º sync bem-sucedido a apagou em
 * silêncio). Os testes abaixo cobrem as duas proteções novas.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGuardConfig } from "../scripts/studio-ui/request-guard.ts";
import { EnvBackupError, LocalOnlyEnvKeysError, MACHINE_LOCAL_ENV_KEYS, syncEnv } from "../scripts/sync-env.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("syncEnv", () => {
  it("não sobrescreve .env quando o Doppler falha", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=original\n");

      const failingRunner = () => {
        throw new Error("Doppler Error: Could not find requested project");
      };

      assert.throws(() => syncEnv(envPath, failingRunner));
      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=original\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sobrescreve .env com o snapshot do Doppler quando o download tem sucesso", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\n");

      syncEnv(envPath, () => 'CLARICE_API_KEY="new"\n');

      assert.equal(readFileSync(envPath, "utf8"), 'CLARICE_API_KEY="new"\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cria .env do zero quando ele ainda não existe (máquina nova)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      assert.equal(existsSync(envPath), false);

      syncEnv(envPath, () => "CLARICE_API_KEY=first\n");

      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=first\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("não deixa .env.tmp órfão no diretório após sucesso", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "X=1\n");

      syncEnv(envPath, () => "X=2\n");

      assert.equal(existsSync(`${envPath}.tmp`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("copia o .env existente para .env.bak antes de sobrescrever", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\n");

      syncEnv(envPath, () => "CLARICE_API_KEY=new\n");

      assert.equal(readFileSync(`${envPath}.bak`, "utf8"), "CLARICE_API_KEY=old\n");
      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=new\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("não cria .env.bak quando .env ainda não existe (máquina nova)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");

      syncEnv(envPath, () => "CLARICE_API_KEY=first\n");

      assert.equal(existsSync(`${envPath}.bak`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborta sem sobrescrever quando há chave só-local ausente no snapshot do Doppler", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\nANTHROPIC_API_KEY=segredo-local\n");

      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          assert.ok(err instanceof LocalOnlyEnvKeysError);
          assert.deepEqual(err.keys, ["ANTHROPIC_API_KEY"]);
          // A mensagem nunca deve vazar o VALOR da chave só-local.
          assert.ok(!err.message.includes("segredo-local"));
          return true;
        },
      );

      // .env intocado (nem sobrescrito, nem apagado) e nenhum backup criado —
      // o abort acontece ANTES de qualquer escrita em disco.
      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=old\nANTHROPIC_API_KEY=segredo-local\n");
      assert.equal(existsSync(`${envPath}.bak`), false);
      assert.equal(existsSync(`${envPath}.tmp`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("com force:true sobrescreve mesmo havendo chave só-local, mas ainda faz backup", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\nANTHROPIC_API_KEY=segredo-local\n");

      syncEnv(envPath, () => "CLARICE_API_KEY=new\n", { force: true });

      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=new\n");
      assert.equal(
        readFileSync(`${envPath}.bak`, "utf8"),
        "CLARICE_API_KEY=old\nANTHROPIC_API_KEY=segredo-local\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retenção de .env.bak é rasa (1 geração) — 2º sync sobrescreve o backup do 1º, não acumula", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "V=A\n");

      syncEnv(envPath, () => "V=B\n"); // A -> B
      assert.equal(readFileSync(`${envPath}.bak`, "utf8"), "V=A\n");

      syncEnv(envPath, () => "V=C\n"); // B -> C
      assert.equal(readFileSync(`${envPath}.bak`, "utf8"), "V=B\n", "backup deve ser B (geração anterior), não A");
      assert.equal(readFileSync(envPath, "utf8"), "V=C\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("não aborta quando o Doppler tem chave NOVA que o .env local ainda não tem (remote-only é benigno)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\n");

      syncEnv(envPath, () => "CLARICE_API_KEY=old\nNOVA_CHAVE_NO_VAULT=valor\n");

      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=old\nNOVA_CHAVE_NO_VAULT=valor\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborta com 2+ chaves só-locais e formata err.keys/mensagem com todas, não só a 1ª", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(
        envPath,
        "CLARICE_API_KEY=old\nANTHROPIC_API_KEY=segredo-1\nOUTRA_CHAVE_LOCAL=segredo-2\n",
      );

      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          assert.ok(err instanceof LocalOnlyEnvKeysError);
          assert.deepEqual(err.keys, ["ANTHROPIC_API_KEY", "OUTRA_CHAVE_LOCAL"]);
          assert.ok(err.message.includes("ANTHROPIC_API_KEY, OUTRA_CHAVE_LOCAL"));
          assert.ok(!err.message.includes("segredo-1"));
          assert.ok(!err.message.includes("segredo-2"));
          return true;
        },
      );

      assert.equal(existsSync(`${envPath}.bak`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chave só-local em minúscula/mista (não UPPER_SNAKE_CASE) continua protegida por LocalOnlyEnvKeysError (review PR #8280, finding 1)", () => {
    // O regex de chave válida é case-insensitive de propósito — restringir a
    // UPPER_SNAKE_CASE perderia silenciosamente a proteção do #5155 (guard
    // contra apagar credencial em silêncio) pra qualquer chave legítima que
    // não siga a convenção do projeto. A linha real que motivou o guard de
    // linha malformada já falha por ter espaço/aspas/dois-pontos, não por
    // causa de minúscula — não precisa de UPPER_SNAKE_CASE pra ser pega.
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\nmy_legacy_lowercase_key=segredo-local\n");

      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          assert.ok(err instanceof LocalOnlyEnvKeysError);
          assert.deepEqual(err.keys, ["my_legacy_lowercase_key"]);
          assert.ok(!err.message.includes("segredo-local"));
          return true;
        },
      );

      assert.equal(existsSync(`${envPath}.bak`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BOM UTF-8 no início do .env não faz a 1ª chave virar 'malformada' (review PR #8280, finding 2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "﻿CLARICE_API_KEY=old\n");

      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        syncEnv(envPath, () => "CLARICE_API_KEY=new\n");
      } finally {
        console.warn = originalWarn;
      }

      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=new\n");
      // Sem chave "malformada" fantasma (﻿CLARICE_API_KEY) e sem
      // LocalOnlyEnvKeysError — CLARICE_API_KEY reconhecida normalmente
      // dos dois lados apesar do BOM.
      assert.equal(warnings.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("linha de continuação de valor multilinha com '=' no meio (chave JSON malformada) nunca vaza pra LocalOnlyEnvKeysError (260917)", () => {
    // Reproduz o achado ao vivo: `GOOGLE_ADS_SERVICE_ACCOUNT_JSON` colado
    // sem escapar `\n` — a 2ª linha (fragmento de private_key em base64,
    // que contém `=`) seria tratada como uma CHAVE nova antes do fix, e
    // `LocalOnlyEnvKeysError.message` (via `keys.join(", ")`) ecoaria esse
    // fragmento de segredo no stdout/stderr.
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      const secretFragment =
        '"private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDfakekeymaterial==\\n-----END PRIVATE KEY-----\\n"}';
      writeFileSync(
        envPath,
        `CLARICE_API_KEY=old\nGOOGLE_ADS_SERVICE_ACCOUNT_JSON={"type":"service_account",\n${secretFragment}\nANTHROPIC_API_KEY=segredo-local\n`,
      );

      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          assert.ok(err instanceof LocalOnlyEnvKeysError);
          // Só as chaves VÁLIDAS ficam no diff — a linha de continuação
          // malformada (sem nome de variável válido antes do "=") nunca
          // vira chave, nem "GOOGLE_ADS_SERVICE_ACCOUNT_JSON={"type":"service_account","
          // (que teria "=" só depois do "{").
          assert.deepEqual(err.keys, ["GOOGLE_ADS_SERVICE_ACCOUNT_JSON", "ANTHROPIC_API_KEY"]);
          // A mensagem nunca contém fragmento nenhum do valor/continuação —
          // nem o marcador "BEGIN PRIVATE KEY", nem o trecho de base64.
          assert.ok(!err.message.includes("BEGIN PRIVATE KEY"));
          assert.ok(!err.message.includes("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDfakekeymaterial"));
          assert.ok(!err.message.includes("segredo-local"));
          return true;
        },
      );

      assert.equal(existsSync(`${envPath}.bak`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("linha malformada com '=' emite aviso com CONTAGEM, nunca conteúdo, e não bloqueia sync sem chave só-local real", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      const secretFragment = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDfakekeymaterial==";
      writeFileSync(envPath, `CLARICE_API_KEY=old\n${secretFragment}\n`);

      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        // Doppler já devolve CLARICE_API_KEY — sem chave só-local real,
        // então o sync completa (o aviso de malformado é separado do guard).
        syncEnv(envPath, () => "CLARICE_API_KEY=new\n");
      } finally {
        console.warn = originalWarn;
      }

      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=new\n");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /1 linha\(s\) malformada/);
      assert.ok(!warnings[0].includes(secretFragment));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backup atômico (#5155 fleet review finding 1): falha na escrita de .env.bak não deixa .env sobrescrito nem cria .env.bak", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "CLARICE_API_KEY=old\n");

      // Fault injection real (sem mock de módulo — named imports de builtins
      // não veem monkey-patch de `fs.writeFileSync` sob a transpilação do
      // tsx, confirmado empiricamente): pré-criar `.env.bak.tmp` como
      // DIRETÓRIO força o `writeFileSync(backupTmpPath, ...)` do código de
      // produção a lançar EISDIR de verdade, no mesmo ponto que uma falha
      // real de disco/permissão atingiria.
      mkdirSync(`${envPath}.bak.tmp`);

      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          // A falha original (EISDIR na escrita do backup) é reportada como
          // EnvBackupError — fase local, distinta de falha do Doppler — e
          // não fica mascarada pela limpeza best-effort do .tmp (que também
          // falharia aqui, já que o "arquivo" é na verdade um diretório).
          assert.ok(err instanceof EnvBackupError);
          return true;
        },
      );

      // .env continua com o conteúdo antigo — a falha do backup abortou
      // ANTES da escrita final (tmp+rename) do .env principal, então o
      // .env nunca chega a ser tocado.
      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=old\n");
      // .env.bak nunca chega a existir — o rename backupTmpPath→backupPath
      // nunca roda porque a escrita anterior já lançou.
      assert.equal(existsSync(`${envPath}.bak`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("entrypoint guard (#5679)", () => {
  it("roda main() quando o script é invocado diretamente como processo filho", () => {
    // Regressão específica: o guard antigo (`import.meta.url ===
    // \`file://${process.argv[1]}\``) comparava uma URL file:// contra o
    // path NATIVO de argv[1] — no Windows essa comparação nunca bate
    // (barras invertidas + sem o prefixo file:///), então main() nunca
    // rodava e o script saía silencioso com exit 0. Um teste que só importa
    // o módulo (como os `describe("syncEnv", ...)` acima) não exercita essa
    // condição — ela só é alcançada rodando o arquivo como entrypoint de
    // verdade via subprocesso. Não dá pra reproduzir o bug do Windows em si
    // num runner Linux (a comparação de string bate nos dois formatos por
    // acaso quando native path == URL path), mas dá pra travar que a
    // condição SEMPRE usa `fileURLToPath` (paths nativos dos dois lados) em
    // vez de reconstruir uma URL a partir de argv[1] — checando que main()
    // roda de fato quando invocado como script.
    //
    // Remove `doppler` do PATH do subprocesso pra forçar uma falha rápida e
    // determinística (ENOENT) em vez de uma chamada de rede real — o que
    // importa aqui é só confirmar que main() RODOU (e portanto imprimiu
    // algo em vez de sair silencioso), não o resultado do sync em si.
    // `path.delimiter` e não `":"` fixo (#6206): no Windows o PATH é separado
    // por `;`, então fatiar por `:` devolvia UMA entrada gigante, o filtro não
    // removia nada e o `doppler` continuava alcançável — o subprocesso fazia a
    // sincronização REAL (chamada de rede + escrita de `.env`) e saía 0, o
    // oposto do que este teste quer. Antes do fix de `repoRoot` acima isso
    // ficava escondido: o spawn falhava por caminho inexistente e o
    // `notEqual(status, 0)` passava pelo motivo errado.
    //
    // `HOME` aponta pra um diretório vazio recém-criado (#8795, review do
    // PR #8800 finding 1): desde que `defaultDopplerRunner` ganhou o
    // fallback fixo `~/.local/bin/doppler`, tirar `doppler` só do PATH não
    // basta mais pra isolar este teste — numa máquina onde o fallback real
    // existe (o cenário que a própria issue #8795 descreve), o subprocesso
    // cairia nele e faria a chamada de rede real que este teste sempre quis
    // evitar. Um HOME vazio garante que `resolve(homedir(), ".local/bin/doppler")`
    // aponta pra um caminho inexistente, independente do que a máquina real
    // tiver instalado.
    const strippedPath = process.env.PATH?.split(delimiter)
      .filter((entry) => !existsSync(join(entry, "doppler")) && !existsSync(join(entry, "doppler.exe")))
      .join(delimiter);
    const emptyHome = mkdtempSync(join(tmpdir(), "sync-env-test-home-"));

    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(
        process.execPath,
        ["--import", "tsx", join(repoRoot, "scripts", "sync-env.ts")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          // `USERPROFILE` é o `homedir()` do Windows (#16506).
          env: { ...process.env, PATH: strippedPath ?? "", HOME: emptyHome, USERPROFILE: emptyHome, DOPPLER_BIN: "" },
        },
      );
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }

    // main() rodou: tentou chamar `doppler` (ausente do PATH stripado),
    // capturou o erro no catch de main() e reportou via stderr + exit
    // code != 0. Um script que saísse silencioso (bug original) teria
    // stdout/stderr vazios e exit code 0.
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Falha ao sincronizar \.env via Doppler/);
  });
});

describe("defaultDopplerRunner fallback (#8795)", () => {
  const posixFakeOnly = {
    skip: process.platform === "win32"
      ? "#11081: fake executável usa #!/bin/sh e chmod; execFileSync no Windows não executa esse script POSIX"
      : false,
  };
  /**
   * Roda `defaultDopplerRunner` num subprocesso isolado (nunca no processo
   * do test runner) com `HOME`/`PATH`/`DOPPLER_BIN` controlados — cada
   * cenário abaixo precisa de um `homedir()`/PATH diferente, e mutar
   * `process.env` no processo do runner vazaria entre `it()`s executados em
   * paralelo. O script inline nunca toca `.env` real; só chama
   * `defaultDopplerRunner` isoladamente e imprime o resultado (ou o `.code`
   * do erro) em stdout.
   */
  function runDefaultDopplerRunner(env: Record<string, string>): { status: number | null; stdout: string } {
    const inline =
      "import { defaultDopplerRunner } from './scripts/sync-env.ts';" +
      "try { process.stdout.write('OK:' + defaultDopplerRunner(['secrets','download'])); }" +
      "catch (e) { process.stdout.write('ERR:' + (e && e.code)); }";
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", inline],
      { cwd: repoRoot, encoding: "utf8", env },
    );
    return { status: result.status, stdout: result.stdout };
  }

  /** Diretório que só tem `node` no PATH — nunca resolve `doppler` real. */
  const nodeOnlyPath = dirname(process.execPath);

  function makeFakeDopplerScript(dir: string, output: string): string {
    const scriptPath = join(dir, "doppler");
    writeFileSync(scriptPath, `#!/bin/sh\necho "${output}"\n`, "utf8");
    chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  it("cai para ~/.local/bin/doppler quando `doppler` não está no PATH (ENOENT)", posixFakeOnly, () => {
    // Exercita o MECANISMO real de fallback (resolve(homedir(), ".local/bin/doppler")),
    // não um substituto injetado — HOME aponta pra um diretório fake com o
    // binário fallback presente, PATH não tem `doppler`, sem DOPPLER_BIN.
    const fakeHome = mkdtempSync(join(tmpdir(), "sync-env-test-fallback-home-"));
    try {
      const fallbackDir = join(fakeHome, ".local", "bin");
      mkdirSync(fallbackDir, { recursive: true });
      makeFakeDopplerScript(fallbackDir, "FAKE_KEY=from-fallback-bin");

      const { status, stdout } = runDefaultDopplerRunner({ HOME: fakeHome, PATH: nodeOnlyPath, DOPPLER_BIN: "" });
      assert.equal(status, 0);
      assert.equal(stdout, "OK:FAKE_KEY=from-fallback-bin\n");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("propaga ENOENT quando nem o PATH nem o fallback ~/.local/bin têm doppler", () => {
    // HOME aponta pra um diretório vazio (sem .local/bin/doppler) — nem o
    // PATH nem o fallback resolvem, então o erro ENOENT original propaga.
    const emptyHome = mkdtempSync(join(tmpdir(), "sync-env-test-noenv-home-"));
    try {
      const { status, stdout } = runDefaultDopplerRunner({ HOME: emptyHome, PATH: nodeOnlyPath, DOPPLER_BIN: "" });
      assert.equal(status, 0); // o script capturou o erro e reportou via stdout, não deixou escapar
      assert.equal(stdout, "ERR:ENOENT");
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("usa DOPPLER_BIN direto quando definida, pulando PATH e o fallback fixo", posixFakeOnly, () => {
    // HOME não tem fallback nenhum e PATH não tem doppler — se DOPPLER_BIN
    // não fosse consumida (achado do review do PR #8800: a env var era
    // testada mas nunca lida por scripts/sync-env.ts), este cenário
    // lançaria ENOENT em vez de usar o binário fake apontado por DOPPLER_BIN.
    const emptyHome = mkdtempSync(join(tmpdir(), "sync-env-test-dopplerbin-home-"));
    const binDir = mkdtempSync(join(tmpdir(), "sync-env-test-dopplerbin-"));
    try {
      const fakeBin = makeFakeDopplerScript(binDir, "FAKE_KEY=from-dopplerbin-override");
      const { status, stdout } = runDefaultDopplerRunner({
        HOME: emptyHome,
        PATH: nodeOnlyPath,
        DOPPLER_BIN: fakeBin,
      });
      assert.equal(status, 0);
      assert.equal(stdout, "OK:FAKE_KEY=from-dopplerbin-override\n");
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("chaves machine-local (#10803)", () => {
  function withDir(fn: (envPath: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "sync-env-test-"));
    try {
      fn(join(dir, ".env"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("a allowlist é exatamente as chaves das issues (#10803, #12430, #17094)", () => {
    assert.deepEqual([...MACHINE_LOCAL_ENV_KEYS].sort(), [
      "DIARIA_VIDEO_CACHE_DIR",
      "DOPPLER_MCP_TOKEN",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "STUDIO_ACCESS_AUD",
      "STUDIO_ACCESS_TEAM_DOMAIN",
    ]);
  });

  it("STUDIO_ACCESS_* só no .env local não abortam o sync e o guard do Studio segue ligado (#17094)", () => {
    withDir((envPath) => {
      writeFileSync(envPath, "K=velho\nSTUDIO_ACCESS_TEAM_DOMAIN=t.cloudflareaccess.com\nSTUDIO_ACCESS_AUD=aud-1\n");
      syncEnv(envPath, () => "K=novo\n", { force: false });
      const env = Object.fromEntries(
        readFileSync(envPath, "utf8").trim().split("\n").map((l) => l.split("=") as [string, string]),
      );
      assert.equal(env.K, "novo");
      assert.deepEqual(loadGuardConfig(env).access, { teamDomain: "https://t.cloudflareaccess.com", aud: "aud-1" });
    });
  });

  it("DIARIA_VIDEO_CACHE_DIR só no .env local não aborta o sync e sobrevive no .env novo (#12430)", () => {
    withDir((envPath) => {
      // Cenário do 300 em 08/11/2026: o .env tem o caminho do cache do
      // video-montagem, o vault não tem, e o sync abortava com LocalOnlyEnvKeysError.
      writeFileSync(envPath, "YOUTUBE_REFRESH_TOKEN=velho\nDIARIA_VIDEO_CACHE_DIR=/mnt/hd/diaria-video-cache\n");
      syncEnv(envPath, () => "YOUTUBE_REFRESH_TOKEN=novo\n");
      assert.equal(
        readFileSync(envPath, "utf8"),
        "YOUTUBE_REFRESH_TOKEN=novo\nDIARIA_VIDEO_CACHE_DIR=/mnt/hd/diaria-video-cache\n",
      );
    });
  });

  it("não aborta por chave machine-local e mantém a linha local no .env novo", () => {
    withDir((envPath) => {
      writeFileSync(
        envPath,
        "CLARICE_API_KEY=old\nGOOGLE_APPLICATION_CREDENTIALS=/home/x/creds.json\nDOPPLER_MCP_TOKEN=dp.mcp.local\n",
      );
      syncEnv(envPath, () => "CLARICE_API_KEY=new\nONBOARDING_FORM_X=1\n");
      assert.equal(
        readFileSync(envPath, "utf8"),
        "CLARICE_API_KEY=new\nONBOARDING_FORM_X=1\nGOOGLE_APPLICATION_CREDENTIALS=/home/x/creds.json\nDOPPLER_MCP_TOKEN=dp.mcp.local\n",
      );
    });
  });

  it("chave só-local FORA da allowlist continua abortando, mesmo junto de machine-local", () => {
    withDir((envPath) => {
      const original = "DOPPLER_MCP_TOKEN=dp.mcp.local\nANTHROPIC_API_KEY=segredo\n";
      writeFileSync(envPath, original);
      assert.throws(
        () => syncEnv(envPath, () => "CLARICE_API_KEY=new\n"),
        (err: unknown) => {
          assert.ok(err instanceof LocalOnlyEnvKeysError);
          assert.deepEqual(err.keys, ["ANTHROPIC_API_KEY"]);
          return true;
        },
      );
      assert.equal(readFileSync(envPath, "utf8"), original);
    });
  });

  it("com force:true a chave machine-local também é mantida (o --force não a apaga mais)", () => {
    withDir((envPath) => {
      writeFileSync(envPath, "ANTHROPIC_API_KEY=segredo\nDOPPLER_MCP_TOKEN=dp.mcp.local\n");
      syncEnv(envPath, () => "CLARICE_API_KEY=new\n", { force: true });
      assert.equal(readFileSync(envPath, "utf8"), "CLARICE_API_KEY=new\nDOPPLER_MCP_TOKEN=dp.mcp.local\n");
    });
  });

  it("se o vault passa a trazer a chave, vale o valor do vault (sem linha duplicada)", () => {
    withDir((envPath) => {
      writeFileSync(envPath, "DOPPLER_MCP_TOKEN=local\n");
      syncEnv(envPath, () => "DOPPLER_MCP_TOKEN=vault\n");
      assert.equal(readFileSync(envPath, "utf8"), "DOPPLER_MCP_TOKEN=vault\n");
    });
  });

  it("snapshot sem newline final ganha separador antes da linha mantida", () => {
    withDir((envPath) => {
      writeFileSync(envPath, "GOOGLE_APPLICATION_CREDENTIALS=/c.json\n");
      syncEnv(envPath, () => "A=1");
      assert.equal(readFileSync(envPath, "utf8"), "A=1\nGOOGLE_APPLICATION_CREDENTIALS=/c.json\n");
    });
  });
});
