/**
 * scripts/lib/claude-cli-subprocess.ts (#7981, Camada 3 da #7972 — Fase 7)
 *
 * Wrapper único e testável pra QUALQUER subprocesso `claude --print` que
 * `distill-prompt-corrections.ts` precisar spawnar (crítica holística via
 * `social-critic.md`). Restrição de design NÃO-NEGOCIÁVEL da issue #7981:
 * reusar o MESMO mecanismo de filtragem de ambiente de
 * `scripts/edicao-agendada/run-scheduled-edicao.ts` — nunca reimplementar, nunca
 * abrir uma 2ª cópia da lista de vars que degradaria em silêncio se a
 * original crescesse (#5608/#6714, ver docstring de `CLAUDE_CLI_STRIPPED_ENV_VARS`
 * pro histórico completo do porquê de cada var).
 *
 * `claudeCliEnv` é importado, não reimplementado — este arquivo SEMPRE
 * filtra o ambiente antes de montar o subprocesso, mesmo que o chamador
 * já tenha passado um `env` "limpo" (defesa em profundidade: filtrar 2x é
 * barato, esquecer de filtrar 1x é o incidente #6714).
 *
 * Mesmo padrão de injeção de `execFn`/`resolveClaudeBinFn` de
 * `run-scheduled-edicao.ts`/`edition-stage-runner.ts` — testável sem
 * depender de um binário `claude` real existir no CI.
 */

import { execFileSync } from "node:child_process";
import { resolveClaudeBin } from "./resolve-claude-bin.ts";
import { claudeCliEnv } from "../edicao-agendada/run-scheduled-edicao.ts";

/**
 * Exceção estruturada lançada por `callClaudeCli` quando o subprocesso
 * `claude --print` sai com erro. `execFileSync` já captura `status`/
 * `stdout`/`stderr` no objeto de erro que joga (`Command failed: …`),
 * mas o `catch` de quem chama `callClaudeCli` (ex:
 * `run-agent-eval-for-pr.ts::main`) imprimia só `error.message` — que é
 * `Command failed: <cmd + argv inteiro>`, ecoando ~30KB de prompt e
 * deixando o `error.stderr` (onde está a causa real) invisível (#8405).
 *
 * Esta classe preserva o `stderr`/`stdout`/`status` como campos
 * programáticos (quem quiser tratar o erro pode lê-los) e monta uma
 * mensagem legível que NUNCA ecoa o prompt inteiro — o resumo do
 * comando substitui o argv por `<prompt N chars>`.
 *
 * `maxTurnsExhausted`/`stopReason`/`subtype` (#8405, achado do diagnóstico ao
 * vivo no `300`, refinado no review da PR #8942): o `claude --print
 * --no-session-persistence` pode sair com `status 1` mesmo tendo rodado uma
 * iteração real até o fim — quando o `--max-turns` esgota, o envelope JSON
 * do SDK carrega `subtype: "error_max_turns"` (sinal terminal dedicado,
 * primário) e/ou o modelo fica preso em `stop_reason: "tool_use"` (nunca
 * chegou a `end_turn` — sinal de fallback, pro caso do `subtype` não vir ou
 * mudar de nome numa versão futura do CLI). Em ambos os casos o `stderr`
 * fica **vazio** (não é um crash — o subprocesso funcionou, só não terminou
 * a tempo). Sem distinguir esse caso, a mensagem de erro (e quem a lê) trata
 * "max-turns esgotado com resposta JSON válida" como o mesmo "erro
 * inesperado" genérico de um crash de verdade — o que motivou a 2ª metade da
 * issue #8405 depois que o item 1 (visibilidade do stderr) já tinha
 * resolvido a 1ª. Detecção puramente por `status`+`stdout` parseável —
 * nunca por `stderr` (que aqui vem vazio).
 */
export class ClaudeCliError extends Error {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly command: string;
  readonly maxTurnsExhausted: boolean;
  readonly stopReason: string | null;
  readonly subtype: string | null;
  /** `true` quando o subprocesso foi morto pelo `timeoutMs` (#11005). */
  readonly timedOut: boolean;
  /** Sinal que matou o filho (`SIGKILL`, `SIGTERM`...), quando houve (#12456). */
  readonly signal: string | null;
  /** `code` do erro de spawn (`ENAMETOOLONG`, `E2BIG`, `ENOENT`...), quando houve (#12456). */
  readonly errorCode: string | null;

  constructor(
    message: string,
    opts: {
      status: number | null;
      stdout: string;
      stderr: string;
      command: string;
      maxTurnsExhausted?: boolean;
      stopReason?: string | null;
      subtype?: string | null;
      timedOut?: boolean;
      signal?: string | null;
      errorCode?: string | null;
    },
  ) {
    super(message);
    this.name = "ClaudeCliError";
    this.status = opts.status;
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
    this.command = opts.command;
    this.maxTurnsExhausted = opts.maxTurnsExhausted ?? false;
    this.stopReason = opts.stopReason ?? null;
    this.subtype = opts.subtype ?? null;
    this.timedOut = opts.timedOut ?? false;
    this.signal = opts.signal ?? null;
    this.errorCode = opts.errorCode ?? null;
    Object.setPrototypeOf(this, ClaudeCliError.prototype);
  }
}

/** Campos best-effort extraídos do envelope JSON de `claude --print --output-format json` (#8405). */
interface ParsedCliEnvelope {
  stopReason: string | null;
  subtype: string | null;
}

/**
 * Tenta extrair `stop_reason`/`subtype` do stdout do `claude --print
 * --output-format json`. Retorna campos `null` sempre que o stdout não for
 * um JSON parseável ou não tiver o campo — nunca lança, nunca fabrica um
 * valor (#8405: distinguir "max-turns esgotado" de "crash de verdade" exige
 * saber quando NÃO dá pra saber).
 */
function tryParseCliEnvelope(stdout: string): ParsedCliEnvelope {
  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    return {
      stopReason: typeof parsed.stop_reason === "string" ? parsed.stop_reason : null,
      subtype: typeof parsed.subtype === "string" ? parsed.subtype : null,
    };
  } catch {
    return { stopReason: null, subtype: null };
  }
}

/**
 * Mensagem legível pro caso "max-turns esgotado" — helper único (#8942
 * review, P3) pra evitar a frase divergir entre `claude-cli-subprocess.ts`,
 * `prompt-regression-eval.ts` e `run-agent-eval-for-pr.ts`.
 */
export function formatMaxTurnsExhaustedMessage(opts: { maxTurns: number; status: number | null; subtype: string | null; stopReason: string | null }): string {
  const signal = opts.subtype ? `subtype=${opts.subtype}` : `stop_reason=${opts.stopReason}`;
  return `claude CLI esgotou --max-turns ${opts.maxTurns} sem concluir (${signal}, exit ${opts.status}) — não é um crash do processo, é o teto de turnos atingido em pleno tool_use; considere aumentar maxTurns.`;
}

/**
 * Trunca um texto pro exibição, mantendo o inteiro disponível no campo
 * `.stderr`/`.stdout` do erro (#8405). Exportado pra `prompt-regression-eval.ts`
 * e `run-agent-eval-for-pr.ts` usarem a MESMA regra de truncamento — duplicar
 * a lógica em cada `catch` que imprimisse stderr seria o caminho pra
 * divergirem silenciosamente.
 */
export function preview(text: string, max = 1200): string {
  return text.length > max ? text.slice(0, max) + `\n… [${text.length - max} chars ocultos na mensagem — leia err.stderr para o inteiro]` : text;
}

/**
 * Causa da saída sem sucesso, para a mensagem do `ClaudeCliError` (#12456).
 * Antes, filho sem `status` virava só "status sinal", sem dizer qual sinal nem
 * o tamanho do prompt, que foi tudo o que a rodada 261108 viu no Windows.
 * Agora o sinal e o `code` do spawn aparecem quando existem, e o tamanho do
 * prompt sempre que não há `status`.
 */
export function describeExitCause(opts: { status: number | null; signal: string | null; errorCode: string | null; promptChars: number }): string {
  if (opts.status != null) return `status ${opts.status}`;
  const parts: string[] = [];
  if (opts.signal) parts.push(`morto pelo sinal ${opts.signal}`);
  if (opts.errorCode) parts.push(`code ${opts.errorCode}`);
  if (parts.length === 0) parts.push("sem status, sinal nem code");
  parts.push(`prompt de ${opts.promptChars} chars via stdin`);
  return parts.join(", ");
}

export interface ClaudeCliCallOptions {
  cwd: string;
  /** Env BRUTO (não-filtrado) do chamador — `claudeCliEnv()` roda por cima, sempre. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  maxTurns?: number;
  /** Nome do modelo pro `--model` do CLI (ex: "sonnet"). Sem isto, o CLI usa o default do ambiente — achado de review do #7981 (comment-analyzer, P2): a docstring de `holistic-critique.ts` afirmava "Sonnet, effort baixo" sem NENHUM flag garantindo isso; quem quiser a garantia agora passa este campo explicitamente (mesmo espírito do `model: sonnet` explícito exigido pro dispatch de subagentes ad-hoc, CLAUDE.md). */
  model?: string;
  /** Nome do effort pro `--effort` do CLI (ex: "low"). Mesmo racional do `model` acima (#8941 — nenhum pin de Sonnet sem effort explícito sobrevive no repo; a mesma disciplina vale pra chamadas via CLI subprocess). */
  effort?: string;
  /**
   * `"text"` (default, preserva o comportamento anterior a #8143 — resposta
   * crua, é o que `holistic-critique.ts` espera pra casar `VEREDITO:`/
   * `JUSTIFICATIVA:` via regex) ou `"json"` (#8143, eval de regressão de
   * prompt — `--output-format json` do CLI devolve usage/custo estruturado
   * junto da resposta, que `parseClaudeCliJsonResult`
   * (`prompt-regression-eval.ts`) parseia pra gravar custo MEDIDO, não
   * estimado, de cada replay). O retorno desta função continua sendo a
   * string crua nos dois casos — quem pede `"json"` faz o próprio
   * `JSON.parse`.
   */
  outputFormat?: "text" | "json";
  /**
   * Teto de tempo do subprocesso em ms (#11005). Sem isto, um `claude --print`
   * travado pendura quem chamou (ex.: task semanal headless). Estourou: o
   * processo é morto e `callClaudeCli` lança `ClaudeCliError` com `timedOut: true`.
   */
  timeoutMs?: number;
  /**
   * Ferramentas built-in disponíveis ao modelo (`--tools`, #11134). Ausente =
   * comportamento anterior (default do CLI). `[]` vira `--tools ""`: nenhuma
   * ferramenta — para prompt que carrega texto externo não confiável (ex.:
   * título de fonte na tradução da Stack), onde uma instrução embutida no dado
   * não pode virar Bash/Edit numa task headless.
   */
  tools?: readonly string[];
  /** `--strict-mcp-config` sem `--mcp-config` (#11134): nenhum servidor MCP carregado. */
  strictMcpConfig?: boolean;
  execFn?: typeof execFileSync;
  resolveClaudeBinFn?: typeof resolveClaudeBin;
}

const DEFAULT_MAX_TURNS = 20;

/**
 * 1 chamada single-turn a `claude --print`, ambiente SEMPRE filtrado por
 * `claudeCliEnv` (importado de `run-scheduled-edicao.ts`, nunca
 * reimplementado — a restrição não-negociável da #7981). Lança se o
 * processo sair com erro (`execFileSync` já faz isso nativamente) — sem
 * fallback silencioso pra string vazia.
 */
export function callClaudeCli(prompt: string, opts: ClaudeCliCallOptions): string {
  const execFn = opts.execFn ?? execFileSync;
  const resolveClaudeBinFn = opts.resolveClaudeBinFn ?? resolveClaudeBin;
  const rawEnv = opts.env ?? process.env;
  const filteredEnv = claudeCliEnv(rawEnv);
  const maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;

  const args = ["--print", "--permission-mode", "acceptEdits", "--max-turns", String(maxTurns), "--output-format", opts.outputFormat ?? "text", "--no-session-persistence"];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.tools) args.push("--tools", opts.tools.join(","));
  if (opts.strictMcpConfig) args.push("--strict-mcp-config");
  // #12456: o prompt vai pelo stdin, nunca no argv. No Windows a linha de
  // comando do CreateProcess tem teto de 32.767 caracteres, e o replay do eval
  // (#8144) passa de 34 KB: o filho morria sem status, stdout ou stderr. Com o
  // prompt fora do argv, o #9577 (prompt começando com `---` lido como flag)
  // também deixa de existir, e o `--` que o protegia saiu junto.

  const bin = resolveClaudeBinFn();
  const command = `${bin} ${args.join(" ")} <prompt ${prompt.length} chars> (stdin)`;
  try {
    return execFn(bin, args, {
      windowsHide: true,
      cwd: opts.cwd,
      encoding: "utf8",
      input: prompt,
      stdio: ["pipe", "pipe", "pipe"],
      env: filteredEnv,
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    });
  } catch (err) {
    // #8405: `execFileSync` joga um Error cujo `.message` é `Command failed: <cmd + argv inteiro>`
    // e que carrega `status`/`stdout`/`stderr` — o stdout/stderr é onde está a causa real
    // (ex: `--max-turns` esgotado, `maxBuffer` estourado, cwd sem permissão). Reencapsulamos
    // como ClaudeCliError pra o chamador poder ler esses campos sem ecoar o prompt inteiro.
    const status = (err as { status?: number | null }).status ?? null;
    const stdout = (err as { stdout?: string }).stdout ?? "";
    const stderr = (err as { stderr?: string }).stderr ?? "";
    // #8405 (2ª metade, refinado no review da PR #8942): `status 1` com
    // stdout JSON válido cujo `subtype` é `"error_max_turns"` (sinal
    // terminal dedicado do SDK) — ou, como fallback caso o `subtype` não
    // venha, `stop_reason: "tool_use"` (nunca `end_turn`) — é o
    // `--max-turns` tendo esgotado em pleno uso de ferramenta, medido ao
    // vivo no `300` contra o replay do `writer-destaque`. Não é um crash do
    // processo (stderr vem vazio, o subprocesso rodou de ponta a ponta uma
    // iteração real) — é uma condição distinta e nomeada, não "erro
    // inesperado".
    const { stopReason, subtype } = tryParseCliEnvelope(stdout);
    // #9025: o fallback por `stop_reason` só vale quando o `subtype` NÃO
    // veio. Um envelope `{subtype: "error_during_execution", stop_reason:
    // "tool_use"}` (ex: erro de API logo após uma chamada de ferramenta) é
    // uma falha real, não max-turns — rotulá-lo como max-turns esconde o
    // stderr no `run-agent-eval-for-pr.ts`, o mesmo diagnóstico errado do #8405.
    const maxTurnsExhausted =
      status === 1 && (subtype === "error_max_turns" || (subtype == null && stopReason === "tool_use"));
    // #8405 (review): a mensagem é montada a partir de `command`, que já
    // substitui o argv pelo `<prompt N chars>`, e NUNCA a partir de
    // `err.message` — o `execFileSync` embute o prompt inteiro (~30KB) na
    // própria mensagem (`Command failed: <cmd + argv>`), então ler
    // `err.message` ecoaria o prompt de volta, exatamente o que a issue
    // #8405 denunciou. Mesmo que o Error lançado não seja do `execFileSync`
    // (ex: lançado manualmente com a string inteira), o prompt nunca entra
    // na mensagem: o inteiro só vive em `err.stderr`/`err.stdout`, que o
    // chamador lê sob demanda.
    // #11005: `execFileSync` com `timeout` mata o processo e joga `code: "ETIMEDOUT"`.
    const rawCode = (err as { code?: unknown }).code;
    const errorCode = typeof rawCode === "string" ? rawCode : null;
    const rawSignal = (err as { signal?: unknown }).signal;
    const signal = typeof rawSignal === "string" ? rawSignal : null;
    const timedOut = errorCode === "ETIMEDOUT";
    const message = timedOut
      ? `claude CLI excedeu o timeout de ${opts.timeoutMs}ms: ${command}`
      : maxTurnsExhausted
        ? `${formatMaxTurnsExhaustedMessage({ maxTurns, status, subtype, stopReason })} ${command}`
        : `claude CLI falhou (${describeExitCause({ status, signal, errorCode, promptChars: prompt.length })}): ${command}`;
    throw new ClaudeCliError(message, { status, stdout, stderr, command, maxTurnsExhausted, stopReason, subtype, timedOut, signal, errorCode });
  }
}
