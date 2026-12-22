/**
 * resolve-edition-dir-arg.ts (#9427)
 *
 * Resolve o argumento `--edition-dir` (ou posicional `<edition-dir>`) dos
 * publishers do Stage 5 de forma independente do cwd do processo e robusta
 * à conversão de path do Git Bash (MSYS) no Windows.
 *
 * Incidente que motivou (edição 261002): publishers despachados em subshells
 * background `( ... ) &` saíram com "03-social.md não encontrado" e o
 * `brevo-diaria-stage5-dispatch.ts` com `C:\Program Files\Git\02-reviewed.md
 * not found` — o argumento chegou ao Node como o diretório de instalação do
 * Git, assinatura clássica do MSYS convertendo um path POSIX-absoluto (ex.:
 * `/` vindo de `$VAR/` com `$VAR` vazio no subshell, ou `/data/editions/...`)
 * para `C:/Program Files/Git/...`. O brevo-dispatch ainda resolvia contra
 * `process.cwd()` em vez da raiz do repo.
 *
 * Regras:
 *  1. Vazio/só espaços → erro (nunca resolve para a raiz do repo em silêncio).
 *  2. Path dentro da instalação PADRÃO do Git for Windows
 *     (`.../Program Files[ (x86)]/Git/...`) → erro explícito com dica sobre a
 *     conversão MSYS — resolver isso em silêncio publicaria contra o
 *     diretório errado. Instalações não-padrão (per-user, scoop) não são
 *     detectadas; a regra 3 ainda pega o caso `/` → raiz.
 *  3. Resultado que é a raiz do filesystem (`/`, `C:\`) → erro (é `$VAR/`
 *     com `$VAR` vazia, sem conversão MSYS ou com `MSYS_NO_PATHCONV=1`).
 *  4. No win32, path estilo MSYS `/c/Users/...` → `C:/Users/...` (só chega
 *     ao Node assim com `MSYS_NO_PATHCONV=1`; sem isso o Git Bash converte).
 *  5. Relativo → `path.resolve(root, raw)` (raiz do repo, nunca o cwd).
 *  6. (#13179) Diretório resolvido que não existe, dentro de `{root}/data/`,
 *     com `data/` indisponível (link/junction pendente: Google Drive para
 *     desktop desmontado, Google Drive fechado) → erro que nomeia causa e ação,
 *     em vez do "02-reviewed.md não encontrado" que cada publisher daria
 *     depois. Diretório que de fato não existe (com `data/` saudável) segue
 *     sem erro aqui: cada publisher já trata.
 */

import { existsSync } from "node:fs";
import { win32, posix } from "node:path";
import { explainDataPathUnavailable } from "./data-dir-probe.mjs";

export class EditionDirArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditionDirArgError";
  }
}

export interface ResolveEditionDirArgOptions {
  /** Raiz do repo — base para paths relativos. */
  root: string;
  /** Injetável para teste; default `process.platform`. */
  platform?: NodeJS.Platform;
}

/** Assinatura de um path POSIX-absoluto convertido pelo MSYS para a instalação do Git. */
const MSYS_GIT_INSTALL_RE = /(^|[\\/])Program Files( \(x86\))?[\\/]Git([\\/]|$)/i;

/** `/c/Users/x` → `C:/Users/x` (forma MSYS/Cygwin de drive). */
const MSYS_DRIVE_RE = /^\/([a-zA-Z])(\/|$)/;

export function resolveEditionDirArg(raw: string | undefined | null, opts: ResolveEditionDirArgOptions): string {
  const platform = opts.platform ?? process.platform;
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new EditionDirArgError(
      "--edition-dir vazio — passe o diretório da edição (ex.: data/editions/2610/261002/). " +
        "Se veio de uma variável de shell, ela pode estar vazia no subshell.",
    );
  }

  if (MSYS_GIT_INSTALL_RE.test(trimmed)) {
    throw new EditionDirArgError(
      `--edition-dir "${trimmed}" aponta para a instalação do Git — sinal de conversão de path do ` +
        "Git Bash (MSYS) sobre um argumento POSIX-absoluto (ex.: '/' de uma variável vazia, ou " +
        "'/data/editions/...'). Passe o path relativo à raiz do repo (data/editions/AAMM/AAMMDD/) " +
        "ou absoluto Windows (C:/...), ou exporte MSYS_NO_PATHCONV=1.",
    );
  }

  let normalized = trimmed;
  if (platform === "win32") {
    const m = MSYS_DRIVE_RE.exec(normalized);
    if (m) normalized = `${m[1].toUpperCase()}:/${normalized.slice(m[0].length)}`;
  }

  // path.win32/posix explícito para o teste poder emular a outra plataforma;
  // em produção `platform === process.platform`, idêntico ao `path` default.
  const p = platform === "win32" ? win32 : posix;
  const abs = p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(opts.root, normalized);
  if (p.parse(abs).root === abs) {
    throw new EditionDirArgError(
      `--edition-dir "${trimmed}" resolve para a raiz do filesystem (${abs}) — provavelmente '$VAR/' ` +
        "com a variável vazia no subshell. Passe o diretório da edição (data/editions/AAMM/AAMMDD/).",
    );
  }
  // #13179: só na plataforma real (a emulação de outra plataforma no teste
  // produz path que o `fs` daqui não entende).
  if (platform === process.platform && !existsSync(abs)) {
    const why = explainDataPathUnavailable(opts.root, abs);
    if (why) throw new EditionDirArgError(`--edition-dir "${trimmed}": ${why}`);
  }
  return abs;
}

/** Variante sem exceção, para `main()`s no padrão `process.exitCode = N; return`. */
export function tryResolveEditionDirArg(
  raw: string | undefined | null,
  opts: ResolveEditionDirArgOptions,
): { ok: true; editionDir: string } | { ok: false; error: string } {
  try {
    return { ok: true, editionDir: resolveEditionDirArg(raw, opts) };
  } catch (e) {
    if (e instanceof EditionDirArgError) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * Variante de CLI: imprime o erro em stderr e encerra com `exitCode`
 * (default 1 — mesmo código do "--edition-dir ausente" dos publishers; o 2
 * já tem significado próprio em vários deles, ex.: Worker não configurado).
 */
export function resolveEditionDirArgOrExit(
  raw: string | undefined | null,
  opts: ResolveEditionDirArgOptions & { exitCode?: number },
): string {
  try {
    return resolveEditionDirArg(raw, opts);
  } catch (e) {
    if (e instanceof EditionDirArgError) {
      process.stderr.write(`ERRO: ${e.message}\n`);
      process.exit(opts.exitCode ?? 1);
    }
    throw e;
  }
}
