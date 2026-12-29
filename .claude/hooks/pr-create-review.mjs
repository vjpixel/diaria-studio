// PostToolUse hook — auto-trigger /code-review after a PR is created.
//
// Wired in .claude/settings.json under hooks.PostToolUse:
//   matcher "Bash", if "Bash(gh pr create*)", shell "bash".
//
// Gating (when this fires):
//   1. Platform: PostToolUse runs only after the Bash tool SUCCEEDS. A failed
//      `gh pr create` (e.g. "a pull request already exists", non-zero exit)
//      routes to PostToolUseFailure, not here — this is the real success gate.
//   2. `if` filter: restricts to `gh pr create*` so `gh pr view`/`gh pr list`
//      (which also print /pull/ URLs) never run it. It is a START-ANCHORED
//      prefix, so it only matches a STANDALONE `gh pr create …` call — NOT a
//      chained `git push && gh pr create …`. Create PRs with a standalone
//      `gh pr create` call so the hook fires. **#6298: this filter alone was
//      observed firing for a standalone `gh pr comment …` call — cause not
//      confirmed at the harness layer — so this script no longer trusts it
//      exclusively; see point 3 below.**
//   3. `shouldEmitReviewInstruction` (thin wrapper over `resolveEmitDecision`)
//      decides whether to actually emit, combining two checks (#6298): (a)
//      `extractCreatedPrUrl` rejects a `tool_response` URL that carries a
//      `#issuecomment-\d+`/`#discussion_r\d+`/`#pullrequestreview-\d+`
//      fragment — the shape of a COMMENT/REVIEW URL, never a freshly-created
//      PR's own URL (the bug in #6298: `gh pr comment`'s stdout is such a URL,
//      and the old regex matched it because it only looked as far as the PR
//      number, ignoring the fragment after); (b) when
//      `payload.tool_input.command` is available, it must actually be a `gh
//      pr create` invocation (`isGhPrCreateCommand`, which since #13550
//      delegates detection to `runsGhPrCreate` in the shared
//      `lib/gh-pr-create-command.mjs` — same lexer as the merge detector, so
//      env prefixes, wrappers, subshells and gh global flags count — and
//      wraps it in a 3-state
//      `"create" | "not-create" | "unknown"`, never a boolean, precisely so
//      "command absent" can never collapse into "definitely not a create"
//      again — the ambiguity a fleet review flagged after #6298 shipped) —
//      not `gh pr comment`, and not a citation of the string "gh pr create"
//      inside a quoted `--body`/`--title` of some OTHER command. `command`
//      ABSENT from the payload resolves `"unknown"`, which the call site
//      treats as permissive (decide from the URL alone, same as pre-#6298) —
//      never as silent-deny: this hook's failure direction is "an extra
//      review" over "no review at all".
//   4. Every path that does NOT end in an emitted review instruction — no PR
//      URL at all, a comment/review URL, or a command confirmed NOT to be
//      `gh pr create` — logs its reason via `logSuppressedReviewInstruction`
//      (`data/run-log.jsonl`, message `review_instruction_suppressed`). Added
//      after a fleet review found the 3 reasons indistinguishable in the only
//      observable output (silence): a CORRECT suppression (comment URL) and
//      an INCORRECT one (a genuine PR misclassified by an edge case) produced
//      the exact same nothing. Fail-soft, same contract as
//      `logEffortDecision` below — a logging failure never blocks anything.
//      Since #14046, `no_pr_url` is logged only when the command is (or may
//      be) a `gh pr create` — see `shouldLogSuppressedReviewInstruction`;
//      every other Bash call ends in `no_pr_url` and was 57% of the log.
//
// Output: a PostToolUse `additionalContext` payload instructing Claude to run
// the effort-aware /code-review on the new PR.
//
// Effort: o default do caminho "sem sinal de overnight" mora na constante
// `DEFAULT_EFFORT` (ver o docblock dela) e já foi nos dois sentidos — `max` com
// desconto pra overnight (#2754), `low` geral (#3326, motivado pelo PR #3324
// que queimou ~1,5M tokens num diff de ~250 linhas), e `max` de novo desde
// #4234 (260728), a pedido do editor e declaradamente provisório. NÃO repetir o
// valor vigente aqui: este cabeçalho já ficou mentindo uma vez, entre o #4234 e
// a correção em #4242 — e não sozinho (o mesmo PR achou outras duas cópias do
// valor espalhadas pelo arquivo). O que é estável e vale documentar neste nível:
//   - branch `overnight/*` (#2754) e guard de sessão ativa (#3322) continuam
//     o caminho token-sensível, independente do default — mas desde #6393
//     (260827) deixaram de resolver `low` incondicional: cada um passa por
//     `resolveOvernightDiffEffort`, que compara o tamanho do diff contra
//     `OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD` (1000, maior que o limiar geral
//     de propósito — overnight nunca paga mais que develop no mesmo tamanho
//     de diff, só deixou de ser barato incondicional; desde #14984, `high`
//     de 1000 a 1500 e `max` acima, o mesmo teto do caminho geral). O guard de
//     sessão ativa existe porque naming é convenção frágil (incidente #3321,
//     260710: ~50 PRs, zero com o prefixo, gating nunca disparou a noite
//     inteira);
//   - #4813 (260810): pra QUALQUER PR sem sinal de overnight, o effort passou a
//     ser resolvido por tamanho de diff (ver `EFFORT_DIFF_LINE_THRESHOLD`) — não
//     mais direto pelo `DEFAULT_EFFORT`. `DEFAULT_EFFORT` virou o fallback de
//     "tamanho de diff desconhecido", ver o docblock dele;
//   - #14931 (261206): o caminho geral tem TRÊS faixas — `low` abaixo de
//     `EFFORT_DIFF_LINE_THRESHOLD` (500), `high` (2 agentes) até
//     `MAX_EFFORT_DIFF_LINE_THRESHOLD` (1500) inclusive, `max` (frota de 5)
//     acima disso ou com tamanho desconhecido;
//   - estado genuinamente indeterminado (gh indisponível, número de PR não
//     parseável, guard lançando erro) resolve `max` como fail-safe, também
//     independente do default;
//   - o `warning` do #3322 é sobre naming divergente, nunca sobre effort.
// Never throws / never exits non-zero, so it can't block the Bash tool.
//
// #3322: branch-prefix alone is NOT the primary signal anymore — it's a fragile
// naming convention any dispatch prompt can forget (exactly what happened in the
// 260710 incident, #3321: ~50 PRs, zero used `overnight/*`, gating silently never
// fired `low` all night). `isOvernightRoundActive` adds a second, naming-independent
// signal: a lightweight per-machine marker file written/removed by the
// `/diaria-overnight` skill itself (`scripts/overnight-session-marker.ts`, Fase 0
// passo 1 / Fase 2 passo 0) — `data/overnight/.active-session-{machine}.json`.
// Branch prefix is checked FIRST (cheap, no disk/process I/O) as a fast-path; the
// active-session check is the fallback that makes the gate correct even when
// naming drifts again.
//
// Deliberately NOT `data/overnight/{AAMMDD}/plan.json` (the coordinator's own
// progress-tracking document, owned by an unrelated statusline feature, schema
// still evolving). An earlier revision of this fix reused it, and code review
// surfaced 3 real gaps: (1) no staleness bound — a crashed/abandoned round stayed
// "active" forever; (2) the plan-lookup only ever inspects the single
// lexicographically-most-recent round directory — if that happens to belong to a
// DIFFERENT machine, this machine's own active round is never even checked; (3)
// inverted fail-direction inherited from a progress-bar helper (unrecognized/
// missing issue status ⇒ "still going", the wrong default for a cost gate, which
// wants "on doubt, assume NOT active" so it falls back to the expensive default).
// A dedicated, per-machine, self-timestamped marker avoids all three by
// construction — the entire contract is "exists + fresh + mine".
//
// Also deliberately self-contained (no `scripts/*.ts` imports): this hook's own
// invariant is "never throws, never blocks `gh pr create`" — a static top-level
// `import` of a project `.ts` file executes before any try/catch in this file and
// would crash the WHOLE hook (silently, zero stdout) on any Node build without
// native TS type-stripping (this repo has no `engines` pin, and sessions can run
// in differently-provisioned local/cloud/worktree environments). Path/tag logic
// here is intentionally duplicated (not imported) from
// `scripts/overnight-session-marker.ts`, which is the write/remove side used only
// by the skill's own coordinator — see that file's docblock for the split
// rationale. Keep the two in sync by hand; each side has its own test file.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { ANY_NON_STUDIO_REPO, isForeignRepo } from "./lib/gh-target-repo.mjs";
import { runsGhPrCreate } from "./lib/gh-pr-create-command.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

// 24h bounds "stuck active forever" for another session's (or an anonymous)
// marker if Fase 2's cleanup is ever skipped. The caller's OWN marker only
// expires after 7 days (#16639): rounds run past 27h and nothing renews it.
const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;
const OWN_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Sanitiza o hostname pra um nome de arquivo seguro. Nunca lança — "unknown" em falha. */
function localMachineTag() {
  try {
    return (hostname() || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  } catch {
    return "unknown";
  }
}

/**
 * Resolve a raiz do checkout PRINCIPAL do repo — nunca a raiz de um worktree
 * vinculado. `git rev-parse --git-common-dir` retorna o `.git` COMPARTILHADO
 * entre todos os worktrees (o do checkout principal) mesmo quando executado de
 * dentro de um worktree linkado; derivar a raiz de `import.meta.url` (a
 * localização do PRÓPRIO arquivo deste hook) não faz essa distinção — resolveria
 * pra dentro do worktree, que não tem a junction `data/` (confirmado: todo
 * subagente implementador do overnight roda com `isolation: "worktree"`, e
 * SKILL.md já documenta "worktree novo não tem node_modules/ nem a junction
 * data/"). Usar a raiz errada faria este guard nunca encontrar
 * `data/overnight/`, justamente no processo que mais precisa dele — o subagente
 * cujo PR está sendo avaliado agora mesmo.
 *
 * #10457: `timeoutMs` vem do orçamento restante do hook (`callTimeoutMs`).
 * `<= 0` não chama o git (no Node, `timeout: 0` significa SEM limite — o
 * oposto do que se quer quando o prazo acabou) e cai direto no fallback.
 */
export function resolveMainRepoRoot(execFn = execFileSync, timeoutMs = 10_000) {
  try {
    if (!(timeoutMs > 0)) throw new Error("sem orçamento de tempo (#10457)");
    // windowsHide (#8017, mesma classe do #7952/#7959): via função injetada,
    // invisível ao guard estático que só casa o nome literal do child_process.
    const gitDir = execFn("git", ["rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    }).trim();
    return dirname(resolvePath(gitDir));
  } catch {
    // Fallback só correto quando este arquivo roda do checkout principal (nunca
    // de um worktree) — pior caso equivale ao comportamento pré-#3322 (cai pro
    // branch-prefix check).
    return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  }
}

function activeSessionPath(repoRoot, tag) {
  return join(repoRoot, "data", "overnight", `.active-session-${tag}.json`);
}

/**
 * #3322: true quando há uma rodada `/diaria-overnight` genuinamente em progresso
 * NESTA máquina — independe 100% de como o subagente nomeou a branch do PR.
 *
 * Fail-open pra `false` (não força low) em qualquer erro, marker ausente,
 * marker mais velho que `MAX_SESSION_AGE_MS`, OU marker com `started_at` no
 * FUTURO relativo a `now` (clock skew entre escrita e leitura, ou marker
 * corrompido/editado à mão) — sem o guard `startedAtMs <= now`, uma idade
 * negativa passaria trivialmente em `<= MAX_SESSION_AGE_MS`, invertendo a
 * direção de fail-safe pra exatamente o tipo de estado duvidoso que ela
 * deveria proteger contra (achado da verificação adversarial do PR #3324).
 * Na dúvida, não afirma que uma rodada está ativa — nunca finge certeza sobre
 * um marker ausente/expirado/corrompido.
 *
 * O peso desta função sobre o effort resolvido oscila com `DEFAULT_EFFORT`, e
 * o fail-open pra `false` está certo em qualquer um dos dois regimes: enquanto
 * o default foi `low` (#3326), retornar `false` não mudava effort nenhum e só
 * decidia se o `warning` de naming (#3322) era anexado; com o default em `max`
 * (#4234), `false` volta a empurrar o caller pro caminho caro. Em ambos, a
 * justificativa é a mesma e independe do default: não afirmar "rodada ativa"
 * sobre marker ausente/expirado/corrompido. Na dúvida, o caro — nunca conceder
 * o desconto em cima de estado que não se conseguiu determinar.
 *
 * **#5156, `callerSessionId` (opcional):** com o marker carregando
 * `session_id` (rollout novo — ver `scripts/overnight-session-marker.ts`),
 * este guard só conta como "rodada ativa" quando `callerSessionId` (o
 * `session_id` da chamada `gh pr create` que disparou este hook) bate com
 * `marker.session_id` — a PR pertence à MESMA sessão overnight, não a uma
 * sessão `/diaria-develop` rodando em paralelo na mesma máquina. Marker SEM
 * `session_id` (formato antigo, inclusive rodada já em progresso no momento
 * em que este campo foi introduzido) **preserva o comportamento pré-#5156**:
 * "ativo nesta máquina" já basta, independente de `callerSessionId` — nunca
 * degradar o desconto de effort de uma rodada em voo por causa de um marker
 * que ela não sabe que precisa reescrever.
 *
 * Nota (#7712, 09/09/2026): medição direta mostrou que um subagente
 * despachado via `Agent` com `isolation: "worktree"` herda o `session_id`
 * do coordenador que o despachou — não tem um próprio (ver docblock de
 * `block-gh-pr-merge-subagent.mjs` pro mecanismo e a medição completa). Isso
 * não é um furo aqui: um `gh pr create` de um subagente da MESMA rodada
 * overnight cair no limiar de diff do overnight (em vez do geral) pro
 * cálculo de effort é o resultado CORRETO — a PR É da rodada overnight,
 * `callerSessionId` batendo com `marker.session_id` só confirma isso, ainda
 * que por um motivo (identidade compartilhada) que o texto acima não previa
 * quando foi escrito. Nenhuma mudança de lógica necessária aqui.
 */
export function isOvernightRoundActive(
  repoRoot = resolveMainRepoRoot(),
  machineTag = localMachineTag(),
  now = Date.now(),
  callerSessionId = undefined,
) {
  try {
    return listActiveMarkerPaths(repoRoot, machineTag).some((markerPath) => {
      try {
        const marker = JSON.parse(readFileSync(markerPath, "utf8"));
        const startedAtMs = Date.parse(marker.started_at);
        if (!Number.isFinite(startedAtMs)) return false;
        const ageMs = now - startedAtMs;
        const own = Boolean(marker.session_id) && marker.session_id === callerSessionId;
        if (!(ageMs >= 0 && ageMs <= (own ? OWN_SESSION_MAX_AGE_MS : MAX_SESSION_AGE_MS))) return false;
        if (marker.session_id === undefined || marker.session_id === null) return true;
        return callerSessionId === marker.session_id;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Default de `checkRoundActive` em `resolveEffort` (#5156, #10457, #10461).
 * Repassa o `timeoutMs` do orçamento pro `git rev-parse` de
 * `resolveMainRepoRoot` — nunca o default fixo de 10s. Exportado (com `execFn`
 * injetável) pra a fiação ser travada por teste: antes ela vivia num arrow
 * inline e reverter pra `isOvernightRoundActive(undefined, ...)` não quebrava
 * teste algum (#10461 item 2).
 */
export function defaultCheckRoundActive(callerSessionId, { timeoutMs } = {}, execFn = execFileSync) {
  return isOvernightRoundActive(resolveMainRepoRoot(execFn, timeoutMs), undefined, undefined, callerSessionId);
}

/**
 * (#9347) Paths de TODOS os markers overnight desta máquina — o legado
 * `.active-session-{tag}.json` + cada por-sessão `.active-session-{tag}.{sessionId}.json`.
 * Duas rodadas simultâneas na mesma máquina gravam arquivos distintos desde o
 * #9347 (antes, a 2ª sobrescrevia/apagava o marker da 1ª, e o desconto de
 * effort da 1ª sumia em silêncio). Lógica DUPLICADA de
 * `listActiveSessionMarkerPaths` em `scripts/overnight-session-marker.ts`
 * (self-contained, ver topo). Nunca lança — `[]` em qualquer falha.
 */
function listActiveMarkerPaths(repoRoot, tag) {
  try {
    const dir = join(repoRoot, "data", "overnight");
    const legacy = activeSessionPath(repoRoot, tag);
    const prefix = `.active-session-${tag}.`;
    const out = [];
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (full === legacy) {
        out.push(full);
        continue;
      }
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const middle = name.slice(prefix.length, name.length - ".json".length);
      if (/^[a-zA-Z0-9_-]+$/.test(middle)) out.push(full);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Effort do review por PR quando NÃO há sinal de rodada overnight (branch sem
 * prefixo `overnight/*` e sem sessão ativa nesta máquina) **e** o tamanho do
 * diff não pôde ser determinado (`getDiffLineCount` retornou `null` — gh
 * indisponível, JSON malformado, etc). Desde #4813 (260810) este NÃO é mais o
 * default do caminho "sem sinal de overnight" em geral — esse caminho agora
 * resolve por tamanho de diff (`EFFORT_DIFF_LINE_THRESHOLD`, ver abaixo).
 * `DEFAULT_EFFORT` ficou reduzido a um fallback: "tamanho de diff desconhecido,
 * sem sinal de overnight" — o mesmo valor histórico, papel mais estreito.
 *
 * Histórico curto: #2754 usava `max` aqui com desconto pra overnight; #3326
 * (260711) inverteu pra `low` geral, motivado pelo PR #3324 (~1,5M tokens de
 * review num diff de ~250 linhas). #4234 (260728): o editor pediu `max` de
 * volta **por enquanto** — decisão declaradamente provisória, tomada logo
 * depois de `max` passar a significar algo distinto de `low` (fleet de 5
 * agentes do pr-review-toolkit em paralelo, contra 1 agente no `low`; antes do
 * #4234 os dois efforts mandavam o MESMO rubrico e diferiam só numa frase).
 * #4813 (260810): generalizou o limiar de tamanho (#4243) do piso barato de
 * diffs triviais pro critério PRIMÁRIO de todo o caminho sem sinal de
 * overnight — `DEFAULT_EFFORT` deixou de decidir o caso geral e passou a
 * decidir só o caso "tamanho desconhecido".
 *
 * Voltar ao comportamento do #3326 é trocar esta constante por `"low"` — uma
 * linha, de propósito, porque a decisão é temporária. O desconto de `low` pra
 * overnight (#2754/#3322) NÃO passa por aqui e segue intacto: rodada overnight
 * é o caminho token-sensível e continua em 1 agente. Na prática isto restaura
 * a semântica pré-#3326: `max` geral, `low` pra overnight — só que, pós-#4813,
 * "geral" já não passa mais por `DEFAULT_EFFORT` na maioria dos PRs (a maioria
 * tem tamanho de diff conhecido, então resolve por `EFFORT_DIFF_LINE_THRESHOLD`
 * antes de chegar aqui).
 *
 * AO TROCAR ESTA CONSTANTE, varrer o arquivo por cópias do valor antigo:
 * `grep -nE "default (geral|low|max)|#3326 default|token-discount"`. O #4234
 * trocou a constante e deixou três afirmações stale pra trás (o cabeçalho do
 * arquivo, o docblock de `buildReviewInstruction` e — pior — a própria string
 * de instrução entregue ao agente, que seguiu chamando `low` de "#3326 default"
 * depois que `low` já era só o desconto de overnight). O #4242 limpou as três.
 */
export const DEFAULT_EFFORT = "max";

/**
 * #4813 (260810): decide `low`/`max` (desde o #14931, `low`/`high`; o teto
 * `high`→`max` é `MAX_EFFORT_DIFF_LINE_THRESHOLD`) para QUALQUER PR sem sinal de rodada
 * overnight (branch sem prefixo `overnight/*` e sem sessão ativa nesta
 * máquina) — generaliza o "piso barato pro fleet" que o #4243 introduziu só
 * pra diffs triviais (<50 linhas). Motivação da issue: o fleet review por PR
 * já era ~2/3 do gasto diário de tokens de desenvolvimento (~11,4M/dia
 * medidos), e a medição feita na própria #4813 mostrou mediana de 497 linhas e
 * p90 de 1.375 linhas por PR — com um piso de 50, quase todo PR real caía no
 * fleet de 5 agentes de qualquer jeito; **34% dos PRs recentes tinham menos de
 * 300 linhas**, faixa que se qualificou pro review de 1 agente. O editor
 * decidiu inicialmente pelo limiar mais conservador (300, não 500 — a outra
 * opção discutida na issue): ver a decisão registrada em
 * https://github.com/vjpixel/diaria-studio/issues/4813#issuecomment-5235991770.
 *
 * **#5420 (260816): limiar subiu de 300 para 500.** Segunda medição, feita em
 * agosto/2026, mostrou mediana de 497 linhas e p90 de 1.375 linhas — com o
 * limiar em 300, a MEDIANA dos PRs (a maioria) já caía no fleet caro de 5
 * agentes, o que o #4813 original não previa (a medição dele foi anterior e
 * mais otimista sobre quanto do tráfego real ficava abaixo de 300). Subir o
 * limiar pra 500 é exatamente a outra opção que o #4813 já tinha discutido e
 * descartado — decisão revisitada com dado novo, não uma reversão por
 * capricho: ver a decisão do editor registrada em
 * https://github.com/vjpixel/diaria-studio/issues/5420#issuecomment-5308999233
 * (16/08/2026, "DECISÃO DO EDITOR (16/08/2026) — limiar de 500 linhas").
 * Economia estimada
 * ~4,5M tokens/dia — metade dos PRs (a mediana de agosto) passa a cair no
 * review de 1 agente, e o p90 (1.375 linhas) continua protegido no fleet
 * completo.
 *
 * Isto SUBSTITUI o antigo `TRIVIAL_DIFF_LINE_THRESHOLD` (50) — não é um
 * segundo limiar rodando ao lado do primeiro; todo diff <50 já é <500, então
 * não há duas checagens de tamanho sobrepostas.
 */
export const EFFORT_DIFF_LINE_THRESHOLD = 500;

/**
 * #14931 (261206): teto da faixa `high` do caminho GERAL (sem sinal de
 * overnight). Decisão do editor no /diaria-develop de 06/12/2026, motivada
 * pelo limite semanal da assinatura estourando toda semana com a frota de 5
 * agentes disparada em todo PR ≥ 500 linhas:
 *   - diff ponderado < `EFFORT_DIFF_LINE_THRESHOLD` (500) → `low` (1 agente);
 *   - 500 ≤ diff ≤ 1500 → `high` (2 agentes: `REVIEW_AGENT` +
 *     `REVIEW_FLEET_HIGH`, ou seja code-reviewer + silent-failure-hunter);
 *   - diff > 1500, ou tamanho desconhecido → `max` (frota de 5).
 * O limite é INCLUSIVO do lado do `high` (1500 → `high`, 1501 → `max`); o
 * peso 0,5 de `test/` (#14112) vale igual, então 1500,5 linhas ponderadas já
 * é `max`. O caminho overnight usa o MESMO teto desde o #14984, com piso
 * próprio: `low` abaixo de `OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD` (1000),
 * `high` de 1000 a 1500, `max` acima. A issue de
 * acompanhamento (2 semanas de taxa de bugs pós-merge) decide se o teto volta.
 */
export const MAX_EFFORT_DIFF_LINE_THRESHOLD = 1500;

/**
 * #6393 (260827): limiar de tamanho de diff PRÓPRIO do caminho overnight —
 * antes desta issue, `branch_overnight`/`sessao_overnight_ativa` resolviam
 * `low` INCONDICIONAL, sem olhar o tamanho do diff, enquanto o caminho geral
 * (develop/sessão comum) já resolvia por `EFFORT_DIFF_LINE_THRESHOLD` desde o
 * #4813. A assimetria estava invertida em relação ao risco: overnight é
 * justamente o fluxo DESASSISTIDO (PR nasce, CI verde, auto-merge, sem editor
 * olhando) — e era ele quem recebia o review mais fraco sempre, mesmo num PR
 * de milhares de linhas.
 *
 * A correção NÃO iguala os dois limiares — decisão explícita do editor
 * (discussão registrada no corpo da #6393): overnight continua mais barato
 * que develop no mesmo tamanho de diff, então este limiar é maior que
 * `EFFORT_DIFF_LINE_THRESHOLD` (500), não igual. 1000 linhas é o valor
 * proposto na issue — o dobro do limiar geral, cobrindo a esmagadora maioria
 * dos PRs overnight reais (tipicamente pequenos: 1 issue, 1-2 arquivos) sem
 * abrir mão do gate pro PR grande mergeado sozinho de madrugada, que é
 * exatamente o buraco que a issue fecha.
 *
 * #14984 (261207): o #14931 deu ao caminho geral a faixa `high` (2 agentes)
 * de 500 a 1500 e deixou o overnight em `max` a partir de 1000 — de 1000 a
 * 1500 o overnight passou a pagar a frota de 5 enquanto o develop pagava 2,
 * invertendo a premissa acima. Decisão do editor (07/12/2026): o overnight
 * ganha a mesma faixa `high` de 1000 a `MAX_EFFORT_DIFF_LINE_THRESHOLD`
 * (1500, inclusive), `max` só acima disso. Resultado: abaixo de 1000 o
 * overnight segue mais barato que o develop (`low` contra `high` entre 500 e
 * 999); de 1000 em diante os dois pagam igual.
 *
 * Fail-direction do caminho overnight continua deliberadamente mais barata
 * que a do caminho geral: tamanho de diff DESCONHECIDO (gh indisponível, JSON
 * malformado) resolve `low` aqui — não `DEFAULT_EFFORT`/`max` como no
 * caminho geral (ver `resolveOvernightDiffEffort`). Overnight já tratava "não
 * sei o tamanho" como "confia no desconto" antes desta issue (curto-
 * circuitava sem nem chamar `getDiffLineCount`); preservar esse viés pro caso
 * desconhecido é exatamente o que os critérios de aceite da issue pedem — só
 * o caso CONHECIDO grande é que precisava deixar de ser sempre `low`.
 */
export const OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD = 1000;

/**
 * Soma additions+deletions com peso 0,5 para paths sob `test/` (#14112).
 * Usa os totais do PR e desconta metade das linhas dos testes listados em
 * `files`. Se gh truncar essa lista (PR grande), arquivos omitidos mantêm
 * peso 1: a contagem é conservadora, nunca subestima por paginação.
 * Retorna `null` em QUALQUER falha (gh indisponível, JSON malformado, campos
 * não-numéricos) — o caller trata `null` como "não dá pra saber o tamanho do
 * diff" e nunca deixa isso virar "pular o review" (#4243/#4813: fail-soft
 * obrigatório, sempre cai no `DEFAULT_EFFORT`).
 */
function getDiffLineCount(num, execFn, timeoutMs = 10_000) {
  try {
    // windowsHide (#8017): mesma razão de resolveMainRepoRoot acima.
    const raw = execFn("gh", ["pr", "view", num, "--json", "additions,deletions,files"], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    const parsed = JSON.parse(raw);
    const total = Number(parsed.additions) + Number(parsed.deletions);
    if (!Number.isFinite(total) || total < 0) return null;
    // Sem lista, preserva o tamanho integral (fallback conservador).
    if (parsed.files === undefined) return total;
    if (!Array.isArray(parsed.files)) return null;
    let testLines = 0;
    let listedLines = 0;
    for (const file of parsed.files) {
      if (typeof file.path !== "string" ||
          !Number.isSafeInteger(file.additions) || file.additions < 0 ||
          !Number.isSafeInteger(file.deletions) || file.deletions < 0) return null;
      const lines = file.additions + file.deletions;
      listedLines += lines;
      if (file.path.startsWith("test/")) testLines += lines;
    }
    if (listedLines > total) return null;
    return total - testLines * 0.5;
  } catch {
    return null;
  }
}

/**
 * #6393: decide low/high/max (`high` desde o #14984) para um caminho COM sinal de overnight (branch
 * `overnight/*` ou sessão ativa), agora que esse caminho também olha o
 * tamanho do diff em vez de curto-circuitar sempre em `low`. Limiar PRÓPRIO
 * (`OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD`, ver docblock da constante) — maior
 * que o do caminho geral, de propósito. Diff CONHECIDO de 1000 a
 * `MAX_EFFORT_DIFF_LINE_THRESHOLD` (1500, inclusive) → `high`, sufixo
 * `_diff_medio` (#14984); acima disso → `max`, sufixo `_diff_grande`;
 * diff pequeno OU tamanho
 * DESCONHECIDO (`getDiffLineCount` retornou `null`) → `low`, com o `reason`
 * BASE inalterado — overnight preserva o viés histórico de "não sei o
 * tamanho, confia no desconto" que já tinha antes desta issue (diferente do
 * caminho geral, que cai no `DEFAULT_EFFORT`/`max` quando o tamanho é
 * desconhecido). Recebe a contagem já medida (`getDiffLineCount`) desde o
 * #10457 — quem chama precisa conferir o prazo do hook entre a medição e a
 * decisão (um `null` por timeout de orçamento não pode virar o `low` do viés
 * acima).
 */
function resolveOvernightDiffEffort(diffLineCount, baseReason) {
  if (diffLineCount === null || diffLineCount < OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD) {
    return { effort: "low", reason: baseReason };
  }
  // #14984: faixa `high` (2 agentes) de 1000 a 1500 inclusive, o mesmo teto
  // do caminho geral — overnight nunca paga mais que develop no mesmo diff.
  if (diffLineCount <= MAX_EFFORT_DIFF_LINE_THRESHOLD) {
    return { effort: "high", reason: `${baseReason}_diff_medio` };
  }
  return { effort: "max", reason: `${baseReason}_diff_grande` };
}

/**
 * Resolve o headRefName de um PR e decide o effort de /code-review.
 * `execFn` é injetável (default = execFileSync real) pra ser testável sem gh live.
 * `checkRoundActive` é injetável (default = isOvernightRoundActive real) pra ser
 * testável sem tocar `data/overnight/` no disco real.
 *
 * Caminhos com sinal de overnight — prefixo `overnight/*` (#2754) ou sessão
 * ativa nesta máquina (#3322) — continuam token-sensíveis por padrão, mas
 * deixaram de ser `low` INCONDICIONAL desde o #6393: cada um resolve por
 * tamanho de diff via `resolveOvernightDiffEffort`, com um limiar PRÓPRIO
 * (`OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD`, maior que o do caminho geral) —
 * ver o docblock da constante pro porquê da assimetria estar invertida em
 * relação ao risco antes desta issue (overnight é o fluxo DESASSISTIDO, e
 * era ele quem recebia sempre o review mais fraco).
 *
 * #4813 (260810, generaliza #4243): quando NENHUM sinal de overnight se
 * aplica, effort passa a ser resolvido por TAMANHO DE DIFF — critério
 * primário, não mais o `DEFAULT_EFFORT` direto. Diff pequeno (soma de
 * additions+deletions < `EFFORT_DIFF_LINE_THRESHOLD`) rebaixa pra `low`; diff
 * CONHECIDO de 500 a `MAX_EFFORT_DIFF_LINE_THRESHOLD` (1500, inclusive)
 * resolve `high` (`reason: "diff_medio"`, 2 agentes, #14931); acima disso
 * resolve `max` explicitamente (`reason: "diff_grande"`) — decisão baseada em
 * tamanho, não mais "default genérico".
 * Só quando o tamanho é DESCONHECIDO (`getDiffLineCount` retornou `null` — gh
 * indisponível, JSON malformado, campos não-numéricos) o fluxo cai no
 * `DEFAULT_EFFORT` (`reason: "default"`) como fail-safe — nunca pula o review
 * por não saber o tamanho do diff. Antes do #4813 só o caso trivial (<50
 * linhas) tinha esse tratamento especial; o resto do range (inclusive diffs
 * médios de 50-299 linhas) caía direto no `DEFAULT_EFFORT`/fleet de 5 agentes.
 *
 * Fail-safe: em estado genuinamente indeterminado — gh indisponível, PR sem
 * número reconhecível na URL, `checkRoundActive` lançando erro — mantém `max`.
 * Continua sendo uma escolha deliberada e independente do default geral (era o
 * único uso de `max` entre #3326 e #4234, e segue valendo mesmo se o default
 * voltar pra `low`): quando o hook não consegue nem determinar o que está
 * revisando, erra pro lado mais caro em vez de conceder o mais barato
 * silenciosamente sobre um estado desconhecido.
 *
 * Retorna `{ effort, warning, reason }`: `warning` é `null` no caminho feliz, ou
 * uma nota (#3322 direção 3) quando a branch NÃO seguiu a convenção
 * `overnight/*` (#3321) apesar de uma rodada ativa nesta máquina. O warning é
 * sobre naming, não sobre effort: entre #3326 e #4234 ele não mudava o effort
 * resolvido (era `low` de qualquer jeito); com o default de volta em `max`
 * (#4234) o guard volta a ter efeito real sobre o effort, mas o texto do
 * warning segue falando só do naming divergente — que é o que ele sempre
 * tornou visível ao coordenador, em vez de passar em silêncio (era justamente
 * esse silêncio que atrasou a detecção do #3321).
 *
 * `reason` (#4252, ramos de tamanho reformulados em #4813; ramos de overnight
 * reformulados em #6393): código curto e estável identificando QUAL ramo
 * decidiu — `pr_sem_numero` | `branch_overnight` |
 * `branch_overnight_diff_medio` (#14984, effort `high`) | `branch_overnight_diff_grande` |
 * `sessao_overnight_ativa` | `sessao_overnight_ativa_diff_medio` (#14984) |
 * `sessao_overnight_ativa_diff_grande` |
 * `diff_pequeno` | `diff_medio` (#14931, effort `high`) | `diff_grande` |
 * `default` | `estado_indeterminado` |
 * `orcamento_esgotado` (#10457: o prazo do hook — `deadlineAt` — acabou antes
 * ou durante uma das chamadas `gh`/`git`; resolve o fail-safe `max` sem fazer
 * mais nenhuma chamada, pra o entrypoint ainda emitir a instrução de review).
 * `diff_pequeno` e `diff_grande` (tamanho CONHECIDO, dos dois lados do
 * limiar) substituem o antigo `diff_trivial`; `default` agora significa
 * especificamente "tamanho DESCONHECIDO, caiu no fallback" — distinção que
 * existe pra instrumentação (`logEffortDecision`) conseguir separar "grande
 * de propósito" de "desconhecido, caiu no fallback". Os sufixos
 * `_diff_grande` (#6393) e `_diff_medio` (#14984) preservam o `reason` BASE do
 * ramo overnight que decidiu (naming, ver `resolveOvernightDiffEffort`) em vez
 * de reusar `diff_grande`/`diff_medio` do caminho geral — a instrumentação continua distinguindo
 * "PR overnight grande" de "PR geral grande" sem precisar cruzar com o
 * branch/marker separadamente. Campo aditivo: nenhum teste existente
 * inspeciona o objeto inteiro (só `.effort`/`.warning`), então adicioná-lo não
 * quebra nada. Existe só pra alimentar o log de instrumentação
 * (`logEffortDecision`, chamado no entrypoint CLI abaixo — nunca aqui dentro,
 * pra manter `resolveEffort` livre de I/O e os ~20 call sites do teste
 * existentes hermeticamente intocados) — descoberto como lacuna na própria
 * #4252: "nada hoje registra qual effort foi resolvido por PR nem quantos
 * agentes rodaram".
 */
export function resolveEffort(
  prUrl,
  execFn = execFileSync,
  // #5156: o default NÃO é `isOvernightRoundActive` direto — chamá-lo como
  // `checkRoundActive(sessionId)` passaria `sessionId` na posição de
  // `repoRoot` (1º parâmetro de `isOvernightRoundActive`), corrompendo a
  // resolução do path do marker. Este wrapper resolve `repoRoot`/`machineTag`/
  // `now` pelos defaults reais de `isOvernightRoundActive` (via `undefined`
  // explícito, que aciona o default de cada parâmetro) e só repassa
  // `callerSessionId` na posição correta (4º parâmetro).
  //
  // #10457: o default também recebe o timeout da chamada (`git rev-parse` de
  // `resolveMainRepoRoot`), limitado ao orçamento do hook. Mocks de teste que
  // só declaram `(sessionId)` ignoram o 2º argumento.
  checkRoundActive = defaultCheckRoundActive,
  sessionId = undefined,
  // #10457: prazo absoluto do hook (`hookDeadline(HOOK_STARTED_AT)`); default
  // sem prazo preserva todos os call sites antigos.
  { deadlineAt = Infinity, now = Date.now } = {},
) {
  const BUDGET_EXHAUSTED = { effort: "max", warning: null, reason: "orcamento_esgotado" };
  try {
    const num = prUrl.match(/\/pull\/(\d+)/)?.[1];
    // fail-safe: sem número de PR nem dá pra chamar `gh` — estado indeterminado,
    // mantém max independente de qual seja o DEFAULT_EFFORT vigente.
    if (!num) return { effort: "max", warning: null, reason: "pr_sem_numero" };
    // #10457: cada chamada externa leva `min(10s, restante)`; sem tempo, nem
    // chama — devolve o fail-safe `max` e deixa o entrypoint emitir a
    // instrução de review dentro do prazo.
    let timeoutMs = callTimeoutMs(deadlineAt, now());
    if (timeoutMs <= 0) return BUDGET_EXHAUSTED;
    // windowsHide (#8017): mesma razão de resolveMainRepoRoot acima.
    const branch = execFn(
      "gh",
      ["pr", "view", num, "--json", "headRefName", "--jq", ".headRefName"],
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
    ).trim();
    // Mede o diff respeitando o prazo; `undefined` = prazo esgotado (antes ou
    // DURANTE a chamada) — distinto de `null` (tamanho desconhecido por outra
    // falha), que segue o viés de cada caminho.
    const measureDiff = () => {
      const t = callTimeoutMs(deadlineAt, now());
      if (t <= 0) return undefined;
      const count = getDiffLineCount(num, execFn, t);
      if (count === null && callTimeoutMs(deadlineAt, now()) <= 0) return undefined;
      return count;
    };
    // #6393: branch overnight/* deixou de ser `low` incondicional — resolve
    // por tamanho de diff, com o limiar PRÓPRIO (maior) do caminho overnight.
    if (branch.startsWith("overnight/")) {
      const diffLineCount = measureDiff();
      if (diffLineCount === undefined) return BUDGET_EXHAUSTED;
      const { effort, reason } = resolveOvernightDiffEffort(diffLineCount, "branch_overnight");
      return { effort, warning: null, reason };
    }
    timeoutMs = callTimeoutMs(deadlineAt, now());
    if (timeoutMs <= 0) return BUDGET_EXHAUSTED;
    // #5156: `sessionId` (o session_id da chamada gh pr create que criou esta
    // PR, extraído do payload do hook no entrypoint CLI abaixo) é repassado a
    // checkRoundActive — quando o default real (isOvernightRoundActive) lê um
    // marker COM session_id, só conta como "ativo" se bater com esta PR;
    // marker sem session_id (formato antigo) ignora o argumento e mantém o
    // comportamento pré-#5156. Mocks de teste (`noActiveRound`/`activeRound`)
    // ignoram o argumento livremente — não quebra nenhum teste existente.
    if (checkRoundActive(sessionId, { timeoutMs })) {
      // #6393: mesmo tratamento de tamanho de diff do ramo `overnight/*`
      // acima — o warning de naming (#3321) é ortogonal ao tamanho, então
      // sai igual independente de o diff ter resolvido `low`, `high` ou `max`.
      const diffLineCount = measureDiff();
      if (diffLineCount === undefined) return BUDGET_EXHAUSTED;
      const { effort, reason } = resolveOvernightDiffEffort(diffLineCount, "sessao_overnight_ativa");
      return {
        effort,
        warning:
          `branch "${branch}" não usa o prefixo overnight/ apesar de uma sessão ` +
          "overnight ativa nesta máquina (data/overnight/.active-session-*.json) — " +
          "SKILL.md diaria-overnight (Fase 1, passo 2) deveria ter instruído esse " +
          "prefixo no dispatch do subagente implementador (#3321). O desconto de " +
          "effort foi aplicado pelo guard de sessão ativa, não pelo naming — este " +
          "warning é só sobre o naming divergente.",
        reason,
      };
    }
    // Sem sinal de overnight/rodada-ativa: effort resolve por tamanho de diff
    // (#4813). getDiffLineCount() retornando `null` (falha de qualquer tipo)
    // faz os dois ramos de tamanho abaixo serem ignorados de propósito.
    const diffLineCount = measureDiff();
    if (diffLineCount === undefined) return BUDGET_EXHAUSTED;
    if (diffLineCount !== null && diffLineCount < EFFORT_DIFF_LINE_THRESHOLD) {
      return { effort: "low", warning: null, reason: "diff_pequeno" };
    }
    // #14931: faixa intermediária (500 a 1500, inclusive) → `high`, 2 agentes.
    if (diffLineCount !== null && diffLineCount <= MAX_EFFORT_DIFF_LINE_THRESHOLD) {
      return { effort: "high", warning: null, reason: "diff_medio" };
    }
    // Diff de tamanho CONHECIDO e > `MAX_EFFORT_DIFF_LINE_THRESHOLD` → max
    // explícito (decisão baseada em tamanho, #4813/#14931). Diff de
    // tamanho DESCONHECIDO (getDiffLineCount retornou null, ex: gh
    // indisponível) também cai aqui embaixo, mas por motivo diferente:
    // fail-safe pro DEFAULT_EFFORT vigente, nunca "pular o review" (mesma
    // garantia do #4243).
    if (diffLineCount !== null) {
      return { effort: "max", warning: null, reason: "diff_grande" };
    }
    return { effort: DEFAULT_EFFORT, warning: null, reason: "default" };
  } catch {
    // fail-safe: estado desconhecido (gh indisponível, timeout, checkRoundActive
    // lançando erro) → `max` literal, nunca DEFAULT_EFFORT. São decisões
    // independentes: esta vale mesmo quando o default geral for `low`, porque o
    // hook não consegue nem determinar o que está revisando. #10457: se o
    // erro veio do prazo do hook (ex.: `gh pr view headRefName` estourou o
    // timeout encurtado), o motivo registrado é o orçamento.
    if (callTimeoutMs(deadlineAt, now()) <= 0) return BUDGET_EXHAUSTED;
    return { effort: "max", warning: null, reason: "estado_indeterminado" };
  }
}

/**
 * Quantos agentes de review o effort resolvido dispara — 1 pra `low`
 * (`REVIEW_AGENT` sozinho), 2 pra `high` (`REVIEW_AGENT` + `REVIEW_FLEET_HIGH`,
 * #14931), 5 pra `max` (`REVIEW_AGENT` + `REVIEW_FLEET_MAX`, ver
 * `buildReviewInstruction`). Usado só pro log de instrumentação (#4252).
 */
function agentCountForEffort(effort) {
  if (effort === "low") return 1;
  if (effort === "high") return REVIEW_FLEET_HIGH.length + 1;
  return REVIEW_FLEET_MAX.length + 1;
}

/**
 * #4252: instrumenta a decisão de effort no run-log — a lacuna descoberta na
 * própria issue ("nada hoje registra qual effort foi resolvido por PR nem
 * quantos agentes rodaram"). Chamado UMA vez, só no entrypoint CLI (não dentro
 * de `resolveEffort`, que fica livre de I/O e é o que a suíte de testes
 * chama diretamente — instrumentar ali obrigaria os ~20 call sites existentes
 * a injetar um logger fake ou passar a escrever de verdade em
 * `data/run-log.jsonl` a cada `npx tsx --test`, incluindo o checkout PRINCIPAL
 * compartilhado quando o teste roda de dentro de um worktree — ver
 * `resolveMainRepoRoot`).
 *
 * Não reusa `scripts/log-event.ts` diretamente: aquele arquivo é um script CLI
 * que faz `process.exit()`/parse de `process.argv` no top-level assim que é
 * importado (sem uma função exportada) — importar de um `.mjs` self-contained
 * (ver docblock do topo do arquivo: "no `scripts/*.ts` imports") executaria
 * esse top-level e potencialmente abortaria o hook inteiro. Em vez disso,
 * replica o MESMO formato de linha JSON (`timestamp, edition, stage, agent,
 * level, message, details`) — ver `LogEvent` em `scripts/log-event.ts`.
 *
 * Fail-soft, igual ao resto do hook: nunca lança, nunca bloqueia a criação da
 * PR nem a instrução de review por falha ao logar (disco cheio, `data/`
 * ausente — worktree sem junction e sem fallback de repo root, etc).
 */
export function logEffortDecision(
  { prUrl, effort, reason },
  { repoRoot = resolveMainRepoRoot(), appendFn = appendFileSync, mkdirFn = mkdirSync } = {},
) {
  try {
    const pr = prUrl?.match(/\/pull\/(\d+)/)?.[1] ?? null;
    const event = {
      timestamp: new Date().toISOString(),
      edition: null,
      stage: null,
      agent: "code-review",
      level: "info",
      message: "effort_resolved",
      details: { pr, effort, motivo: reason, agentes: agentCountForEffort(effort) },
    };
    const logPath = join(repoRoot, "data", "run-log.jsonl");
    mkdirFn(dirname(logPath), { recursive: true });
    appendFn(logPath, JSON.stringify(event) + "\n", "utf8");
  } catch {
    // Swallow everything, same contract as the rest of this file: a logging
    // failure must never block PR creation or the review instruction.
  }
}

/**
 * Monta o additionalContext do hook a partir da URL do PR, effort resolvido e
 * warning opcional. Pure/testável.
 *
 * #4034 (260726): `/code-review` deixou de ser invocável via Skill tool
 * (`disable-model-invocation` — gate de plataforma, não config nossa,
 * confirmado usageCount:462 funcionando por meses antes do flip). A
 * instrução deixou de pedir `/code-review {effort} --comment` (o Skill tool
 * rejeita a chamada) e passa a pedir um dispatch via ferramenta Agent
 * (imune a esse gate, que só afeta Skill), postando os achados como
 * comentários inline na PR. Mesmo mecanismo usado na Fase 1.5 do
 * overnight/develop (`.claude/skills/diaria-overnight/SKILL.md`,
 * `.claude/skills/diaria-develop/SKILL.md`).
 *
 * #4234 (260728): o dispatch passou a usar os agentes do plugin
 * `pr-review-toolkit@claude-plugins-official` — a opção (b) que o #4034 deixou
 * pendente de verificação ("é agente, não comando, então não caiu no gate do
 * code-review; mas confirmar disponibilidade antes de depender dele").
 * Verificado em 260728: registram com nome PREFIXADO pelo plugin
 * (`pr-review-toolkit:code-reviewer`), não `code-reviewer` puro como o plano
 * do #4034 supunha — usar o nome sem prefixo resolve `Agent type not found`.
 *
 * FALLBACK obrigatório: a habilitação viaja no repo (`enabledPlugins` no
 * `.claude/settings.json` versionado), mas os ARQUIVOS do plugin vêm do
 * marketplace por máquina — sessão cloud, clone fresco ou plugin desabilitado
 * resolvem `Agent type ... not found`. Nesse caso a instrução manda cair no
 * `general-purpose` + rubrico inline, que é exatamente o comportamento
 * pré-#4234 (#4057). O caminho degradado é sempre "review pior", nunca
 * "review nenhum em silêncio".
 *
 * Mapeamento de effort: `low` = UM agente (`code-reviewer`); `high` = dois
 * agentes em paralelo (`code-reviewer` + `silent-failure-hunter`, #14931);
 * `max` = fleet paralelo com os 4 analisadores especializados junto. Antes do #4234 os dois
 * efforts mandavam o MESMO rubrico e diferiam só numa frase de profundidade —
 * `max` só a partir dali tem conteúdo próprio.
 *
 * #5304: o desconto do `low` é o NÚMERO DE AGENTES, nunca a profundidade do
 * relatório. Até aqui o ramo `low` também pedia "report only a few
 * high-confidence findings" (herdado do #3326) — um filtro de severidade que
 * Sonnet 5 e Opus 5 passaram a obedecer LITERALMENTE: o agente investiga e
 * acha igual, e então deixa de reportar o que julga abaixo da barra. Precisão
 * sobe, recall MEDIDO cai. Isso era um trade-off aceitável enquanto o
 * consumidor era o editor lendo o resumo; deixou de ser quando o #5251 fez
 * "sem findings de alta confiança" virar a condição de auto-merge, e o #4813
 * fez o `low` pegar todo diff < `EFFORT_DIFF_LINE_THRESHOLD` (a maioria das
 * PRs), não só branch `overnight/*`. A instrução por chamada deixou de
 * reforçar o filtro e passou a pedir cobertura + tag de confiança/severidade,
 * pro ranqueamento ser do consumidor (gate do #5251).
 *
 * ATENÇÃO ao alcance real disto (achado do review da própria PR #5308, #5311):
 * isto NÃO remove o filtro — remove o reforço dele daqui. O system prompt do
 * `pr-review-toolkit:code-reviewer` é um arquivo do MARKETPLACE, fora deste
 * repo (`~/.claude/plugins/.../agents/code-reviewer.md`), e contém
 * literalmente `Only report issues with confidence ≥ 80` e `filter
 * aggressively - quality over quantity`. O que esta instrução consegue é
 * SOBREPOR essa diretiva por especificidade/recência — sobreposição observada
 * funcionando, mas não garantida por nada neste repo, e não coberta pelos
 * testes (que travam a string do hook, nunca o comportamento do agente).
 * Enquanto o #5311 não decidir o encaminhamento, tratar como mitigação
 * parcial, não como problema fechado. Consequência deliberada: o fail-safe `max` de
 * `resolveEffort` (estado indeterminado) passou a custar 5 agentes em vez de
 * 1 — segue valendo a escolha de errar pro lado caro quando o hook não
 * consegue nem determinar o que está revisando, e o caminho é raro.
 */

/**
 * #6732: marcador literal que a sessão deve postar quando a ferramenta Agent
 * NÃO está disponível (a delegação do `hermes-diaria-continuo` roda com
 * `--tools` sem `Agent`/`Task`, de propósito — #6712). Duplicado por STRING
 * (não import) de `scripts/lib/pr-review-authenticity.ts` — este arquivo
 * nunca importa `.ts` do repo (ver o docblock no topo, "Also deliberately
 * self-contained"); `REVIEW_AGENT`, logo abaixo, é definido localmente pelo
 * mesmo motivo, nunca importado de outro módulo (correção de fleet review
 * #6820: a frase anterior lia como "REVIEW_AGENT não tem consumidor
 * nenhum", o que é falso — o teste importa esse export; a intenção sempre
 * foi "nunca importado PARA DENTRO deste arquivo"). Manter as duas pontas em
 * sincronia manual — `scripts/check-pr-review-authenticity.ts` é quem lê
 * este marcador de volta.
 */
export const SELF_REVIEW_MARKER = "<!-- self-review: true -->";

/** Agente primário do review por PR (nome prefixado pelo plugin — ver #4234). */
export const REVIEW_AGENT = "pr-review-toolkit:code-reviewer";

/**
 * Modelo por agente do review, no vocabulário que a ferramenta Agent aceita
 * (`sonnet`/`opus`/`haiku`/`fable` — nunca ID pinado, nunca `effort`: o Agent
 * tool não tem parâmetro de effort, #9003 item 4 / #9043). Tabela do #9003
 * item 3: `code-reviewer` e `silent-failure-hunter` em `opus`; os 3 demais
 * analisadores em `sonnet`.
 */
export const REVIEW_AGENT_MODEL = {
  "pr-review-toolkit:code-reviewer": "opus",
  "pr-review-toolkit:silent-failure-hunter": "opus",
  "pr-review-toolkit:pr-test-analyzer": "sonnet",
  "pr-review-toolkit:comment-analyzer": "sonnet",
  "pr-review-toolkit:type-design-analyzer": "sonnet",
};

/** Analisadores especializados que entram junto SÓ no effort `max` (#4234). */
export const REVIEW_FLEET_MAX = [
  "pr-review-toolkit:silent-failure-hunter",
  "pr-review-toolkit:pr-test-analyzer",
  "pr-review-toolkit:comment-analyzer",
  "pr-review-toolkit:type-design-analyzer",
];

/**
 * #14931: analisador que entra junto com `REVIEW_AGENT` no effort `high`
 * (diff de 500 a 1500 linhas no caminho geral). Subconjunto de
 * `REVIEW_FLEET_MAX`, mesmo modelo da tabela `REVIEW_AGENT_MODEL`.
 */
export const REVIEW_FLEET_HIGH = ["pr-review-toolkit:silent-failure-hunter"];

/**
 * #15868: o review automatizado da PR #15759 viu o `throw` "sem ID da capa" e o
 * classificou como média/P2 sem conferir o contrato da Graph API: o POST
 * `/{video-id}/thumbnails` devolve só `{ "success": true }`, sem `id`. O código
 * exigia um campo inexistente e as fixtures repetiam o mesmo contrato
 * inventado, então os testes passavam sem provar nada sobre a API real.
 * A regra vai em TODO effort (low/high/max e no fallback), junto do tagging de
 * confiança. A mesma regra mora, em português, no `dev-revisor.md` e nos
 * prompts de `hermes/scripts/continuo-pr-review.sh` (o review que errou na
 * #15759) e `opus-daily-diff-review.sh`; o teste de regressão em
 * `test/pr-review-external-api-contract-15868.test.ts` confere fonte oficial,
 * alta confiança e P1 em publicador nos quatro, e a cláusula da fixture no
 * hook, no `dev-revisor` e no review do contínuo. O review diário não a leva
 * de propósito: o diff dele é o acumulado do dia e só vira issue o que tem
 * confiança alta ou média, e fixture sem fonte é P2 de PR, não de range.
 */
export const EXTERNAL_API_CONTRACT_RULE =
  "EXTERNAL API CONTRACT (#15868): when the diff depends on the shape of a response from an external API " +
  "(Graph/Meta, YouTube, Kit, Brevo, Buffer, Cloudflare...), check that shape against the official documentation or " +
  "against a real recorded response, never against the code itself or its test fixtures. A field the code REQUIRES " +
  "(a `throw` or failure path when it is missing) that the documentation does not guarantee is a HIGH-confidence " +
  "finding, at least P1 when the code is a publisher or sender. Also flag, as P2, any test fixture ADDED OR CHANGED in " +
  "this diff whose response shape cites no source (documentation link or captured response): a fixture written from " +
  "the same assumption as the code proves nothing. Include this rule verbatim in the prompt of every agent you dispatch.";

export function buildReviewInstruction(prUrl, effort, warning = null) {
  const effortNote =
    effort === "low"
      ? `at LOW effort (overnight token-discount, #2754/#3322): dispatch ONE Agent, subagent_type \`${REVIEW_AGENT}\`, ` +
        `with \`model: "${REVIEW_AGENT_MODEL[REVIEW_AGENT]}"\` explicit (#2019/#9003; the Agent tool takes no effort parameter). The discount is ONE agent instead of the fleet — it is NOT a shallower report: ` +
        "report every finding, including low-severity ones and ones you are unsure about, and do not filter for " +
        "importance or confidence at this stage"
      : effort === "high"
      ? `at HIGH effort (diff of ${EFFORT_DIFF_LINE_THRESHOLD}-${MAX_EFFORT_DIFF_LINE_THRESHOLD} weighted lines, #14931): dispatch TWO Agents IN PARALLEL — \`${REVIEW_AGENT}\` plus ` +
        `${REVIEW_FLEET_HIGH.join(", ")} — each with its explicit Agent \`model\` (#2019/#9003: ` +
        [REVIEW_AGENT, ...REVIEW_FLEET_HIGH].map((a) => `${a} → "${REVIEW_AGENT_MODEL[a]}"`).join(", ") +
        `; the Agent tool takes no effort parameter), then aggregate their findings. Do NOT dispatch the other fleet ` +
        `analyzers (${REVIEW_FLEET_MAX.filter((a) => !REVIEW_FLEET_HIGH.includes(a)).join(", ")}): they are reserved for MAX effort`
      : `at ULTRACODE / MAXIMUM effort: dispatch the full toolkit fleet IN PARALLEL — \`${REVIEW_AGENT}\` plus ` +
        `${REVIEW_FLEET_MAX.join(", ")} — each with its explicit Agent \`model\` (#2019/#9003: ` +
        [REVIEW_AGENT, ...REVIEW_FLEET_MAX].map((a) => `${a} → "${REVIEW_AGENT_MODEL[a]}"`).join(", ") +
        `; the Agent tool takes no effort parameter), then aggregate their findings`;
  // O caminho degradado tem que preservar a PROFUNDIDADE pedida, não só existir:
  // sem isto, um `max` que caia no fallback (plugin ausente — justamente sessão
  // cloud / clone fresco) produziria instrução idêntica à de `low`, entregando
  // review raso sob o effort mais caro. Vale ainda mais desde que `max` virou o
  // default (#4234): o fallback deixou de ser caminho de exceção.
  const fallbackDepth =
    effort === "low"
      ? ""
      : effort === "high"
      ? " Keep HIGH depth in that degraded path too: read every changed file, not just the diff hunks, and hunt silent failures (swallowed errors, unsafe fallbacks) explicitly."
      : " Keep MAXIMUM depth in that degraded path too: be thorough, read every changed file, not just the diff hunks.";
  const warningNote = warning ? ` [aviso: ${warning}]` : "";
  // #17629: os comandos de postagem que os guards aceitam. `--repo` só fora do
  // studio (o default do helper).
  const prRef = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(prUrl);
  const prNumber = prRef ? prRef[2] : "N";
  const repoFlag = prRef && isForeignRepoPrUrl(prUrl) ? ` --repo ${prRef[1]}` : "";
  const inlineCommand =
    `npx tsx scripts/gh-pr-review-api.ts comment --pr ${prNumber} --path <file> --line <line> --body-file <file.md>${repoFlag}`;
  const generalCommand = `gh pr comment ${prNumber} --body-file <file.md>${repoFlag}`;
  return (
    `A pull request was just created: ${prUrl} — per project policy, review it now. ` +
    "`/code-review` cannot be self-invoked via the Skill tool (platform gate, #4034) — instead, dispatch an Agent " +
    `${effortNote}, over \`git diff\` for this PR's branch vs its base. State that range EXPLICITLY in the prompt — ` +
    "the toolkit agents default to reviewing UNSTAGED changes, which are not this PR. " +
    "Instruct every agent to stay READ-ONLY (no file edits, no `git checkout`/`switch`/`stash`/`reset`, no commits): " +
    "a concurrent session may share this checkout (incidents 260703/260708). " +
    `If a dispatch fails with \`Agent type ... not found\` (plugin \`pr-review-toolkit\` absent — cloud session or ` +
    `fresh clone), fall back to \`general-purpose\` with \`model: "${REVIEW_AGENT_MODEL[REVIEW_AGENT]}"\` explicit (#2019) and an inline review rubric (correctness, ` +
    `simplification/efficiency, test-coverage, security) — never skip the review silently (#4234).${fallbackDepth} ` +
    "Tag every finding with its confidence (alta/média/baixa) and severity (P0..P3): ranking and filtering are a " +
    "SEPARATE downstream step (the auto-merge gate of #5251 reads those tags), never the reviewing agent's job (#5304). " +
    `${EXTERNAL_API_CONTRACT_RULE} ` +
    `Then post the findings as inline PR comments, one per finding, with \`${inlineCommand}\` (from the diaria-studio checkout; ` +
    "`--body-file -` reads stdin), never with a raw `gh api` call (another guard blocks it, #11300/#17629). " +
    `A general (non-inline) comment goes through \`${generalCommand}\`. ` +
    "A scratch file for a comment body (`--body-file`) carries the PR number in its name and is written OUTSIDE the checkout (`$TMPDIR`/`/tmp`), never in the repo root (e.g. `.rev{N}.md`): the shared checkout is swept by the continuo rescue, which would open a spurious PR (#9833). " +
    "Do NOT use cloud `ultra` (it is user-triggered/billed and cannot be self-launched). " +
    "IF the Agent tool is NOT available to you in THIS session (e.g. the `hermes-diaria-continuo` delegation, which " +
    "intentionally omits it, #6712): do not dispatch anything, and do NOT label your own reading of the diff as an " +
    "agent review under any phrasing resembling \"Review automatizado\" — that is exactly the fabrication #6732 " +
    `exists to stop (measured live on PRs #6713/#6715). Instead, read the diff yourself and post a general comment (\`${generalCommand}\`) starting ` +
    `with the literal line \`${SELF_REVIEW_MARKER}\` on its own line, followed by plain prose stating this is a ` +
    "self-review by the PR's own authoring session, with no independent reviewer. The pre-merge gate " +
    "(`scripts/check-pr-review-authenticity.ts`, #6732) reads that marker and treats it as NOT satisfying #5251 — " +
    "the PR stays open for external review (`continuo-pr-review.sh`, `opus-daily-diff-review.sh`, or " +
    "overnight/develop pickup), never merges on a self-review alone." +
    warningNote
  );
}

/**
 * #6298 fix 1: extrai a URL de uma PR REALMENTE CRIADA do `tool_response`,
 * rejeitando falsos-positivos de outros subcomandos `gh` cujo output TAMBÉM
 * contém uma URL `/pull/N` — o caso medido ao vivo é `gh pr comment`, cuja
 * saída é `https://github.com/.../pull/N#issuecomment-<id>` e casava o regex
 * antigo (que só olhava até o número da PR, ignorando o que vem depois). O
 * mesmo formato de sufixo existe para comentário inline de review
 * (`#discussion_r<id>`) e para a review em si (`#pullrequestreview-<id>`) —
 * nenhuma PR recém-criada tem fragmento na própria URL, então qualquer um dos
 * três é prova de que a URL pertence a um COMENTÁRIO/REVIEW, não à criação.
 *
 * Backtracking do regex é bloqueado deliberadamente: sem o `(?!\d)` logo após
 * `\d+`, um motor de regex tentaria encolher o número casado (6282 → 628 →
 * 62 → ...) até achar uma posição onde o `(?!#(?:issuecomment|...))` de
 * negative lookahead passasse — produzindo um match TRUNCADO (`.../pull/628`)
 * em vez de simplesmente falhar. `(?!\d)` garante que só o número COMPLETO é
 * aceito como candidato antes de checar o sufixo; se o sufixo malicioso
 * estiver lá, a tentativa nessa posição falha inteira, sem produzir match
 * parcial.
 */
export function extractCreatedPrUrl(text) {
  if (typeof text !== "string") return null;
  const match = text.match(
    // discussion_r's fragment has NO dash before the digits (`#discussion_r123...`),
    // unlike issuecomment/pullrequestreview (`#issuecomment-123...`) — kept as a
    // separate alternative, not folded into the shared `-\d+` suffix.
    /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?!\d)(?!#(?:issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+))/,
  );
  return match ? match[0] : null;
}

/**
 * #6920: GitHub só reconhece as palavras-chave de auto-close em INGLÊS
 * (close/closes/closed, fix/fixes/fixed, resolve/resolves/resolved). Este
 * projeto escreve corpo de PR em português (`Fecha #N`, `Corrige #N`,
 * `Resolve #N`, `Encerra #N`, flexões incluídas) — o texto declara a
 * intenção, o GitHub não entende, a issue nunca fecha sozinha (achado #6920:
 * 14 de 90 issues abertas, 16%, já resolvidas e mergeadas). Duplicado
 * (não importado de scripts/lib/) pelo mesmo motivo documentado no topo do
 * arquivo: este hook é self-contained de propósito.
 *
 * As duas listas abaixo compartilham o mesmo formato de regex
 * (`\b(?:verbo)\b` seguido, a até 20 chars de distância sem quebra de linha
 * nem outro `#`, do PRIMEIRO `#<número>`) para tratar "Fecha o bug #123" e
 * "Fecha #123" da mesma forma sem também casar "#123 fecha a fase 2 do
 * projeto" (o `#` tem que vir DEPOIS do verbo). #6938: essa folga de 20
 * chars vale só para o PRIMEIRO número — continuar a cauda para um 2º/3º
 * número exige conjunção explícita (`,`/`e`/`and`), nunca só proximidade;
 * sem essa correção, "Fecha #123 — regressão do #456" capturava #456
 * também, mesmo sendo uma referência de leitura, não um 2º fechamento.
 */
const PT_CLOSE_VERBS = [
  "fecha",
  "fecham",
  "fechando",
  "corrige",
  "corrigem",
  "corrigindo",
  "resolve",
  "resolvem",
  "resolvendo",
  "encerra",
  "encerram",
  "encerrando",
];

const EN_CLOSE_KEYWORDS = [
  "close",
  "closes",
  "closed",
  "fix",
  "fixes",
  "fixed",
  "resolve",
  "resolves",
  "resolved",
];

function extractIssueNumbersByVerb(body, verbs) {
  if (typeof body !== "string" || body.length === 0) return [];
  // #6938: o PRIMEIRO `#N` pode estar a até 20 chars soltos do verbo (mesma
  // folga de sempre — sustenta "Fecha o bug #123"), mas a cauda de
  // continuação (2º/3º número) só avança para conjunção EXPLÍCITA
  // (`,`/`e`/`and`) logo em seguida — nunca por proximidade solta. Antes, a
  // mesma folga de 20 chars se repetia a cada número da cauda, o que deixava
  // "Fecha #6935 — regressão do #6930" capturar #6930 também, mesmo sendo
  // uma referência de leitura, não um 2º fechamento.
  const re = new RegExp(
    `\\b(?:${verbs.join("|")})\\b[^\\n#]{0,20}(#\\d+(?:\\s*(?:,|\\be\\b|\\band\\b)\\s*#\\d+)*)`,
    "gi",
  );
  const nums = new Set();
  let match;
  while ((match = re.exec(body)) !== null) {
    const numRe = /#(\d+)/g;
    let numMatch;
    while ((numMatch = numRe.exec(match[1])) !== null) {
      nums.add(Number(numMatch[1]));
    }
  }
  return [...nums];
}

/** Issues que o corpo declara fechar em PORTUGUÊS (`Fecha #N` e variantes). */
export function extractPtCloseIssueNumbers(body) {
  return extractIssueNumbersByVerb(body, PT_CLOSE_VERBS);
}

/** Issues que o corpo já declara fechar com a palavra-chave em INGLÊS que o GitHub reconhece. */
export function extractEnCloseIssueNumbers(body) {
  return extractIssueNumbersByVerb(body, EN_CLOSE_KEYWORDS);
}

/**
 * Computa o texto a ANEXAR ao corpo da PR para que o GitHub feche, ao merge,
 * toda issue que o corpo já declara fechar em português mas ainda não em
 * inglês. Retorna `null` quando nada precisa mudar — corpo sem referência em
 * português (passa intocado), ou issue que já tem a palavra-chave em inglês
 * para o MESMO número (nunca duplica). Nunca REMOVE nem reescreve o texto em
 * português — a issue #6920 é explícita: a forma em português é boa
 * comunicação, o defeito é só a ausência do gatilho que o GitHub entende.
 */
export function computeCloseKeywordAddendum(body) {
  const ptNums = extractPtCloseIssueNumbers(body);
  if (ptNums.length === 0) return null;
  const enNums = new Set(extractEnCloseIssueNumbers(body));
  const missing = ptNums.filter((n) => !enNums.has(n));
  if (missing.length === 0) return null;
  return missing.map((n) => `Closes #${n}`).join("\n");
}

/** Extrai o número da PR de uma URL `https://github.com/{org}/{repo}/pull/{n}`. */
export function extractPrNumberFromUrl(prUrl) {
  const match = /\/pull\/(\d+)/.exec(typeof prUrl === "string" ? prUrl : "");
  return match ? Number(match[1]) : null;
}

/**
 * #10442: script que grava o corpo da PR (REST + releitura pós-escrita, falha
 * alto). Spawnado como subprocesso — nunca importado: este hook é
 * self-contained por design (import estático de `.ts` quebraria o hook inteiro
 * num Node sem type-stripping, ver docblock de `stripQuotedSpans` abaixo).
 * Caminho relativo à raiz do checkout em que a sessão roda (`cwd`), que é onde
 * o `gh` também resolve `{owner}/{repo}`.
 */
export const SAFE_EDIT_SCRIPT = "scripts/lib/gh-pr-safe-edit.ts";

/**
 * #10453: orçamento de tempo do hook. O harness MATA este hook aos
 * `timeout` segundos declarados em `.claude/settings.json` (PostToolUse,
 * `if: "Bash(gh pr create*)"`) — e um hook morto não emite nada: a instrução
 * de review (gate do auto-merge #5251) some em silêncio. Por isso nenhum passo
 * opcional (a escrita do `Closes #N`, #6920/#10442) pode ter timeout próprio
 * maior que o que resta desse orçamento. `HOOK_TIMEOUT_MS` tem paridade
 * travada por teste com o valor do `settings.json`
 * (`test/pr-create-review-hook-budget-10453.test.ts`) — subir um sem o outro
 * quebra o teste.
 */
export const HOOK_TIMEOUT_MS = 15_000;
/** Folga reservada pra montar e emitir o `additionalContext` depois da escrita. */
export const HOOK_OUTPUT_RESERVE_MS = 2_000;
/** Abaixo disto nem tenta escrever: boot do tsx + PATCH + releitura não cabem. */
export const MIN_WRITE_BUDGET_MS = 3_000;

/** Prazo absoluto (epoch ms) até o qual o trabalho opcional pode rodar. */
export function hookDeadline(startedAt) {
  return startedAt + HOOK_TIMEOUT_MS - HOOK_OUTPUT_RESERVE_MS;
}

/** Milissegundos que restam até `deadlineAt` (nunca negativo). */
export function remainingMs(deadlineAt, now = Date.now()) {
  return Math.max(0, deadlineAt - now);
}

/** Teto por chamada `gh`/`git` do hook, antes do orçamento (#10457). */
export const PER_CALL_TIMEOUT_MS = 10_000;

/**
 * #10457: timeout de UMA chamada externa do hook — `min(10s, restante)`.
 * `0` significa "não chame": no Node, `timeout: 0` é SEM limite, então quem
 * recebe `0` tem que pular a chamada, nunca repassá-lo.
 */
export function callTimeoutMs(deadlineAt, now = Date.now()) {
  return Math.min(PER_CALL_TIMEOUT_MS, remainingMs(deadlineAt, now));
}

/**
 * #10461: piso do `git rev-parse` que resolve a raiz do log de effort. Com o
 * orçamento esgotado, `callTimeoutMs` vale 0, `resolveMainRepoRoot` pula o git
 * e cai na pasta do próprio hook — que, numa PR de subagente, é o WORKTREE: o
 * evento `effort_resolved motivo=orcamento_esgotado` (justo o que mais importa
 * registrar) ia pra um `data/run-log.jsonl` que some com o worktree. O piso
 * cabe dentro de `HOOK_OUTPUT_RESERVE_MS` (2s).
 */
export const LOG_ROOT_MIN_TIMEOUT_MS = 500;

/** Timeout do `git rev-parse` do log: `max(callTimeoutMs, piso)` (#10461). */
export function logRootTimeoutMs(deadlineAt, now = Date.now()) {
  return Math.max(callTimeoutMs(deadlineAt, now), LOG_ROOT_MIN_TIMEOUT_MS);
}

/**
 * Grava `body` na PR `num` via `scripts/lib/gh-pr-safe-edit.ts --body-file`
 * (#10442). Antes era `gh pr edit --body`, que esbarra em `projectCards`
 * (Projects classic) e pode sair `exit 0` sem alterar o corpo (#6292) — o
 * hook reportava `applied: true` sem nada gravado. O arquivo do corpo vai pro
 * tmpdir do SO (nunca pra árvore do checkout, item 20 de
 * `context/overnight-dispatch-rules.md`) e é apagado no fim.
 *
 * #10453: roda `node --import tsx` direto (`process.execPath`), sem `npx` nem
 * shell — medido 0,2s de boot contra 0,6-0,7s do `npx tsx` (aquecido), e sem
 * o `npx` tentar baixar o tsx num worktree sem `node_modules` (falha rápido e
 * vira aviso). Sem shell também não há wrapper `.cmd` no Windows (#6777) nem
 * aspas a montar à mão, e o `timeout` mata o próprio processo que escreve, não
 * só um shell intermediário. `timeoutMs` vem do orçamento restante do hook
 * (`remainingMs`), nunca de um valor fixo maior que ele.
 */
export function writePrBodySafe(num, body, { spawnFn = spawnSync, cwd = process.cwd(), timeoutMs = 60_000 } = {}) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "pr-create-review-"));
    const file = join(dir, "body.md");
    writeFileSync(file, body, "utf8");
    const result = spawnFn(
      process.execPath,
      // #10716: o hook só ANEXA marcadores `Closes #N` ao corpo existente,
      // nunca troca o corpo — a recusa do #10698 (corpo que não cita a issue
      // da branch) não se aplica aqui. Sem a flag, branch `*/fix-A-*` com
      // corpo "Fecha #B" teria o anexo recusado e #B não fecharia no merge.
      ["--import", "tsx", SAFE_EDIT_SCRIPT, "--pr", String(num), "--body-file", file, "--allow-missing-issue-marker"],
      {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      },
    );
    if (!result || result.error) {
      return { ok: false, error: String(result?.error?.message ?? result?.error ?? "spawn falhou") };
    }
    if (result.status !== 0) {
      const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
      return { ok: false, error: out.slice(0, 500) || `gh-pr-safe-edit saiu com status ${result.status}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // tmpdir do SO — sobra inofensiva.
      }
    }
  }
}

/**
 * Lê o corpo atual da PR recém-criada via `gh pr view`, computa o addendum
 * (função pura acima) e, se necessário, anexa via `writePrBodySafe` (#10442 —
 * REST + releitura, nunca `gh pr edit --body`). Corrige em vez de reclamar
 * (Passo 2a da #6920) — o texto em português continua sendo o que o humano
 * lê, o `Closes #N` em inglês é só o que falta pro GitHub entender. Nunca
 * lança: qualquer erro (gh indisponível, PR deletada entre create e este
 * passo, JSON malformado) vira `applied: false` — este hook não pode bloquear
 * nem atrasar a criação da PR, que já aconteceu. A falha de ESCRITA, porém,
 * volta como `reason: "write-failed"` + `error`, e o chamador a expõe no
 * contexto da sessão (#10442): sumir em silêncio era o defeito.
 *
 * #10453: `deadlineAt` (epoch ms, default sem prazo) limita leitura e escrita
 * ao que resta do orçamento do hook. Se depois da leitura sobrar menos que
 * `MIN_WRITE_BUDGET_MS`, a escrita nem começa e volta como `write-failed`
 * (o chamador avisa a sessão) — nunca arrisca o hook inteiro por ela.
 * #10457: prazo esgotado antes da leitura, ou leitura cortada pelo timeout
 * encurtado, volta como `reason: "budget-exhausted"` (+ `pr`) — não mais como
 * `"error"`, que o chamador trata como silêncio.
 */
export function ensureCloseKeywords(
  prUrl,
  { execFn = execFileSync, writeFn = writePrBodySafe, deadlineAt = Infinity, now = Date.now } = {},
) {
  let num;
  let addendum;
  let newBody;
  try {
    num = extractPrNumberFromUrl(prUrl);
    if (!num) return { applied: false, reason: "no-pr-number" };
    // windowsHide (#8017) — mesma razão de resolveMainRepoRoot acima.
    const viewTimeout = callTimeoutMs(deadlineAt, now());
    // #10457: prazo esgotado ANTES da leitura tem motivo próprio — não dá pra
    // saber se o corpo cita a issue só em português, e o chamador avisa.
    if (viewTimeout <= 0) return { applied: false, reason: "budget-exhausted", pr: num };
    let body;
    try {
      body = execFn("gh", ["pr", "view", String(num), "--json", "body", "-q", ".body"], {
        encoding: "utf8",
        timeout: viewTimeout,
        windowsHide: true,
      });
    } catch (e) {
      // #10457: leitura cortada pelo timeout encurtado (ETIMEDOUT) ou que
      // terminou com o prazo já vencido = orçamento, não erro comum de leitura.
      if (e?.code === "ETIMEDOUT" || remainingMs(deadlineAt, now()) <= 0) {
        return { applied: false, reason: "budget-exhausted", pr: num };
      }
      throw e;
    }
    addendum = computeCloseKeywordAddendum(body);
    if (!addendum) return { applied: false, reason: "not-needed" };
    newBody = `${body.replace(/\s+$/, "")}\n\n${addendum}\n`;
  } catch {
    return { applied: false, reason: "error" };
  }
  const writeBudget = Math.min(60_000, remainingMs(deadlineAt, now()));
  if (writeBudget < MIN_WRITE_BUDGET_MS) {
    return {
      applied: false,
      reason: "write-failed",
      pr: num,
      addendum,
      error: `sem orçamento de tempo no hook (${writeBudget}ms restantes, mínimo ${MIN_WRITE_BUDGET_MS}ms) — escrita não tentada (#10453)`,
    };
  }
  let write;
  try {
    write = writeFn(num, newBody, { timeoutMs: writeBudget });
  } catch (e) {
    write = { ok: false, error: String(e?.message ?? e) };
  }
  if (!write?.ok) return { applied: false, reason: "write-failed", pr: num, addendum, error: write?.error ?? "sem detalhe" };
  return { applied: true, addendum };
}

/**
 * #10442: aviso pro contexto da sessão quando o `Closes #N` não pôde ser
 * gravado. `null` quando não há nada a avisar (aplicado, desnecessário, ou
 * erro de LEITURA — esse já é fail-soft desde o #6920 e não deixa a PR pior).
 * #10457: `budget-exhausted` (prazo do hook acabou antes/durante a leitura)
 * também avisa — num dia de `gh` lento, "Fecha #N" seria mergeado sem fechar a
 * issue (classe do #10442), e o silêncio escondia isso.
 */
export function closeKeywordWarning(result) {
  if (result?.reason === "budget-exhausted") {
    // #10457: o corpo nem foi lido — não se sabe se precisava do addendum, então
    // o aviso pede a conferência em vez de afirmar que falta o `Closes`.
    return (
      `⚠️ #10457: o orçamento de tempo do hook acabou antes de ler o corpo da PR #${result.pr}, ` +
      `então NÃO foi conferido se ela cita a issue só em português ("Fecha #N" etc. — o GitHub não ` +
      `fecha a issue sem "Closes #N", #6920). Confira o corpo e, se faltar, anexe à mão: ` +
      `npx tsx scripts/lib/gh-pr-safe-edit.ts --pr ${result.pr} --body-file {arquivo no scratchpad}.`
    );
  }
  if (!result || result.reason !== "write-failed") return null;
  return (
    `⚠️ #10442: o corpo desta PR cita a issue só em português e o hook NÃO conseguiu anexar ` +
    `"${result.addendum}" (o GitHub não fecha a issue sem ele). Anexe à mão: ` +
    `npx tsx scripts/lib/gh-pr-safe-edit.ts --pr ${result.pr} --body-file {arquivo no scratchpad}. ` +
    `Erro: ${result.error}`
  );
}

/**
 * #6298 fix 2: reconfere se o comando que gerou este `PostToolUse` é de fato
 * um `gh pr create` — o `if: "Bash(gh pr create*)"` de `.claude/settings.json`
 * é o filtro documentado (ver cabeçalho do arquivo), mas a issue #6298
 * observou o hook disparar mesmo assim para um `gh pr comment` isolado, sem
 * confirmar a causa raiz na camada do harness. Em vez de confiar só nesse
 * `if`, o hook reconfere o próprio `payload.tool_input.command`.
 *
 * `stripQuotedSpans`/o regex de âncora são DUPLICADOS (não importados) de
 * `.claude/hooks/block-gh-pr-merge-subagent.mjs` (`stripQuotedSpans` +
 * `isGhPrMergeCommand`), que resolve exatamente a mesma classe de problema
 * pra `gh pr merge`: distinguir um comando REAL (início da string, ou depois
 * de separador `&&`/`;`/`|`/`||`/newline) de uma MENÇÃO à mesma string dentro
 * de aspas (ex: um `--body`/`--title` citando "gh pr create" como texto,
 * inclusive o PRÓPRIO corpo desta issue #6298, que cita o comando exato).
 * Duplicar em vez de importar é o padrão já estabelecido entre os dois hooks
 * — ambos são self-contained por design (nenhum import de `scripts/*.ts`,
 * ver docblock do topo deste arquivo: um import estático de `.ts` quebraria o
 * hook inteiro, silenciosamente, num Node sem type-stripping nativo). Manter
 * os dois em sincronia à mão; cada lado tem seu próprio arquivo de teste.
 */
export { stripQuotedSpans };

/**
 * Classifica `command` quanto a ser (ou não) um `gh pr create` REAL — só no
 * início da string ou depois de separador de comando (`&&`/`;`/`|`/`||`/
 * newline). Ver docstring de `stripQuotedSpans` acima para o porquê da
 * duplicação da lógica de parsing com `isGhPrMergeCommand`.
 *
 * **Finding do fleet review pós-#6298 (confiança alta, P2):** este espelho de
 * `isGhPrMergeCommand` reusava também o CONTRATO boolean dele — mas a
 * polaridade em que os dois são consumidos é OPOSTA. Em
 * `block-gh-pr-merge-subagent.mjs`, `false` no comando ausente implementa
 * fail-OPEN corretamente sozinho (nenhum bloqueio por falta de dado). Aqui, o
 * fail-safe correto é o INVERSO — comando ausente tem que continuar
 * permissivo (emitir a instrução) —, então antes desta mudança o call site
 * (`shouldEmitReviewInstruction`) precisava de um `typeof command ===
 * "string" &&` só pra não deixar esta função decidir sozinha sobre um dado
 * que ela não tinha. Um `false` sozinho não distinguia "sei que NÃO é `gh pr
 * create`" de "não sei, o campo não veio" — quem carregava essa distinção era
 * o call site, não o contrato da função; "simplificar" removendo o `typeof`
 * (parece redundante à primeira vista, já que a função trata non-string)
 * inverteria o fail-safe e reabriria o #6298.
 *
 * Por isso o retorno deixou de ser boolean: três estados explícitos,
 * `"create"` | `"not-create"` | `"unknown"` (comando ausente/não-string) — o
 * chamador trata `"unknown"` como permissivo SEM precisar checar `typeof`
 * primeiro (ver `resolveEmitDecision`/`shouldEmitReviewInstruction` abaixo).
 * `isGhPrMergeCommand` no hook irmão continua boolean de propósito (sua
 * polaridade de fail-open já está correta como boolean) — os dois NÃO são
 * mais contract-idênticos, só compartilham `stripQuotedSpans`/o regex de
 * âncora, que seguem sincronizados à mão como antes.
 */
export function isGhPrCreateCommand(command) {
  if (typeof command !== "string") return "unknown";
  // #13550: leitura pela posição de comando, compartilhada com os guards
  // PreToolUse — `GH_TOKEN=x gh pr create`, `env … gh pr create`, `(… gh pr
  // create)`, `make & gh pr create` respondiam "not-create" e a PR saía sem
  // o review automático.
  return runsGhPrCreate(command) ? "create" : "not-create";
}

/**
 * Regex só de DETECÇÃO (não de extração) de uma URL de PR com fragmento de
 * comentário/review — usado só por `resolveEmitDecision` pra distinguir a
 * razão (a) "não há URL de PR nenhuma" de (b) "há URL, mas é de
 * comentário/review", quando `extractCreatedPrUrl` já devolveu `null` pras
 * duas. Deliberadamente mais simples que o regex de extração (sem o guard
 * anti-backtracking `(?!\d)`): aqui só interessa SE existe, nunca o valor
 * exato capturado.
 */
const PR_URL_WITH_COMMENT_FRAGMENT_RE =
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+#(?:issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+)/;

/**
 * Finding do fleet review pós-#6298 (confiança alta, P2): `shouldEmitReviewInstruction`
 * devolvia `null` pra três razões indistinguíveis — (a) não há URL de PR na
 * saída, (b) a URL é de comentário/review, (c) o comando não é `gh pr
 * create` — e o call site de produção (`if (prUrl) {...}` sem `else`) nunca
 * observava qual. Uma supressão CORRETA (b, comentário) e uma potencialmente
 * INCORRETA (c, edge case de comando não reconhecido classificando errado
 * uma PR genuína) produziam o mesmo silêncio. Isso importa porque a #6298
 * registra que a causa raiz na camada do harness nunca foi confirmada — é
 * exatamente esse tipo de silêncio que vai precisar ser diagnosticado nesse
 * cenário de novo.
 *
 * `resolveEmitDecision` é o núcleo decisório completo, com o motivo explícito
 * — `reason` é `"no_pr_url"` | `"comment_or_review_url"` |
 * `"not_gh_pr_create"` | `"ok"`. `shouldEmitReviewInstruction` (abaixo) segue
 * existindo como wrapper fino só com `.prUrl`, pra não quebrar quem só
 * precisa saber SE deve disparar.
 */
export function resolveEmitDecision(toolResponseText, command) {
  const prUrl = extractCreatedPrUrl(toolResponseText);
  if (!prUrl) {
    const text = typeof toolResponseText === "string" ? toolResponseText : "";
    const reason = PR_URL_WITH_COMMENT_FRAGMENT_RE.test(text) ? "comment_or_review_url" : "no_pr_url";
    return { prUrl: null, reason };
  }
  const commandState = isGhPrCreateCommand(command);
  if (commandState === "not-create") return { prUrl: null, reason: "not_gh_pr_create" };
  return { prUrl, reason: "ok" };
}

/**
 * #10618 — `true` quando a URL do PR criado é de um repo que NÃO é o
 * diaria-studio (#11482: qualquer repo, não só os de `issue_repos` — ex.:
 * `vjpixel/fluxo-criativo`). Só decide se o conserto de `Closes #N`
 * (`ensureCloseKeywords`, convenção de issues do diaria-studio) roda — o
 * review automatizado dispara em PR de qualquer repo. URL ilegível →
 * `false` (regra do diaria-studio).
 */
export function isForeignRepoPrUrl(prUrl) {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/i.exec(
    typeof prUrl === "string" ? prUrl.trim() : "",
  );
  return m ? isForeignRepo(m[1], ANY_NON_STUDIO_REPO) : false;
}

/**
 * Decisão pura combinando os dois fixes do #6298: existe uma URL de PR
 * genuinamente criada (fix 1) E, quando o comando está disponível no payload,
 * ele de fato é um `gh pr create` (fix 2)? Retorna a URL a usar, ou `null`
 * quando não deve disparar. Wrapper fino sobre `resolveEmitDecision` — ver lá
 * pro motivo da supressão, quando precisar dele.
 *
 * **Direção do fail-safe, deliberada:** este hook é `PostToolUse` e nunca
 * pode bloquear nada — só ADICIONA contexto. Errar para "não disparou" custa
 * uma PR sem review, o que é PIOR que um review a mais (o custo que motivou
 * a #6298). Por isso `command` ausente do payload (campo não populado —
 * formato de payload mais antigo, ou falha de extração) degrada para
 * PERMISSIVO via `isGhPrCreateCommand` resolvendo `"unknown"` (nunca
 * `"not-create"`): decide só pela URL, exatamente como o comportamento
 * pré-#6298. Só quando o comando está presente E resolve `"not-create"` é
 * que o fix 2 nega o disparo — nunca por ausência do campo.
 */
export function shouldEmitReviewInstruction(toolResponseText, command) {
  return resolveEmitDecision(toolResponseText, command).prUrl;
}

/**
 * Finding do fleet review pós-#6298 (confiança alta, P2, mesmo achado de
 * `resolveEmitDecision`): loga a RAZÃO de uma supressão em
 * `data/run-log.jsonl` (mesmo arquivo/formato de `logEffortDecision`,
 * message `review_instruction_suppressed`) — sem isto, os 3 motivos de
 * `shouldEmitReviewInstruction` devolver `null` continuavam indistinguíveis
 * do lado de fora, mesmo com `resolveEmitDecision` já os separando
 * internamente. Chamado pelo entrypoint CLI quando
 * `shouldLogSuppressedReviewInstruction` (abaixo) aprova: `not_gh_pr_create` e
 * `comment_or_review_url` sempre, `no_pr_url` só quando o comando é (ou pode
 * ser) um `gh pr create` — desde o #14046; antes era todo `reason !== "ok"`,
 * e o `no_pr_url` de cada Bash comum virou 57% do run-log.
 *
 * Fail-soft, mesmo contrato de `logEffortDecision`: uma falha ao logar nunca
 * pode propagar nem bloquear o hook. `command` é truncado (500 chars) antes
 * de gravar — evita inflar `run-log.jsonl` com um `--body` de PR gigante.
 */
export function logSuppressedReviewInstruction(
  { reason, command },
  { repoRoot = resolveMainRepoRoot(), appendFn = appendFileSync, mkdirFn = mkdirSync } = {},
) {
  try {
    const event = {
      timestamp: new Date().toISOString(),
      edition: null,
      stage: null,
      agent: "code-review",
      level: "info",
      message: "review_instruction_suppressed",
      details: {
        reason,
        command: typeof command === "string" ? command.slice(0, 500) : null,
      },
    };
    const logPath = join(repoRoot, "data", "run-log.jsonl");
    mkdirFn(dirname(logPath), { recursive: true });
    appendFn(logPath, JSON.stringify(event) + "\n", "utf8");
  } catch {
    // Swallow everything, same contract as logEffortDecision above.
  }
}

/**
 * #14046 — decide se uma supressão vale uma linha no run-log. O hook roda em
 * TODO Bash de toda sessão, e `no_pr_url` é o desfecho de quase todos (`ls`,
 * `git status`, `npx tsx …`): medido em 25/11/2026, 1.693 de 3.000 linhas do
 * `data/run-log.jsonl` eram esse ruído, e só 1 delas vinha de um `gh pr
 * create`. O caso que o #6298 quer diagnosticar é o `gh pr create` que não
 * devolveu URL reconhecível, então `no_pr_url` só loga quando o comando é (ou
 * pode ser) um create: `"create"`, ou `"unknown"` (campo `command` ausente do
 * payload, a mesma lacuna de observabilidade do #6298). `not_gh_pr_create` e
 * `comment_or_review_url` seguem sempre logados: só acontecem quando a saída
 * traz uma URL de PR, o que é raro e é justo o sinal de diagnóstico.
 *
 * Risco aceito na issue: `gh pr create` disparado por subprocesso (#8158) que
 * não devolve URL nenhuma deixa de deixar rastro.
 */
export function shouldLogSuppressedReviewInstruction(reason, command) {
  if (reason === "ok") return false;
  if (reason !== "no_pr_url") return true;
  return isGhPrCreateCommand(command) !== "not-create";
}

// #2019: CLI guard — só roda o corpo do hook quando este arquivo é o entrypoint
// (nunca ao ser importado por test/pr-create-review-hook.test.ts).
const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  // #10453: relógio do orçamento começa no boot do hook, não no fim do stdin.
  const HOOK_STARTED_AT = Date.now();
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const payload = JSON.parse(data || "{}");
      const resp =
        typeof payload.tool_response === "string"
          ? payload.tool_response
          : JSON.stringify(payload.tool_response ?? "");
      const command = payload.tool_input?.command;
      const { prUrl, reason: emitReason } = resolveEmitDecision(resp, command);
      if (prUrl) {
        // #5156: repassa o session_id deste hook (a sessão que rodou `gh pr create`)
        // pra resolveEffort — permite que isOvernightRoundActive discrimine
        // marker com session_id sem quebrar o caminho default (marker sem
        // session_id ignora o argumento).
        // #10453: o effort (necessário pra instrução de review) vem PRIMEIRO;
        // a escrita do Closes, opcional, só usa o que sobrar do orçamento.
        // #10457: o próprio resolveEffort também respeita o prazo (cada
        // chamada gh/git com min(10s, restante); sem tempo → `max`).
        const deadlineAt = hookDeadline(HOOK_STARTED_AT);
        const { effort, warning, reason } = resolveEffort(prUrl, undefined, undefined, payload.session_id, {
          deadlineAt,
        });
        // #10457: o `git rev-parse` do log também é limitado ao prazo —
        // com piso (#10461), senão orçamento esgotado grava o log no worktree.
        logEffortDecision(
          { prUrl, effort, reason },
          { repoRoot: resolveMainRepoRoot(execFileSync, logRootTimeoutMs(deadlineAt)) },
        ); // #4252
        // #6920: corrige "Fecha #N" (não reconhecido pelo GitHub) anexando
        // "Closes #N" — melhor esforço, nunca bloqueia o resto do hook se
        // falhar (fail-soft dentro de ensureCloseKeywords) e, desde o #10453,
        // limitado ao prazo do hook pra nunca impedir a instrução de review.
        // #10618: o review automatizado vale pra PR de qualquer repo, mas o
        // conserto do "Closes #N" lê a convenção de issues do diaria-studio —
        // em PR de outro repo (ex: vjpixel/diaria-design) não roda.
        const closeWarning = isForeignRepoPrUrl(prUrl)
          ? null
          : closeKeywordWarning(ensureCloseKeywords(prUrl, { deadlineAt }));
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext:
                (closeWarning ? `${closeWarning}\n\n` : "") + buildReviewInstruction(prUrl, effort, warning),
            },
          }),
        );
      } else {
        // Fleet review pós-#6298 (finding #2): torna a supressão observável —
        // ver docstring de logSuppressedReviewInstruction acima. #14046: o
        // `no_pr_url` de um Bash qualquer não vai pro log.
        if (shouldLogSuppressedReviewInstruction(emitReason, command)) {
          logSuppressedReviewInstruction({ reason: emitReason, command });
        }
      }
    } catch (err) {
      // A hook that errors must not block the PR creation, but it warns (#17625).
      warnHookFailure("pr-create-review", err, { effect: "a instrução de review não foi injetada" });
    }
  });
}
