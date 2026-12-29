/**
 * sync-env.ts (#5149, fix pós-review do PR #5150; backup + guard local-only #5155)
 *
 * Baixa o snapshot atual do vault Doppler pra `.env`, escrevendo
 * ATOMICAMENTE (tmp + rename) — nunca deixa `.env` truncado numa falha
 * transitória do Doppler (sessão expirada, rede, projeto/config errado).
 * Achado do code-review do PR #5150 (reproduzido ao vivo ali, não incidente
 * em produção): `doppler secrets download ... > .env` puro trunca o arquivo
 * de destino antes do comando rodar, independente do exit code.
 *
 * **#5155 — incidente em produção**, achado ao rodar pela primeira vez numa
 * 2ª máquina o `sync-env` do #5150: `ANTHROPIC_API_KEY` — viva só no `.env`
 * local, nunca posta no vault — foi apagada em silêncio pelo 1º sync
 * bem-sucedido ali (sem backup, sem checagem de chave só-local). Duas
 * proteções adicionais, na ordem em que de fato executam (o abort do guard
 * nunca chega no backup):
 *
 * 1. Guard de chave só-local — aborta com `LocalOnlyEnvKeysError` antes de
 *    tocar `.env`/`.env.bak` quando alguma chave existe só no `.env` local.
 * 2. Backup de 1 nível em `.env.bak` (retenção rasa, sobrescreve o
 *    anterior), escrito atomicamente (tmp + rename), antes de sobrescrever
 *    `.env` — só roda se o guard acima não abortou.
 *
 * **#10803 — chaves machine-local.** `MACHINE_LOCAL_ENV_KEYS` lista as
 * chaves que, por natureza, só existem no `.env` de cada máquina e nunca
 * vão pro vault (caminho de arquivo local, token do MCP do Doppler). Elas
 * não disparam o guard 1 e são mantidas do `.env` atual no arquivo novo,
 * inclusive com `--force`. Qualquer outra chave só-local continua abortando.
 *
 * Ver `docs/doppler-env-sync.md` pro mecanismo completo (setup, racional de
 * abortar em vez de mesclar, caminho inverso pra subir chave pro vault).
 *
 * Uso: `npm run sync-env` (wrapper em package.json). `npm run sync-env -- --force`
 * ignora o guard de chave só-local e sobrescreve mesmo assim (ainda com backup).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";

/** Executa o comando Doppler e retorna stdout; lança em exit code != 0. */
export type DopplerRunner = (args: string[]) => string;

/**
 * Caminho do fallback quando `doppler` não está no PATH (#8795) — instalação
 * padrão do CLI Doppler em `~/.local/bin`, que só entra no PATH em shell de
 * LOGIN. `ssh host "comando"` roda shell não-login (não lê `.profile`/
 * `.bash_profile`), então um systemd unit ou um SSH não-interativo que
 * chame `npm run sync-env` vê `doppler: ENOENT` mesmo com o binário
 * instalado — reproduzido ao vivo em 24/09/2026 (issue #8795).
 */
function defaultDopplerFallbackPath(): string {
  return resolve(homedir(), ".local", "bin", "doppler");
}

/**
 * `DOPPLER_BIN`, quando setada, aponta o binário DIRETO — pula tanto o PATH
 * quanto o fallback fixo. Serve dois papéis: (1) permitir que uma instalação
 * atípica (Doppler fora de `$PATH` e fora de `~/.local/bin`) sempre funcione
 * sem exigir um 3º fallback hardcoded; (2) permitir teste determinístico do
 * runner sem depender de `doppler` real estar ou não instalado na máquina
 * que roda a suíte (`test/sync-env.test.ts` injeta um binário fake aqui).
 * Ausente/vazia: comportamento normal (PATH → fallback `~/.local/bin`).
 */
export const defaultDopplerRunner: DopplerRunner = (args) => {
  const override = process.env.DOPPLER_BIN;
  if (override) {
    return execFileSync(override, args, { encoding: "utf8" });
  }
  try {
    return execFileSync("doppler", args, { encoding: "utf8" });
  } catch (err) {
    const isEnoent = typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
    if (!isEnoent) throw err;
    return execFileSync(defaultDopplerFallbackPath(), args, { encoding: "utf8" });
  }
};

export interface SyncEnvOptions {
  /**
   * Ignora o guard de chave só-local e sobrescreve mesmo assim. O backup em
   * `.env.bak` acontece de qualquer forma, com `force: true` ou sem — a
   * chave só-local não sobrevive no `.env` final, mas continua recuperável
   * no backup.
   */
  force?: boolean;
}

/**
 * Chaves que existem só no `.env` de cada máquina e nunca vão pro vault
 * (#10803). O sync mantém a linha local delas quando o snapshot do Doppler
 * não traz a chave; se o vault passar a trazer, vale o valor do vault.
 *
 * - `GOOGLE_APPLICATION_CREDENTIALS`: caminho de arquivo da máquina,
 *   gravado por `scripts/materialize-google-ads-credentials.ts`.
 * - `DOPPLER_MCP_TOKEN`: token do MCP do Doppler, lido por
 *   `scripts/mcp/mcp-wrapper-core.mjs`.
 * - `DIARIA_VIDEO_CACHE_DIR`: diretório do cache em disco do
 *   `video-montagem` (#12365), um subdiretório do HD montado na máquina;
 *   lido por `scripts/video-montagem.ts`, `scripts/check-video-env.ts` e
 *   `scripts/prune-video-montage-cache.ts` (#12430).
 * - `STUDIO_ACCESS_TEAM_DOMAIN` e `STUDIO_ACCESS_AUD`: validação do JWT do
 *   Cloudflare Access no host público do Studio, que só o `300` expõe pelo
 *   tunnel (`scripts/studio-ui/request-guard.ts`, #17094). Sem elas o Studio
 *   aceita o host público sem validar o JWT; se o tunnel mudar de máquina,
 *   copiar as duas à mão.
 */
export const MACHINE_LOCAL_ENV_KEYS: readonly string[] = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "DOPPLER_MCP_TOKEN",
  "DIARIA_VIDEO_CACHE_DIR",
  "STUDIO_ACCESS_TEAM_DOMAIN",
  "STUDIO_ACCESS_AUD",
];

/** #16377: `.env` e backup só para o dono. O `rm` antes garante que um temp
 * órfão de outra execução não empreste a permissão dele ao novo conteúdo. */
function writeSecretFile(path: string, content: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
}

/**
 * Lançado quando o `.env` local tem chave(s) ausentes no snapshot do
 * Doppler e `force` não foi passado. `keys` traz só os NOMES das variáveis
 * — nunca os valores (podem ser segredos).
 */
export class LocalOnlyEnvKeysError extends Error {
  constructor(public readonly keys: readonly string[]) {
    super(
      `.env local tem ${keys.length} chave(s) ausente(s) no snapshot do Doppler: ${keys.join(", ")}. ` +
        `Sync abortado pra não apagar credencial silenciosamente — adicione a(s) chave(s) ao vault ` +
        `(doppler secrets set) ou rode de novo com --force pra sobrescrever mesmo assim (a(s) chave(s) some(m) do .env, mas fica(m) preservada(s) em .env.bak).`,
    );
    this.name = "LocalOnlyEnvKeysError";
  }
}

/**
 * Lançado quando falha uma operação LOCAL da fase pós-download (ler o
 * `.env` existente antes do backup, ou escrever `.env.bak`) — nunca uma
 * falha do Doppler. Distinguir a fase evita mandar o operador investigar
 * login/rede/config do Doppler por um erro que não tem nada a ver com isso
 * (ex: `.env.bak` sem permissão de escrita, disco cheio).
 */
export class EnvBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvBackupError";
  }
}

/**
 * Nome de variável de ambiente válido (POSIX `[A-Za-z_][A-Za-z0-9_]*`),
 * case-insensitive de propósito — não restringimos a UPPER_SNAKE_CASE
 * apesar de ser a convenção real das ~73 chaves do projeto, pra não
 * silenciosamente perder a proteção de `LocalOnlyEnvKeysError` (guard
 * contra apagar credencial em silêncio, #5155) numa chave legítima que por
 * algum motivo não siga a convenção. A linha real que motivou este guard
 * (achado ao vivo, 260917: continuação de um JSON multilinha colado sem
 * escapar `\n`, ex: `"private_key": "-----BEGIN PRIVATE KEY-----...`) já
 * falha este regex por ter espaço/aspas/dois-pontos/hífen — não depende de
 * exigir maiúsculas. `MAX_ENV_KEY_LENGTH` cobre o resíduo (linha de
 * continuação que é só base64 puro, sem nenhum símbolo — improvável, mas
 * teoricamente passaria neste regex).
 */
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Maior nome de chave real observado no `.env` do projeto tem 34 chars;
 * 64 dá folga generosa sem deixar uma linha de continuação toda-alfanumérica
 * (base64 sem `+`/`/`, portanto sem cair no `eqIndex === -1` nem no regex
 * acima por causa de símbolo) passar como "chave válida".
 */
const MAX_ENV_KEY_LENGTH = 64;

/** Resultado de `parseEnvKeys`: chaves válidas + contagem de linhas malformadas. */
interface ParsedEnvKeys {
  keys: Set<string>;
  /**
   * Linhas com `=` que não têm o formato `NOME_VALIDO=valor` antes dele —
   * tipicamente a continuação de um valor multilinha que vazou pra fora do
   * `KEY=` original (ex: uma chave JSON de service account colada sem
   * escapar as quebras de linha, cujo fragmento de base64 contém `=`).
   * Nunca guarda o CONTEÚDO da linha, só a contagem — ver `LocalOnlyEnvKeysError`.
   */
  malformedCount: number;
}

/**
 * Extrai o conjunto de nomes de variável (`KEY=`) de um conteúdo `.env`-like.
 *
 * Só aceita nomes que batem `VALID_ENV_KEY_RE` — uma linha com `=` cujo
 * lado esquerdo não é um nome de variável válido (achado ao vivo, 260917:
 * uma linha de continuação de um JSON multilinha colado sem escapar `\n`,
 * carregando um fragmento de base64 com `=` no meio) NÃO vira chave. Sem
 * este guard, `[...keys].join(", ")` no `LocalOnlyEnvKeysError` acabava
 * ecoando fragmento de segredo no stdout/stderr — o oposto do que a doc
 * promete (`docs/doppler-env-sync.md`: "keys traz só os NOMES").
 */
function parseEnvKeys(content: string): ParsedEnvKeys {
  const keys = new Set<string>();
  let malformedCount = 0;
  // Tira um BOM UTF-8 de abertura (alguns editores Windows salvam .env com
  // ﻿ na frente) — sem isso a 1ª chave real do arquivo ganharia
  // ﻿ colado no nome, falharia o regex, e seria contada como
  // "malformada" em vez de reconhecida (review PR #8280, finding 2).
  const withoutBom = content.startsWith("﻿") ? content.slice(1) : content;
  for (const rawLine of withoutBom.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    let key = line.slice(0, eqIndex).trim();
    if (key.startsWith("export ")) key = key.slice("export ".length).trim();
    if (!key) continue;
    if (VALID_ENV_KEY_RE.test(key) && key.length <= MAX_ENV_KEY_LENGTH) {
      keys.add(key);
    } else {
      malformedCount++;
    }
  }
  return { keys, malformedCount };
}

/**
 * Linhas `KEY=...` do `.env` local para as chaves de `keys`, na ordem do
 * arquivo (#10803). Só a linha de atribuição: valor multilinha não é
 * suportado aqui, e as chaves machine-local são todas de uma linha.
 */
function extractEnvLines(content: string, keys: ReadonlySet<string>): string[] {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines: string[] = [];
  for (const rawLine of withoutBom.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    let key = line.slice(0, eqIndex).trim();
    if (key.startsWith("export ")) key = key.slice("export ".length).trim();
    if (keys.has(key)) lines.push(line);
  }
  return lines;
}

/**
 * Baixa o snapshot do Doppler e escreve em `envPath` só se o download tiver
 * sucesso — se `runner` lançar, `envPath` fica intocado (nunca truncado).
 *
 * Se `envPath` já existe: (1) aborta com `LocalOnlyEnvKeysError` — sem tocar
 * `envPath`/`.env.bak` — quando há chave presente só localmente e
 * `options.force` não foi passado; (2) caso contrário, faz backup ATÔMICO
 * (tmp + rename) do conteúdo atual em `${envPath}.bak` antes de
 * sobrescrever. Falha lendo o `.env` existente ou escrevendo o backup lança
 * `EnvBackupError` — fase local, distinta de falha do Doppler (`runner`).
 */
export function syncEnv(
  envPath: string,
  runner: DopplerRunner = defaultDopplerRunner,
  options: SyncEnvOptions = {},
): void {
  const tmpPath = `${envPath}.tmp`;
  const backupPath = `${envPath}.bak`;
  const backupTmpPath = `${backupPath}.tmp`;
  const downloaded = runner(["secrets", "download", "--no-file", "--format", "env"]);
  let content = downloaded;

  if (existsSync(envPath)) {
    let existingContent: string;
    try {
      existingContent = readFileSync(envPath, "utf8");
    } catch (err) {
      throw new EnvBackupError(
        `Falha ao ler .env existente em ${envPath} antes do backup: ${err instanceof Error ? err.message : err}`,
      );
    }

    // Malformado é reportado sempre (força/não-força) — é sinal de `.env`
    // quebrado (valor multilinha sem escapar), independente do guard de
    // chave só-local abaixo. Warning-only: nunca bloqueia o sync sozinho,
    // já que a chave malformada pode ser remota (raro) ou uma continuação
    // sem nenhum efeito prático além de poluir o parse.
    const { keys: localKeys, malformedCount: localMalformed } = parseEnvKeys(existingContent);
    if (localMalformed > 0) {
      console.warn(
        `Aviso: .env local tem ${localMalformed} linha(s) malformada(s) (com "=" mas sem nome de variável válido antes dele) — ` +
          `provável valor multilinha colado sem escapar quebras de linha (ex: uma chave JSON). ` +
          `O conteúdo dessas linhas NUNCA aparece neste aviso. Considere colocar o valor numa única linha (escapando \\n) antes do próximo sync.`,
      );
    }

    const { keys: remoteKeys } = parseEnvKeys(downloaded);
    const machineLocal = new Set(MACHINE_LOCAL_ENV_KEYS);
    if (!options.force) {
      const localOnlyKeys = [...localKeys].filter((key) => !remoteKeys.has(key) && !machineLocal.has(key));
      if (localOnlyKeys.length > 0) {
        throw new LocalOnlyEnvKeysError(localOnlyKeys);
      }
    }

    // #10803: mantém as chaves machine-local que o vault não traz.
    const keep = new Set([...machineLocal].filter((key) => localKeys.has(key) && !remoteKeys.has(key)));
    const keptLines = extractEnvLines(existingContent, keep);
    if (keptLines.length > 0) {
      const sep = downloaded === "" || downloaded.endsWith("\n") ? "" : "\n";
      content = `${downloaded}${sep}${keptLines.join("\n")}\n`;
    }

    try {
      writeSecretFile(backupTmpPath, existingContent);
      renameSync(backupTmpPath, backupPath);
    } catch (err) {
      // Limpeza best-effort do .tmp do backup — nunca deixa uma falha
      // SECUNDÁRIA aqui (ex: o próprio unlink falhando) mascarar o erro
      // ORIGINAL do backup, que é o que importa reportar.
      try {
        if (existsSync(backupTmpPath)) unlinkSync(backupTmpPath);
      } catch {
        // ignorado de propósito — best-effort
      }
      throw new EnvBackupError(
        `Falha ao fazer backup de .env em ${backupPath}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  writeSecretFile(tmpPath, content);
  renameSync(tmpPath, envPath);
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = resolve(root, ".env");
  const tmpPath = `${envPath}.tmp`;
  const force = process.argv.includes("--force");
  try {
    syncEnv(envPath, defaultDopplerRunner, { force });
    console.log(`.env atualizado a partir do Doppler (${envPath}).`);
  } catch (err) {
    // Limpa um .tmp órfão se o writeFileSync chegou a rodar mas o rename não
    // (cenário raro — writeFileSync/renameSync já são a mesma operação
    // atômica de destino, mas cobre falha entre as duas chamadas).
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
    if (err instanceof LocalOnlyEnvKeysError || err instanceof EnvBackupError) {
      console.error(err.message);
    } else {
      console.error("Falha ao sincronizar .env via Doppler:", err instanceof Error ? err.message : err);
    }
    process.exitCode = 1;
  }
}

// Comparação em paths nativos (não URLs) — no Windows, `import.meta.url` é
// `file:///C:/Users/...` (barras normais, 3 slashes) enquanto
// `process.argv[1]` é `C:\Users\...` (barras invertidas). Reconstruir uma
// URL a partir de `argv[1]` (`file://${process.argv[1]}`) nunca bate nessa
// plataforma — o script virava um no-op silencioso (exit 0, nada escrito).
// `fileURLToPath` normaliza o lado da URL pro formato nativo do SO antes de
// comparar (#5679). O helper `isMainModule` faz isso e também resolve
// symlink/junction no caminho de invocação (#15026).
if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "sync-env.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  void main();
}
