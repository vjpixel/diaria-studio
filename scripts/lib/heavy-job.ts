/**
 * Trabalho pesado com teto de memória (#16803). Usado por `scripts/run-heavy.ts`.
 *
 * No Linux o comando roda num scope próprio do systemd (fora do scope tmux da
 * sessão), com `MemoryMax` e sem swap: estourado o teto, morre o comando, não a
 * sessão do Claude. Um `flock` em `$XDG_RUNTIME_DIR` (nunca em `data/`, que é
 * sincronizada) deixa rodar um por vez na máquina.
 *
 * Armadilhas:
 * - A memória é conferida DEPOIS de pegar o lock (o processo se reexecuta sob
 *   `flock`), senão dois trabalhos medem a mesma sobra e sobem juntos.
 * - `DIARIA_HEAVY_JOB=1` marca "já estou dentro do teto": um run-heavy
 *   aninhado roda direto (tentar o lock de novo esperaria pelo próprio pai).
 * - O `sh` do scope fica sem o `choom` de propósito: só o comando vira primeiro
 *   candidato do OOM killer, e o `sh` sobrevive para imprimir o pico.
 */

export const DEFAULT_MAX = "10G";
/** Sobra exigida além do teto para iniciar. */
export const HEADROOM_BYTES = 2 * 1024 ** 3;
export const WAIT_LIMIT_MS = 15 * 60_000;
export const POLL_MS = 30_000;
export const LOCK_FILE = "diaria-heavy.lock";
export const JOB_ENV = "DIARIA_HEAVY_JOB";

export const EXIT_USAGE = 2;
/** Falta ferramenta ou leitura de que o teto depende: nada é iniciado. */
export const EXIT_UNAVAILABLE = 69;
/** Lock ocupado ou memória insuficiente até o fim da espera: nada é iniciado. */
export const EXIT_NO_CAPACITY = 75;
export const EXIT_OOM = 137;

const SIZE_UNITS: Record<string, number> = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `10G`, `300M` ou bytes, com os sufixos binários do systemd. `null` se inválido ou zero. */
export function parseSize(text: string): number | null {
  const m = /^(\d+)([KMGT]?)$/.exec(text);
  if (!m) return null;
  const bytes = Number(m[1]) * SIZE_UNITS[m[2]];
  return bytes > 0 ? bytes : null;
}

/** `MemAvailable` de `/proc/meminfo`, em bytes; `null` se a linha não estiver lá. */
export function parseMemAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

export interface HeavyArgs {
  max: string;
  maxBytes: number;
  command: string[];
  /** Interno: prazo (epoch ms) de quem já está sob o `flock`. */
  lockedDeadline: number | null;
}

/** `[--max 10G] -- <comando>`. Devolve a mensagem de erro em string. */
export function parseHeavyArgs(argv: readonly string[]): HeavyArgs | string {
  const sep = argv.indexOf("--");
  if (sep === -1) return "falta `--` antes do comando";
  let max = DEFAULT_MAX;
  let lockedDeadline: number | null = null;
  for (let i = 0; i < sep; i++) {
    if (argv[i] === "--max" && i + 1 < sep) max = argv[++i];
    else if (argv[i] === "--locked" && i + 1 < sep) lockedDeadline = Number(argv[++i]);
    else return `argumento desconhecido antes de \`--\`: ${argv[i]}`;
  }
  const command = argv.slice(sep + 1);
  if (command.length === 0) return "comando vazio depois de `--`";
  const maxBytes = parseSize(max);
  if (maxBytes === null) return `--max inválido: ${max} (ex.: 10G, 300M)`;
  return { max, maxBytes, command, lockedDeadline };
}

/** Roda dentro do scope: executa o comando, imprime o pico e troca o código por 137 se houve OOM. */
export const SCOPE_SCRIPT = [
  'choom -n 500 -- "$@"; rc=$?',
  "cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)",
  'peak=$(cat "$cg/memory.peak" 2>/dev/null)',
  'echo "run-heavy: pico de memoria ${peak:-indisponivel} bytes" >&2',
  `kills=$(sed -n 's/^oom_kill //p' "$cg/memory.events" 2>/dev/null)`,
  `if [ "\${kills:-0}" -gt 0 ]; then echo "run-heavy: teto de memoria atingido (oom_kill $kills)" >&2; exit ${EXIT_OOM}; fi`,
  "exit $rc",
].join("\n");

export function buildSystemdRunArgs(max: string, command: readonly string[]): string[] {
  return [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "-p",
    `MemoryMax=${max}`,
    "-p",
    "MemorySwapMax=0",
    "-p",
    "OOMPolicy=continue",
    "--",
    "sh",
    "-c",
    SCOPE_SCRIPT,
    "sh",
    ...command,
  ];
}

export interface SpawnOutcome {
  status: number | null;
  signal?: string | null;
  error?: Error;
}

/** Código de saída no padrão do shell (sinal vira 128+n; SIGKILL = 137). */
export function exitCodeOf(r: SpawnOutcome, signals: Record<string, number | undefined>): number {
  if (r.error) return EXIT_UNAVAILABLE;
  if (r.status !== null) return r.status;
  return 128 + (signals[r.signal ?? ""] ?? 0);
}

export interface HeavyDeps {
  platform: string;
  env: Record<string, string | undefined>;
  /** Como reinvocar este CLI (node + flags + script). */
  selfCommand: string[];
  signals: Record<string, number | undefined>;
  readMeminfo: () => string;
  hasCommand: (name: string) => boolean;
  run: (command: string, args: string[], env: Record<string, string | undefined>) => SpawnOutcome;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export async function runHeavy(argv: readonly string[], deps: HeavyDeps): Promise<number> {
  const log = (line: string) => deps.log(`run-heavy: ${line}`);
  const args = parseHeavyArgs(argv);
  if (typeof args === "string") {
    log(`${args}\nuso: npx tsx scripts/run-heavy.ts [--max ${DEFAULT_MAX}] -- <comando>`);
    return EXIT_USAGE;
  }
  const exec = (command: string, rest: string[], env = deps.env) => {
    const r = deps.run(command, rest, env);
    if (r.error) log(`não foi possível iniciar ${command}: ${r.error.message}`);
    return exitCodeOf(r, deps.signals);
  };
  const [head, ...tail] = args.command;

  if (deps.platform !== "linux") {
    log("fora do Linux não há teto de memória; comando rodado direto");
    return exec(head, tail);
  }
  if (deps.env[JOB_ENV] === "1") return exec(head, tail);

  const missing = ["systemd-run", "flock", "choom"].filter((c) => !deps.hasCommand(c));
  if (missing.length > 0) {
    log(`sem ${missing.join(", ")} no PATH: não há como aplicar o teto, comando NÃO iniciado`);
    return EXIT_UNAVAILABLE;
  }
  const runtimeDir = deps.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    log("XDG_RUNTIME_DIR não definido (sem sessão de usuário do systemd): comando NÃO iniciado");
    return EXIT_UNAVAILABLE;
  }

  if (args.lockedDeadline === null) {
    const deadline = deps.now() + WAIT_LIMIT_MS;
    const code = exec("flock", [
      "-w",
      String(WAIT_LIMIT_MS / 1000),
      "-E",
      String(EXIT_NO_CAPACITY),
      `${runtimeDir}/${LOCK_FILE}`,
      ...deps.selfCommand,
      "--locked",
      String(deadline),
      "--max",
      args.max,
      "--",
      ...args.command,
    ]);
    if (code === EXIT_NO_CAPACITY) log("saiu com 75: outro trabalho pesado ou falta de memória durante toda a espera");
    return code;
  }

  const need = args.maxBytes + HEADROOM_BYTES;
  const gib = (n: number) => (n / 1024 ** 3).toFixed(1);
  for (let warned = false; ; warned = true) {
    let available: number | null = null;
    try {
      available = parseMemAvailable(deps.readMeminfo());
    } catch (err) {
      log(`falha ao ler /proc/meminfo: ${(err as Error).message}`);
    }
    if (available === null) {
      log("MemAvailable não medido: comando NÃO iniciado");
      return EXIT_UNAVAILABLE;
    }
    if (available >= need) break;
    if (deps.now() >= args.lockedDeadline) {
      log(`memória livre ${gib(available)} GiB abaixo de ${gib(need)} GiB até o fim da espera: comando NÃO iniciado`);
      return EXIT_NO_CAPACITY;
    }
    if (!warned) log(`memória livre ${gib(available)} GiB abaixo de ${gib(need)} GiB; esperando`);
    await deps.sleep(Math.max(1, Math.min(POLL_MS, args.lockedDeadline - deps.now())));
  }

  const code = exec("systemd-run", buildSystemdRunArgs(args.max, args.command), { ...deps.env, [JOB_ENV]: "1" });
  if (code === EXIT_OOM) log(`comando morto (137): provável estouro do teto de ${args.max}`);
  return code;
}
