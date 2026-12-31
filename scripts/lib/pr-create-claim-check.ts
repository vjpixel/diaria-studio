/**
 * scripts/lib/pr-create-claim-check.ts (#15122)
 *
 * Parte do preflight do `gh pr create` (`scripts/check-pr-create-preflight.ts`)
 * que recusa a PR de uma issue reivindicada por OUTRA sessão.
 *
 * Incidente (08/12/2026): a #15090 estava reivindicada pela rodada overnight
 * 261208b (registro `claim-issue` e comentário `diaria-claim`, 18:32 UTC). Às
 * 18:48 UTC uma sessão interativa abriu a PR #15116 para a mesma issue, e a
 * #15117 da rodada ficou em draft: implementação paga duas vezes. O
 * `claim-issue` antes de implementar era regra em prosa (#5751); este guard a
 * confere no último instante em que ainda dá para parar, antes de a PR existir.
 *
 * Sinais lidos (os mesmos de `check-pre-dispatch-claim.ts`, menos a PR aberta):
 * - `session-registry` (`isIssueClaimedByOther`, janela de retenção de 24h);
 * - marcador `diaria-claim` nos comentários da issue (atravessa máquina na hora).
 *
 * Claim do registro já solta (#15435): a cópia local de `data/sessions/` só
 * reflete o `unclaim-issue` de outra máquina quando o Drive sincroniza. Se o
 * GitHub tem um `diaria-claim-release` da mesma sessão posterior à claim (ou o
 * log de lifecycle mostra a sessão encerrada depois dela), a claim local não
 * barra a PR; vira aviso (`registryClaimReleasedReason`).
 *
 * Identidade da sessão que abre a PR — as DUAS contam como próprias:
 * 1. `DIARIA_PREFLIGHT_SESSION_ID` no ambiente (o hook repassa o
 *    `session_id` do payload);
 * 2. a claim de worktree viva do checkout (`claim-worktree`, item 3 de
 *    `context/overnight-dispatch-rules.md`), que todo subagente de rodada grava.
 * Sessão que trocou de id depois de reivindicar (fork, `/clear`, resume) chega
 * com o id novo no payload e o antigo na claim de worktree: claim de qualquer
 * um dos dois não é "outra sessão" (review da PR #15176).
 *
 * Direção de falha: só recusa quando a identidade da sessão é conhecida e
 * outra sessão segura a issue. Sem identidade, uma claim encontrada vira aviso
 * (pode ser a da própria sessão). Erro de leitura (registro ilegível, `gh` que
 * falha) vira aviso: o guard nunca trava uma PR por não conseguir ler.
 *
 * Este módulo é puro; o I/O fica no CLI.
 */

/** Teto de issues conferidas por PR (cada uma custa uma chamada ao `gh`). */
export const MAX_CLAIM_CHECK_ISSUES = 10;

/**
 * Issue da branch: as de rodada (`overnight/fix-N-slug`, `develop/fix-N`,
 * `develop/blast-N`, `continuo/fix-N-slug`) e a forma de sessão comum
 * `fix/N-slug` (a do incidente, `fix/15090-gemini-padrao`).
 */
const BRANCH_ISSUE_RE = /(?:^|\/)(?:fix|blast)[-/](\d+)(?:[-_/]|$)/;

/** Pura: número da issue embutido no nome da branch, ou `null`. */
export function issueFromBranch(branch: string | null | undefined): number | null {
  if (typeof branch !== "string") return null;
  const m = BRANCH_ISSUE_RE.exec(branch);
  return m ? Number(m[1]) : null;
}

/**
 * Pura: issues que a PR fecha (`Closes #N` do corpo, via o extrator do
 * repo) mais a da branch, sem repetição e SEM teto: quem corta precisa
 * saber que cortou (#17994).
 */
export function allPrClaimIssues(closing: readonly number[], branch: string | null | undefined): number[] {
  const out: number[] = [];
  const fromBranch = issueFromBranch(branch);
  for (const n of [...closing, ...(fromBranch === null ? [] : [fromBranch])]) {
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Pura: `allPrClaimIssues` até `MAX_CLAIM_CHECK_ISSUES`. */
export function prClaimIssues(closing: readonly number[], branch: string | null | undefined): number[] {
  return allPrClaimIssues(closing, branch).slice(0, MAX_CLAIM_CHECK_ISSUES);
}

export interface ClaimHolder {
  sessionId: string;
  kind: string;
  /** Onde a claim foi vista. */
  source: "registry" | "github";
  /** Máquina, quando conhecida. */
  host?: string;
  /** Desde quando (ISO), quando conhecido. */
  at?: string;
}

export interface IssueClaimLookup {
  issue: number;
  /** Sessões (outras que a própria, quando ela é conhecida) que seguram a issue. */
  holders: ClaimHolder[];
  /** Falhas de leitura de algum sinal (fail-open: viram aviso). */
  errors: string[];
}

export interface PrCreateClaimInput {
  lookups: IssueClaimLookup[];
  /** `session_id` de quem abre a PR; `null` = não identificado. */
  ownSessionId: string | null;
  /** De onde veio a identidade (`env`, `claim de worktree`). */
  ownSessionSource?: string | null;
  /** Todas as identidades próprias (além de `ownSessionId`): holder com qualquer uma delas não é "outra sessão". */
  ownSessionIds?: readonly string[];
}

export interface PrCreateClaimResult {
  deny: string[];
  warn: string[];
}

export interface RegistryClaimSupersedeInput {
  /** `claimed_issues_at[N]` da cópia local do registro (1ª reivindicação), quando existe. */
  registryClaimAt?: string | null;
  /** `at` mais recente do marcador `diaria-claim` da mesma sessão nesta issue. */
  githubClaimAt?: string | null;
  /** `at` mais recente do marcador `diaria-claim-release` da mesma sessão nesta issue. */
  githubReleaseAt?: string | null;
  /** Fim da sessão no log de lifecycle (`endedSessionsFromLifecycle`), quando registrado. */
  endedAt?: string | null;
}

const validMs = (iso: string | null | undefined): number | null => {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/**
 * Pura (#15435): a claim que a cópia LOCAL de `data/sessions/` mostra já foi
 * solta? Devolve o motivo (texto curto) ou `null` quando ela segue valendo.
 *
 * Incidente (12/12/2026, #15389): a overnight do 300 soltou a claim com
 * `unclaim-issue` + `check-pre-dispatch-claim.ts --release`, mas o `gh pr create`
 * da sessão do Neo foi barrado porque o arquivo da overnight em `data/sessions/`
 * ainda não tinha sincronizado pelo Drive. O release no GitHub chega na hora.
 *
 * Referência da claim: `registryClaimAt` (quando a cópia local o tem), senão o
 * `githubClaimAt` da mesma sessão. Sem referência nenhuma, a claim segue
 * valendo (não dá para saber se o release é desta claim ou de uma anterior).
 * Release no GitHub ou fim no lifecycle com `at` igual ou posterior à
 * referência soltam a claim; release ANTERIOR (a sessão reivindicou de novo
 * depois) não solta.
 */
export function registryClaimReleasedReason(input: RegistryClaimSupersedeInput): string | null {
  const ref = validMs(input.registryClaimAt) ?? validMs(input.githubClaimAt);
  if (ref === null) return null;
  const rel = validMs(input.githubReleaseAt);
  if (rel !== null && rel >= ref) return `release no GitHub em ${input.githubReleaseAt}`;
  const end = validMs(input.endedAt);
  if (end !== null && end >= ref) return `sessão encerrada no log de lifecycle em ${input.endedAt}`;
  return null;
}

function describeHolders(holders: readonly ClaimHolder[]): string {
  const bySession = new Map<string, ClaimHolder[]>();
  for (const h of holders) bySession.set(h.sessionId, [...(bySession.get(h.sessionId) ?? []), h]);
  return [...bySession.entries()]
    .map(([sid, hs]) => {
      const first = hs[0];
      const where = [...new Set(hs.map((h) => (h.source === "github" ? "comentário diaria-claim" : "session-registry")))].join(" + ");
      const host = hs.find((h) => h.host)?.host;
      const at = hs.find((h) => h.at)?.at;
      return `sessão ${sid} (${first.kind}${host ? ` em ${host}` : ""}${at ? `, desde ${at}` : ""}; via ${where})`;
    })
    .join("; ");
}

/** Pura: o que negar e o que só avisar sobre as claims das issues da PR. */
export function decidePrCreateClaims(input: PrCreateClaimInput): PrCreateClaimResult {
  const deny: string[] = [];
  const warn: string[] = [];
  const own = input.ownSessionId && input.ownSessionId.trim() !== "" ? input.ownSessionId : null;
  for (const l of input.lookups) {
    for (const e of l.errors) warn.push(`[#15122] claim da #${l.issue} não conferida (${e}): confira à mão com session-registry.ts is-claimed antes de seguir`);
    const holders = own ? l.holders.filter((h) => h.sessionId !== own && !(input.ownSessionIds ?? []).includes(h.sessionId)) : l.holders;
    if (holders.length === 0) continue;
    const who = describeHolders(holders);
    if (own) {
      deny.push(
        `[#15122] a #${l.issue} está reivindicada por outra sessão: ${who}. Esta PR sai da sessão ${own} (${input.ownSessionSource ?? "identidade informada"}). ` +
          "Abrir a PR duplica o trabalho da sessão dona. Pare e combine com ela; se a claim é órfã (sessão encerrada), " +
          "a dona solta com session-registry.ts unclaim-issue (que também posta o release no GitHub).",
      );
    } else {
      warn.push(
        `[#15122] a #${l.issue} está reivindicada: ${who}. Não deu para identificar a sessão desta PR (sem claim de worktree viva ` +
          "nem DIARIA_PREFLIGHT_SESSION_ID). Se a claim não é desta sessão, não abra a PR: o trabalho está com a sessão dona.",
      );
    }
  }
  return { deny, warn };
}
