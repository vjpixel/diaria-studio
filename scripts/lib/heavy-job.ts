/**
 * Trabalho pesado com teto de memória (#16803). Usado por `scripts/run-heavy.ts`.
 *
 * No Linux o comando roda num scope próprio do systemd (fora do scope tmux da
 * sessão), com `MemoryMax` e sem swap: estourado o teto, morre o comando, não a
 * sessão do Claude. Quem roda dentro do scope é o `sh` de `buildScopeScript`:
 * confere que o teto foi mesmo aplicado, pega o `flock`, mede a memória livre
 * e só então inicia o comando.
 *
 * Armadilhas:
 * - O lock é um fd aberto por esse `sh` e herdado pelo comando: fica preso
 *   enquanto o trabalho viver, mesmo que o processo de cima morra. O arquivo
 *   mora em `$XDG_RUNTIME_DIR` (nunca em `data/`, que é sincronizada).
 * - Sem `--expand-environment=no` o systemd-run expande `${X}` e `$$` nos
 *   argumentos, inclusive nos do próprio script do scope.
 * - `DIARIA_HEAVY_JOB=1` só vale dentro de um `diaria-heavy-*.scope` com teto
 *   finito; solto no ambiente, o caminho normal segue.
 */

export const DEFAULT_MAX = "10G";
/** Sobra exigida além do teto para iniciar. */
export const HEADROOM_BYTES = 2 * 1024 ** 3;
export const WAIT_LIMIT_S = 15 * 60;
export const POLL_S = 30;
export const LOCK_FILE = "diaria-heavy.lock";
export const JOB_ENV = "DIARIA_HEAVY_JOB";

export const EXIT_USAGE = 2;
/** Falta ferramenta ou leitura de que o teto depende: nada é iniciado. */
export const EXIT_UNAVAILABLE = 69;
/** Lock ocupado ou memória insuficiente até o fim da espera: nada é iniciado. */
export const EXIT_NO_CAPACITY = 75;
export const EXIT_NOT_FOUND = 127;
export const EXIT_OOM = 137;

const SIZE_UNITS: Record<string, number> = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `10G`, `300M` ou bytes, com os sufixos binários do systemd. `null` se inválido ou zero. */
export function parseSize(text: string): number | null {
  const m = /^(\d+)([KMGT]?)$/.exec(text);
  if (!m) return null;
  const bytes = Number(m[1]) * SIZE_UNITS[m[2]];
  return bytes > 0 ? bytes : null;
}

/** Campo de `/proc/meminfo` (`MemTotal`, `MemAvailable`), em bytes; `null` se a linha não estiver lá. */
export function parseMeminfo(meminfo: string, field: string): number | null {
  const m = new RegExp(`^${field}:\\s+(\\d+)\\s+kB\\s*$`, "m").exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

export interface HeavyArgs {
  max: string;
  maxBytes: number;
  command: string[];
}

/** `[--max 10G] -- <comando>`. Devolve a mensagem de erro em string. */
export function parseHeavyArgs(argv: readonly string[]): HeavyArgs | string {
  const sep = argv.indexOf("--");
  if (sep === -1) return "falta `--` antes do comando";
  let max = DEFAULT_MAX;
  for (let i = 0; i < sep; i++) {
    if (argv[i] === "--max" && i + 1 < sep) max = argv[++i];
    else return `argumento desconhecido antes de \`--\`: ${argv[i]}`;
  }
  const command = argv.slice(sep + 1);
  if (command.length === 0) return "comando vazio depois de `--`";
  const maxBytes = parseSize(max);
  if (maxBytes === null) return `--max inválido: ${max} (ex.: 10G, 300M)`;
  return { max, maxBytes, command };
}

/**
 * Script `sh` que roda dentro do scope. Parâmetros posicionais: marca (arquivo
 * de estágio: `scope` = o systemd-run funcionou, `run` = o comando iniciou),
 * lock, espera em segundos, memória exigida em kB, pid de quem chamou, comando.
 * `paths` existe para os testes trocarem cgroup, meminfo e o intervalo.
 */
export function buildScopeScript(
  paths: { cgroup?: string; meminfo?: string; poll?: number } = {},
): string {
  const {
    cgroup = "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)",
    meminfo = "/proc/meminfo",
    poll = POLL_S,
  } = paths;
  return `mark=$1; lock=$2; wait=$3; need=$4; parent=$5; shift 5
say() { echo "run-heavy: $*" >&2; }
stage() { echo "$1" >>"$mark" || { say "nao gravei a marca de estagio $mark: comando NAO iniciado"; exit ${EXIT_UNAVAILABLE}; }; }
stage scope
cg=${cgroup}
for f in memory.max memory.swap.max; do
  v=$(cat "$cg/$f" 2>/dev/null)
  case "$v" in
    ''|max) say "teto nao aplicado ($f=\${v:-ausente} em $cg; controlador memory delegado ao usuario?): comando NAO iniciado"; exit ${EXIT_UNAVAILABLE};;
  esac
done
command -v "$1" >/dev/null 2>&1 || { say "comando nao encontrado: $1"; exit ${EXIT_NOT_FOUND}; }
end=$(( $(date +%s) + wait ))
true >>"$lock" || { say "nao abri o lock $lock: comando NAO iniciado"; exit ${EXIT_UNAVAILABLE}; }
exec 9>>"$lock"
flock -n -E ${EXIT_NO_CAPACITY} 9; rc=$?
if [ "$rc" -eq ${EXIT_NO_CAPACITY} ]; then
  say "lock ocupado por outro trabalho pesado; esperando ate \${wait}s"
  flock -w "$wait" -E ${EXIT_NO_CAPACITY} 9; rc=$?
fi
case "$rc" in
  0) ;;
  ${EXIT_NO_CAPACITY}) say "lock ocupado durante toda a espera: comando NAO iniciado"; exit ${EXIT_NO_CAPACITY};;
  *) say "flock falhou (codigo $rc): comando NAO iniciado"; exit ${EXIT_UNAVAILABLE};;
esac
warned=
while :; do
  kill -0 "$parent" 2>/dev/null || { say "quem chamou saiu: comando NAO iniciado"; exit ${EXIT_NO_CAPACITY}; }
  avail=$(sed -n 's/^MemAvailable: *\\([0-9][0-9]*\\) kB.*/\\1/p' '${meminfo}')
  [ -n "$avail" ] || { say "MemAvailable nao medido: comando NAO iniciado"; exit ${EXIT_UNAVAILABLE}; }
  [ "$avail" -ge "$need" ] && break
  [ "$(date +%s)" -lt "$end" ] || { say "memoria livre $avail kB abaixo de $need kB ate o fim da espera: comando NAO iniciado"; exit ${EXIT_NO_CAPACITY}; }
  [ -n "$warned" ] || say "memoria livre $avail kB abaixo de $need kB; esperando"
  warned=1
  sleep ${poll}
done
stage run
choom -n 500 -- "$@"; rc=$?
peak=$(cat "$cg/memory.peak" 2>/dev/null)
say "pico de memoria \${peak:-indisponivel} bytes (inclui page cache)"
ev() { sed -n "s/^$1 //p" "$cg/memory.events" 2>/dev/null; }
kills=$(ev oom_kill)
if [ "\${kills:-0}" -gt 0 ]; then
  # So \`oom\`: \`max\` tambem sobe quando o cgroup so devolve page cache.
  hit=$(ev oom)
  if [ "\${hit:-0}" -gt 0 ]; then
    say "teto de memoria atingido (oom_kill $kills)"
  else
    say "oom_kill $kills sem o cgroup bater no teto: faltou memoria na maquina (OOM global)"
  fi
  exit ${EXIT_OOM}
fi
exit $rc`;
}

export interface ScopeSpec {
  unit: string;
  max: string;
  mark: string;
  lock: string;
  needKb: number;
  parentPid: number;
  command: readonly string[];
}

export function buildSystemdRunArgs(spec: ScopeSpec): string[] {
  return [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    `--unit=${spec.unit}`,
    "-p",
    `MemoryMax=${spec.max}`,
    "-p",
    "MemorySwapMax=0",
    "-p",
    "OOMPolicy=continue",
    "--",
    "sh",
    "-c",
    buildScopeScript(),
    "sh",
    spec.mark,
    spec.lock,
    String(WAIT_LIMIT_S),
    String(spec.needKb),
    String(spec.parentPid),
    ...spec.command,
  ];
}

export interface SpawnOutcome {
  status: number | null;
  signal?: string | null;
  error?: Error & { code?: string };
}

/** Código de saída no padrão do shell (sinal vira 128+n; SIGKILL = 137; comando ausente = 127). */
export function exitCodeOf(r: SpawnOutcome, signals: Record<string, number | undefined>): number {
  if (r.error) return r.error.code === "ENOENT" ? EXIT_NOT_FOUND : EXIT_UNAVAILABLE;
  if (r.status !== null) return r.status;
  return 128 + (signals[r.signal ?? ""] ?? 0);
}

export interface HeavyChild {
  done: Promise<SpawnOutcome>;
  kill: () => void;
}

export interface HeavyDeps {
  platform: string;
  env: Record<string, string | undefined>;
  pid: number;
  signals: Record<string, number | undefined>;
  readFile: (path: string) => string;
  removeFile: (path: string) => void;
  /** Lança se não der para perguntar (ex.: sem `sh`). */
  hasCommand: (name: string) => boolean;
  run: (command: string, args: string[], env: Record<string, string | undefined>) => HeavyChild;
  /** Instala o tratador de SIGTERM/SIGINT/SIGHUP; devolve quem o remove. */
  onSignal: (handler: (signal: string) => void) => () => void;
  now: () => number;
  log: (line: string) => void;
}

/** Este processo está num scope do run-heavy com `memory.max` numérico. */
function hasMemoryCeiling(deps: HeavyDeps): boolean {
  try {
    const path = /^0::(.*)$/m.exec(deps.readFile("/proc/self/cgroup"))?.[1];
    if (path === undefined || !/\/diaria-heavy-[^/]*\.scope$/.test(path)) return false;
    return /^\d+\s*$/.test(deps.readFile(`/sys/fs/cgroup${path}/memory.max`));
  } catch {
    return false; // sem leitura não há prova de teto: segue o caminho normal
  }
}

export async function runHeavy(argv: readonly string[], deps: HeavyDeps): Promise<number> {
  const log = (line: string) => deps.log(`run-heavy: ${line}`);
  const args = parseHeavyArgs(argv);
  if (typeof args === "string") {
    log(`${args}\nuso: npx tsx scripts/run-heavy.ts [--max ${DEFAULT_MAX}] -- <comando>`);
    return EXIT_USAGE;
  }
  const direct = async () => {
    const [head, ...tail] = args.command;
    const r = await deps.run(head, tail, deps.env).done;
    if (r.error) log(`não foi possível iniciar ${head}: ${r.error.message}`);
    return exitCodeOf(r, deps.signals);
  };

  if (deps.platform !== "linux") {
    log("fora do Linux não há teto de memória; comando rodado direto");
    return direct();
  }
  if (deps.env[JOB_ENV] === "1") {
    if (hasMemoryCeiling(deps)) return direct();
    log(`${JOB_ENV}=1 fora de um scope do run-heavy com teto: ignorado`);
  }

  try {
    const missing = ["systemd-run", "systemctl", "flock", "choom"].filter((c) => !deps.hasCommand(c));
    if (missing.length > 0) {
      log(`sem ${missing.join(", ")} no PATH: não há como aplicar o teto, comando NÃO iniciado`);
      return EXIT_UNAVAILABLE;
    }
  } catch (err) {
    log(`não consegui conferir as ferramentas (${(err as Error).message}): comando NÃO iniciado`);
    return EXIT_UNAVAILABLE;
  }
  const runtimeDir = deps.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    log("XDG_RUNTIME_DIR não definido (sem sessão de usuário do systemd): comando NÃO iniciado");
    return EXIT_UNAVAILABLE;
  }
  let total: number | null = null;
  try {
    total = parseMeminfo(deps.readFile("/proc/meminfo"), "MemTotal");
  } catch (err) {
    log(`falha ao ler /proc/meminfo: ${(err as Error).message}`);
  }
  if (total === null) {
    log("MemTotal não medido: comando NÃO iniciado");
    return EXIT_UNAVAILABLE;
  }
  const need = args.maxBytes + HEADROOM_BYTES;
  if (need > total) {
    log(`--max ${args.max} + 2 GB não cabe na memória total da máquina: comando NÃO iniciado`);
    return EXIT_USAGE;
  }

  const id = `diaria-heavy-${deps.pid}-${deps.now()}`;
  const unit = `${id}.scope`;
  const mark = `${runtimeDir}/${id}.mark`;
  const env = { ...deps.env, [JOB_ENV]: "1" };

  let interrupted: string | null = null;
  let stopping = null as Promise<SpawnOutcome> | null; // `as`: atribuída só no callback
  let child: HeavyChild | null = null;
  const off = deps.onSignal((signal) => {
    if (interrupted !== null) return;
    interrupted = signal;
    // Os dois: o filho (scope ainda não criado) e o scope inteiro (espera ou modelo).
    child?.kill();
    stopping = deps.run("systemctl", ["--user", "kill", "--signal=SIGKILL", unit], deps.env).done;
  });
  try {
    child = deps.run(
      "systemd-run",
      buildSystemdRunArgs({
        unit,
        max: args.max,
        mark,
        lock: `${runtimeDir}/${LOCK_FILE}`,
        needKb: Math.ceil(need / 1024),
        parentPid: deps.pid,
        command: args.command,
      }),
      env,
    );
    const outcome = await child.done;
    if (interrupted !== null) {
      let ended = stopping !== null && (await stopping).status === 0;
      if (!ended) {
        // O kill também falha quando o scope nem chegou a existir: 3 = inativo, 4 = desconhecido.
        const active = await deps.run("systemctl", ["--user", "is-active", "--quiet", unit], deps.env).done;
        ended = active.status === 3 || active.status === 4;
      }
      log(
        ended
          ? `interrompido por ${interrupted}: scope ${unit} encerrado`
          : `interrompido por ${interrupted}: não confirmei o fim do scope ${unit}; o trabalho pode ainda estar ` +
              `rodando (conferir com \`systemctl --user status ${unit}\`)`,
      );
      return 128 + (deps.signals[interrupted] ?? 0);
    }
    let started: string | null = "";
    try {
      started = deps.readFile(mark);
    } catch (err) {
      // Só a ausência prova que o script não rodou; outro erro não prova nada.
      if ((err as { code?: string }).code !== "ENOENT") {
        log(`não li a marca de estágio ${mark}: ${(err as Error).message}`);
        started = null;
      }
    }
    if (started !== null && !started.startsWith("scope")) {
      const why = outcome.error?.message ?? `código ${outcome.status ?? outcome.signal}`;
      log(`o systemd-run (ou o script do scope) falhou antes do comando (${why}; ver a mensagem acima): comando NÃO iniciado`);
      return EXIT_UNAVAILABLE;
    }
    return exitCodeOf(outcome, deps.signals);
  } finally {
    off();
    try {
      deps.removeFile(mark);
    } catch (err) {
      log(`não apaguei a marca ${mark}: ${(err as Error).message}`);
    }
  }
}
