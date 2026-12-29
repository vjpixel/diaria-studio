/**
 * preflight-state.ts (#5414)
 *
 * Persiste os sinais de saúde de dependência externa que o Stage 0
 * ("Preflight") do orchestrator apura uma vez por edição — CHROME_MCP,
 * GMAIL_MCP, BEEHIIV_MCP, CLARICE_REST, CLOUDFLARE_TOKEN_OK, e desde o #11312
 * CLARICE_MCP — hoje só
 * guardados "em sessão" (na conversa do orchestrator, `orchestrator-stage-0-
 * preflight.md` §0c). Isso quebra a premissa de rodar a pipeline stage-a-
 * stage com contexto limpo entre etapas (#5414, corte de ~49% de custo
 * medido na auditoria de 260816): um Stage 2 ou Stage 5 disparado como
 * sessão nova (`/diaria-2-escrita`, `/diaria-5-publicacao`) nunca viu o
 * Stage 0 rodar nesta conversa — CLARICE_REST/CHROME_MCP simplesmente não
 * existem em memória pra ele. A única forma confiável de saber é reler do
 * disco.
 *
 * Escrito no Stage 0, um `writePreflightState` por sinal apurado (§0c roda
 * os 5 checks em sequência — cada write faz upsert sobre o que já foi
 * gravado antes na mesma execução, nunca apaga os outros campos). Lido no
 * início de qualquer stage que precisar do sinal — hoje Stage 2 §3b consulta
 * `clariceRest` e `clariceMcp`, Stage 5 consulta `chromeMcp`. `gmailMcp`/`beehiivMcp`/
 * `cloudflareTokenOk` só são consumidos dentro do próprio Stage 0 hoje, mas
 * são persistidos igual — robustez contra o Stage 0 em si rodar por partes
 * (compaction no meio, resume) e uniformidade dos 5 sinais.
 *
 * `null` = "nunca verificado nesta edição" (arquivo ausente, ou o campo
 * específico nunca escrito) — tratado pelos callers como "tenta mesmo
 * assim", a mesma semântica permissiva que já valia quando o valor só
 * existia em memória de sessão e a sessão nova simplesmente não tinha
 * rodado o preflight.
 *
 * Fail-soft total na leitura (arquivo ausente, JSON corrompido, shape
 * inesperado) -> todos os campos `null` — nunca lança, nunca bloqueia um
 * stage por falta do arquivo (ex: edição criada antes desta issue).
 *
 * @see CLAUDE.md, context/overnight-dispatch-rules.md
 * @see .claude/agents/orchestrator-stage-0-fallback.md §0c (pings MCP no orchestrator-stage-0-preflight.md, #14030)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./cli-args.ts";
import { acquireLock, releaseLock } from "./file-lock.ts";
refuseDryRunEntrypoint(import.meta.url, "lib/preflight-state.ts"); // #17821

export interface PreflightState {
  /** Claude in Chrome MCP (`mcp__claude-in-chrome__tabs_context_mcp`).
   * Consumido no Stage 5 (skip fail-soft se `false`). */
  chromeMcp: boolean | null;
  /** Gmail MCP (`mcp__claude_ai_Gmail__list_labels`). Consumido dentro do
   * próprio Stage 0 (§0n CI-failures, §0-replies). */
  gmailMcp: boolean | null;
  /** Beehiiv MCP (`mcp__claude_ai_Beehiiv__get_current_user`). Desde o
   * #11225 o Stage 0 não sonda mais a Beehiiv (só arquivo histórico): o campo
   * fica `null` nas edições novas; a flag `--beehiiv-mcp` segue aceita só por
   * compatibilidade com estados gravados antes. */
  beehiivMcp: boolean | null;
  /** Clarice REST fallback (`cortex.clarice.ai/api-correction`). Consumido
   * pelo Stage 2 §3b antes de tentar o fallback quando o MCP falha. */
  clariceRest: boolean | null;
  /** MCP `clarice` (`mcp.clarice.ai`), sondado com a key resolvida pelo
   * `headersHelper` do `.mcp.json` (`clarice-healthcheck.ts
   * --via-headers-helper`, #11312). Pega o 401 do MCP (#11251) já no Stage 0
   * em vez de só no Stage 2. Consumido pelo Stage 2 §3b: `false` → ir direto
   * pro fallback REST. Warn, nunca bloqueia. */
  clariceMcp: boolean | null;
  /** Ping REAL da Clarice (#14029): `clarice-healthcheck.ts --real-chunk`
   * manda um chunk de ~1,8 KB (o tamanho que estoura nos dias degradados) com
   * teto de 60 s. O ping mínimo de `clariceRest` passa mesmo quando o texto
   * real estoura. Consumido pelo Stage 2 (`stage-2-run.ts`, via
   * `resolveClariceStage2DeadlineMs`): `false` → teto da Clarice cai de 480 s
   * para 90 s e, estourando, vai direto pro `clarice-pending.ts skip`.
   * `null` = nunca sondado → teto normal. */
  clariceRealProbe: boolean | null;
  /** Token Cloudflare/wrangler (`CLOUDFLARE_API_TOKEN`). Consumido dentro do
   * próprio Stage 0 (§0d.bis maintain-valid-editions). */
  cloudflareTokenOk: boolean | null;
  /** ISO — quando o preflight escreveu por último. `null` = nunca escrito. */
  capturedAt: string | null;
}

const DEFAULT_STATE: PreflightState = {
  chromeMcp: null,
  gmailMcp: null,
  beehiivMcp: null,
  clariceRest: null,
  clariceMcp: null,
  clariceRealProbe: null,
  cloudflareTokenOk: null,
  capturedAt: null,
};

function statePath(editionDir: string): string {
  return resolve(editionDir, "_internal", "preflight-state.json");
}

/** `null` = arquivo ausente (legítimo, "nunca escrito"). Propaga qualquer
 * erro de FS real (EACCES/EPERM/EISDIR/lock do Google Drive) — quem chama decide
 * se isso é fail-soft (leitura) ou deve abortar (escrita, ver
 * `writePreflightState`). */
function tryReadRaw(p: string): string | null {
  if (!existsSync(p)) return null;
  return readFileSync(p, "utf8");
}

function normalizeState(raw: Partial<PreflightState>): PreflightState {
  const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  return {
    chromeMcp: boolOrNull(raw.chromeMcp),
    gmailMcp: boolOrNull(raw.gmailMcp),
    beehiivMcp: boolOrNull(raw.beehiivMcp),
    clariceRest: boolOrNull(raw.clariceRest),
    clariceMcp: boolOrNull(raw.clariceMcp),
    clariceRealProbe: boolOrNull(raw.clariceRealProbe),
    cloudflareTokenOk: boolOrNull(raw.cloudflareTokenOk),
    capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt : null,
  };
}

/** Lê o estado do preflight. Fail-soft — arquivo ausente, erro de FS real
 * (EACCES/EPERM/EISDIR/lock do Google Drive — logado, nunca engolido em
 * silêncio) ou JSON corrompido/shape inesperado -> todos os campos `null`
 * (equivalente a "nunca verificado"). */
export function readPreflightState(editionDir: string): PreflightState {
  return readPreflightStateDetailed(editionDir).state;
}

/**
 * Igual a `readPreflightState`, mas devolve também o motivo quando o arquivo
 * EXISTE e não pôde ser lido (erro de FS, JSON inválido) — #14084: quem decide
 * algo pelo estado (o teto da Clarice no Stage 2) precisa distinguir "nunca
 * sondado" de "arquivo ilegível", em vez de cair no default em silêncio.
 * Arquivo ausente → `error: null` (legítimo).
 */
export function readPreflightStateDetailed(editionDir: string): { state: PreflightState; error: string | null } {
  const p = statePath(editionDir);
  let raw: string | null;
  try {
    raw = tryReadRaw(p);
  } catch (err) {
    const error = `falha ao ler ${p}: ${(err as Error).message}`;
    console.error(`preflight-state: ${error} — tratando como nunca verificado`);
    return { state: { ...DEFAULT_STATE }, error };
  }
  if (raw === null) return { state: { ...DEFAULT_STATE }, error: null };
  try {
    return { state: normalizeState(JSON.parse(raw) as Partial<PreflightState>), error: null };
  } catch (err) {
    const error = `JSON inválido em ${p}: ${(err as Error).message}`;
    console.error(`preflight-state: ${error} — tratando como nunca verificado`);
    return { state: { ...DEFAULT_STATE }, error };
  }
}

/** Grava um patch parcial por cima do estado já existente (upsert) — o
 * Stage 0 apura os 5 sinais em passos separados (§0c), cada write só toca o
 * próprio campo sem apagar os que já foram gravados antes na mesma execução.
 * Sempre atualiza `capturedAt`. Propaga erro de escrita real (disco cheio,
 * permissão) — e propaga também erro de LEITURA real do arquivo existente
 * (EACCES/EPERM/lock do Google Drive): sobrescrever um arquivo que existe mas
 * não pôde ser lido apagaria silenciosamente campos já capturados por writes
 * anteriores na mesma edição, então esse caso aborta em vez de fazer merge
 * sobre `DEFAULT_STATE`. Só JSON corrompido é tolerado no caminho de
 * escrita (aceitável sobrescrever — mesmo comportamento já documentado). */
export function writePreflightState(
  editionDir: string,
  patch: Partial<Omit<PreflightState, "capturedAt">>,
  opts: { now?: () => Date } = {},
): PreflightState {
  const now = opts.now ?? (() => new Date());
  const p = statePath(editionDir);
  mkdirSync(dirname(p), { recursive: true });
  // #5434 item 2: lock + tmp-write + rename. §0e–0h do playbook do Stage 0
  // manda disparar os checks de preflight "numa única mensagem" (chamadas
  // Bash paralelas) — sem serialização, dois `--set` concorrentes fariam
  // read-modify-write sobre o mesmo arquivo (A lê, B lê o mesmo estado antes
  // de A gravar, A grava, B grava por cima — o campo que A tinha acabado de
  // setar some, sem nenhum erro visível). O lock (mesmo primitivo de
  // `social-published-store.ts`) serializa o read-modify-write inteiro;
  // escrever em `.tmp` + `renameSync` evita deixar o arquivo real pela
  // metade se o processo morrer no meio do write.
  const lockPath = p + ".lock";
  acquireLock(lockPath);
  try {
    const raw = tryReadRaw(p); // propaga erro de FS real — NÃO captura aqui, de propósito
    let current: PreflightState;
    if (raw === null) {
      current = { ...DEFAULT_STATE };
    } else {
      try {
        current = normalizeState(JSON.parse(raw) as Partial<PreflightState>);
      } catch {
        current = { ...DEFAULT_STATE };
      }
    }
    const next: PreflightState = { ...current, ...patch, capturedAt: now().toISOString() };
    const tmpPath = p + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    renameSync(tmpPath, p);
    return next;
  } finally {
    releaseLock(lockPath);
  }
}

const FIELD_BY_FLAG: Record<string, keyof Omit<PreflightState, "capturedAt">> = {
  "chrome-mcp": "chromeMcp",
  "gmail-mcp": "gmailMcp",
  "beehiiv-mcp": "beehiivMcp",
  "clarice-rest": "clariceRest",
  "clarice-mcp": "clariceMcp",
  "clarice-real-probe": "clariceRealProbe",
  "cloudflare-token-ok": "cloudflareTokenOk",
};

function parseBoolFlag(raw: string, flag: string): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  // #14084: `null` = "não medido" (ex.: ping real que não executou), para
  // sobrescrever um valor de rodada anterior.
  if (raw === "null") return null;
  throw new Error(`--${flag} deve ser "true", "false" ou "null", recebido "${raw}"`);
}

// CLI:
//   Escrever (1+ flags, qualquer combinação — upsert sobre o que já existe):
//     npx tsx scripts/lib/preflight-state.ts --edition-dir <dir> \
//       --chrome-mcp true --gmail-mcp false --clarice-rest true
//   Ler (imprime o JSON completo em stdout):
//     npx tsx scripts/lib/preflight-state.ts --edition-dir <dir> --read
if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  const editionDir = parsed.values["edition-dir"];
  if (!editionDir) {
    console.error(
      "uso: preflight-state.ts --edition-dir <dir> [--read] [--chrome-mcp true|false] " +
        "[--gmail-mcp true|false] [--beehiiv-mcp true|false] [--clarice-rest true|false] " +
        "[--clarice-mcp true|false] [--clarice-real-probe true|false] [--cloudflare-token-ok true|false]",
    );
    process.exit(1);
  }
  if (parsed.flags.has("read")) {
    console.log(JSON.stringify(readPreflightState(editionDir)));
  } else {
    const patch: Partial<Omit<PreflightState, "capturedAt">> = {};
    // (#5434) Uma flag de valor conhecida (--chrome-mcp etc.) passada sem
    // valor (fim dos args, ou seguida de outra `--flag`) degrada em
    // `parseArgs` para `flags.add(flag)` em vez de `values[flag]` — sem este
    // check, o write dessa flag específica seria silenciosamente omitido do
    // patch (indistinguível de "flag nem foi passada"), enquanto outras
    // flags no mesmo comando escrevem normalmente. Falhar alto (exit 2) em
    // vez de degradar em silêncio.
    const missingValue = Object.keys(FIELD_BY_FLAG).filter((flag) => parsed.flags.has(flag));
    if (missingValue.length > 0) {
      console.error(
        `--${missingValue.join(" e --")} requer um valor ("true" ou "false") — recebido sem valor`,
      );
      process.exit(2);
    }
    for (const [flag, field] of Object.entries(FIELD_BY_FLAG)) {
      const raw = parsed.values[flag];
      if (raw !== undefined) patch[field] = parseBoolFlag(raw, flag);
    }
    if (Object.keys(patch).length === 0) {
      console.error(
        "nada para escrever — passe ao menos 1 flag (--chrome-mcp, --gmail-mcp, --beehiiv-mcp, " +
          "--clarice-rest, --clarice-mcp, --clarice-real-probe, --cloudflare-token-ok) ou --read",
      );
      process.exit(1);
    }
    const next = writePreflightState(editionDir, patch);
    console.log(JSON.stringify(next));
  }
}
