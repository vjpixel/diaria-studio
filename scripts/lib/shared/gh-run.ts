/**
 * scripts/lib/shared/gh-run.ts (#3783 — movido de scripts/studio-ui/ por #5899)
 *
 * Wrapper único sobre `spawnSync("gh", ...)` usado por `studio-issues.ts`.
 * Extraído originalmente do módulo que disparava a onda paralela do Studio
 * (#3773 introduziu `spawnGhSync` com `timeout` ali, corrigindo um
 * `spawnSync` sem teto que pendurava o event loop indefinidamente se `gh`
 * travasse — token expirado, API do GitHub lenta/rate-limited) porque
 * `studio-issues.ts` tinha exatamente o mesmo gap em `defaultGhRun`, nunca
 * migrado pro fix (#3783). O módulo de origem foi removido no #3985/#3720
 * (mecanismo de disparo de onda descontinuado) — este wrapper sobreviveu
 * porque `studio-issues.ts` continua consumindo ele.
 *
 * A duplicação era pior no lado de `studio-issues.ts`: `defaultGhRun`
 * alimenta `fetchTriageData`, chamada por `GET /api/issues` — rota de USO
 * NORMAL do Studio (Triagem). Um `gh auth` expirado ou GitHub degradado
 * enquanto o editor navega o Studio travava `spawnSync` (bloqueante) sem
 * teto, e como o studio-server é um único processo Node, qualquer outra rota
 * HTTP concorrente (chat drawer, autosave do painel de revisão) travava junto
 * — viola CLAUDE.md #738 ("Stall silencioso > 60s é inaceitável").
 *
 * `bin`/`timeoutMs` são parametrizados (produção sempre usa `"gh"` +
 * `GH_SPAWN_TIMEOUT_MS`) só pra permitir testar com um binário genuinamente
 * lento (`process.execPath` com um `setTimeout` maior que o timeout dado) e
 * um timeout curto — provando que `spawnSync` mata o processo pendurado em
 * vez de bloquear o event loop indefinidamente, sem precisar de `gh`
 * instalado nem esperar os 10s reais de produção.
 */
import { spawnSync } from "node:child_process";

export interface GhSpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** `error.code` do spawn quando o processo não rodou até o fim
   * (`"ENOBUFS"`, `"ETIMEDOUT"`, `"ENOENT"`). Ausente em execução normal. */
  errorCode?: string;
}

/** Teto de tempo pra cada `spawnSync("gh", ...)` — ver doc-comment do módulo.
 * 10s é generoso pra latência normal do `gh` mas BOUNDED em vez de
 * indefinido. Quando `spawnSync` estoura o timeout, `result.status` vem
 * `null` (processo morto via SIGTERM) — os callers já tratam `status !== 0`
 * como falha, então isso nunca vira sucesso silencioso. */
export const GH_SPAWN_TIMEOUT_MS = 10_000;

/** #16210 — teto de stdout/stderr por chamada. O padrão do Node é 1 MiB, e
 * `gh issue list` com `body`/`comments` do backlog aberto já passa disso: o
 * processo era morto com `ENOBUFS`, com stderr vazio, e a falha parecia
 * timeout. Vale também para os `spawnSync("gh", ...)` diretos que listam em
 * lote. */
export const GH_SPAWN_MAX_BUFFER = 64 * 1024 * 1024;

export function spawnGhSync(
  args: string[],
  cwd: string,
  timeoutMs: number = GH_SPAWN_TIMEOUT_MS,
  bin: string = "gh",
  input?: string,
  maxBuffer: number = GH_SPAWN_MAX_BUFFER,
): GhSpawnResult {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    input,
    timeout: timeoutMs,
    maxBuffer,
    // #13559: o alerta do waiter destacado de publish-edition-site-page passa
    // por aqui; sem console herdável, cada gh abriria uma janela no Windows.
    windowsHide: true,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  // #16210: estouro do buffer deixa stdout truncado. Nunca sucesso (mesmo que
  // o processo tenha saído antes do kill), e o motivo vai no stderr para os
  // callers que só logam ele.
  if (errorCode === "ENOBUFS") {
    const note = `ENOBUFS: saída acima do maxBuffer de ${maxBuffer} bytes (não é timeout)`;
    return { status: null, stdout, stderr: stderr ? `${note}\n${stderr}` : note, errorCode };
  }
  return { status: result.status, stdout, stderr, ...(errorCode ? { errorCode } : {}) };
}

/** #17019 — teto de uma leitura paginada ou em lote: ela faz várias requisições
 * e, com a rede lenta, passa fácil dos 10 s de uma chamada simples. */
export const GH_PAGINATED_TIMEOUT_MS = 60_000;

/** O `gh` não respondeu (morto pelo teto ou por sinal). Aceita o resultado do
 * `spawnGhSync` (`errorCode`) e o do `spawnSync` cru (`error.code`). `ENOBUFS`
 * e `ENOENT` ficam fora: repetir não muda nada. */
export function isGhNoResponse(r: { status: number | null; errorCode?: string; error?: Error }): boolean {
  if (r.status !== null) return false;
  const code = r.errorCode ?? (r.error as NodeJS.ErrnoException | undefined)?.code;
  return code !== "ENOBUFS" && code !== "ENOENT";
}

/** Nova tentativa quando o `gh` não responde. Só para LEITURA: repetir uma
 * escrita que estourou o teto pode publicar duas vezes. `failure` é a frase de
 * timeout quando a última tentativa também não respondeu. */
export function readGhRetryingTimeout<R extends { status: number | null; errorCode?: string; error?: Error }>(
  read: (timeoutMs: number) => R,
  timeoutMs: number = GH_PAGINATED_TIMEOUT_MS,
  attempts: number = 2,
): { result: R; failure?: string } {
  let result = read(timeoutMs);
  let done = 1;
  for (; done < attempts && isGhNoResponse(result); done++) result = read(timeoutMs);
  if (!isGhNoResponse(result)) return { result };
  return { result, failure: `timeout após ${timeoutMs / 1000} s (${done} tentativa(s))` };
}
