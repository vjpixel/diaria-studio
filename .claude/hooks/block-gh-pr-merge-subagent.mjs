// PreToolUse hook — bloqueia `gh pr merge` quando a chamada vem de um
// SUBAGENTE implementador de `/diaria-overnight`/`/diaria-develop`/
// `/diaria-continuo`, nunca do coordenador top-level dessas rodadas (#5716).
//
// Incidente de origem (2ª ocorrência — a 1ª foi #4740, incidente 260806b):
// sessão `/diaria-develop 260819d`, PR #5713. O subagente implementador leu
// a Regra 11 de `context/overnight-dispatch-rules.md` ("nenhum subagente
// implementador espera CI, roda fleet review, ou chama `gh pr merge` por
// conta própria — isso é trabalho do coordenador top-level"), e a violou
// mesmo assim: mergeou o próprio PR enquanto um fixer despachado pelo
// coordenador ainda escrevia o teste de regressão que fechava o último
// achado do fleet review. O fix entrou em master sem cobertura. A regra
// existia só como prosa — nenhum hook impedia a chamada. Este hook fecha essa
// lacuna mecanicamente.
//
// Mecanismo: `scripts/lib/session-registry.ts` (write-side usado pelas 3
// skills via `register --kind overnight|develop|continuo`) grava um arquivo
// por sessão COORDENADORA ativa em `data/sessions/{kind}-{tag}-{sessionId}.json`.
// Subagentes implementadores despachados via `Agent` NUNCA chamam esse
// `register` (não são as skills `/diaria-overnight`/`/diaria-develop`/
// `/diaria-continuo` — são subagentes ad-hoc lendo um prompt de dispatch).
//
// **CORREÇÃO (#7712, 09/09/2026) — a premissa abaixo, que este docblock
// afirmava até aqui, é FALSA e foi medida diretamente:** um subagente
// despachado via ferramenta `Agent` com `isolation: "worktree"` NÃO roda com
// `session_id` próprio — herda o MESMO `session_id` do coordenador que o
// despachou. Medido de 4 formas independentes e concordantes em 09/09/2026
// (issue #7712): (1) `claim-issue` de um subagente aterrissando no record
// JÁ EXISTENTE da sessão-mãe em vez de criar um novo; (2) ausência de novo
// record após despachar subagentes via `Agent`; (3) `is-claimed` se
// auto-excluindo da própria claim da coordenadora (só explicável por
// identidade compartilhada); (4) leitura DIRETA do valor `--session-id`
// injetado no processo real de um subagente — o valor lido foi literalmente
// o `session_id` da sessão coordenadora, não um id distinto.
//
// Consequência: `session_id` sozinho NUNCA discriminou "é a coordenadora" de
// "é um subagente dela" pela ferramenta `Agent` com `isolation: "worktree"`
// — um subagente implementador aparecia a este guard como a própria
// coordenadora e passava pelo bloqueio (o furo de origem do #5716/#4740/
// #5713, agora confirmado, não só temido). O fix: `isCallerInLinkedWorktree`
// abaixo, um SEGUNDO sinal independente de `session_id` — coordenadora nunca
// roda de dentro de um worktree vinculado, só subagente roda; ver seu
// docblock pro mecanismo e uma nota importante sobre POR QUE ele usa
// `payload.cwd` e não o cwd do processo deste próprio hook.
//
// `block-askuserquestion-overnight-autonomous.mjs` e `pr-create-review.mjs`
// comparam o mesmo `payload.session_id` contra um marker/registro — mas
// pelo que a medição acima mostra, os dois continuam corretos: um subagente
// que herda o `session_id` da rodada overnight SENDO bloqueado de
// `AskUserQuestion` (o primeiro) ou tendo o PR dele tratado como parte da
// MESMA rodada overnight pro cálculo de effort (o segundo) é exatamente o
// comportamento desejado — os dois erravam na premissa, não no resultado.
// Só este guard tinha uma AÇÃO (merge) que a identidade compartilhada
// deixava passar quando devia bloquear — por isso só ele precisou do 2º
// sinal.
//
// Esse fato dá o discriminador: se existe pelo menos uma rodada
// overnight/develop/continuo ATIVA registrada (`data/sessions/*.json`) e o
// `session_id` da chamada ATUAL não é o de NENHUMA dessas sessões
// registradas, a chamada não pode ser do coordenador dessa(s) rodada(s) — só
// pode ser um subagente despachado por ela (ou, no pior caso, outra sessão
// interativa não-relacionada rodando em paralelo na mesma máquina, ver
// "Trade-off aceito" abaixo). Bloqueia.
//
// Nenhuma rodada ativa registrada → nunca bloqueia: é o caminho de uma sessão
// interativa comum, que o #5251 já autoriza a mergear sozinha sem confirmação
// (`gh pr merge` de sessão interativa nunca passa por `register`).
//
// `session_id` da chamada ATUAL bate com algum registro ativo → é o próprio
// coordenador mergeando (ex: overnight/develop encerrando um ciclo depois do
// Gate 2) → permite, **exceto duas exceções pós-#6296** (achado do fleet
// review #6303, Finding O — o resumo acima descrevia uma regra binária que o
// guard deixou de implementar):
//   - o merge lock DO REPO DO PR (`data/sessions/` + `mergeLockFileName(repo)`
//     de `lib/gh-target-repo.mjs` — `.merge-lock.json` é o do diaria-studio,
//     #10618; comando que mexe em mais de um repo confere TODOS) está na mão de OUTRA
//     coordenadora → bloqueia mesmo sendo coordenadora registrada (há
//     contenção real entre duas rodadas, ver `shouldBlockGhPrMerge`);
//   - concessão de janela (`merge_grant`, #6296) viva pra uma sessão
//     NÃO-coordenadora → permite mesmo ela não batendo com nenhum registro
//     ativo — é o caminho legítimo da sessão interativa, ver
//     `readLiveMergeGrantFor` abaixo.
//

// Trade-off aceito (documentado, não escondido): este guard não distingue
// "subagente desta rodada" de "outra sessão interativa não-relacionada rodando
// em paralelo na mesma máquina enquanto uma rodada overnight/develop está
// ativa" — ambas têm `session_id` ausente do registro. Diferente dos hooks
// irmãos (que preferem fail-open sempre — permitir na dúvida), este guard
// prefere bloquear na dúvida: o custo de um falso positivo aqui é a PR ficar
// aberta esperando um merge manual (retomável, sem dano); o custo de um falso
// negativo é exatamente o incidente que gerou a #5716 (merge sem review do
// coordenador, dano real e mensurável). Ver item 2 da issue #5716 ("expor
// subagente ainda vivo") — não implementado aqui, seria mitigação
// complementar, não substituto deste guard.
//
// Fail-open só nos casos onde não dá pra avaliar o risco de forma alguma:
// `session_id` da chamada ausente do payload (não dá pra comparar contra
// nada — bloquear aqui seria travar QUALQUER Bash sem session_id, inclusive
// de sessões legítimas), leitura de `data/sessions/` falhando (diretório
// ausente, erro de I/O, JSON malformado — cai em "nenhuma rodada ativa
// detectada", que já é fail-open por construção), ou qualquer exceção neste
// hook.
//
// Self-contained (nenhum import de `scripts/*.ts`): mesma razão documentada
// em `pr-create-review.mjs` — um import estático de `.ts` quebra o hook
// inteiro, silenciosamente, num Node sem type-stripping nativo. A leitura de
// `data/sessions/*.json` é DUPLICADA (não importada) de
// `scripts/lib/session-registry.ts` (`listActiveSessions`) — versão mínima,
// só o necessário pra este guard (ignora `stale`/heartbeat soft-threshold,
// campos de fase, merge lock; usa só `kind`+`sessionId`+idade absoluta).
//
// Schema do hook `PreToolUse`: mesmo contrato dos hooks irmãos — JSON no
// stdin com `session_id`/`tool_name`/`tool_input`, saída
// `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision:
// "deny", permissionDecisionReason: "..." } }` em stdout com exit 0 pra
// bloquear; nenhuma saída pra permitir (equivalente a "defer").
//
// Falso positivo conhecido (#16915; aceito pelo editor em 27/12/2026, sem
// conserto): `cat` com heredoc de delimitador entre aspas e vários `$(` sem
// fechar no corpo (ex.: citados entre crases na prosa; 6 já bastam), seguido de
// qualquer outro comando na mesma chamada, estoura a profundidade do detector e
// conta como merge, mesmo sem o comando de merge. Contorno: gravar o arquivo
// pela ferramenta Write e rodar o resto em outra chamada. Liberar a cauda com
// variáveis já abriu bypass (PR #17151, fechada sem merge).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { ledgerConsumedAt, readMergeGrantConsumptions } from "./lib/merge-grant-ledger.mjs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostname } from "node:os";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { probeSessionsDir } from "../../scripts/lib/sessions-dir-probe.mjs";
import { findGhPrMergeInvocations, isGhPrMergeCommand, extractGhPrMergeTargetPr } from "./lib/gh-pr-merge-command.mjs";
import {
  DIARIA_STUDIO_REPO,
  loadAllowedForeignRepos,
  mergeLockFileName,
  normalizeRepoSlug,
  resolveMergeTargets,
} from "./lib/gh-target-repo.mjs";
import { appendHookRunLog } from "./lib/hook-run-log.mjs";
import { isEndedSessionRecord } from "./lib/session-ended.mjs";
import {
  combineWithD1LockHolders,
  d1HookFailureNotice,
  d1HookPermanentAlarm,
  d1LocksClientForHook,
  D1_CLIENT_UNAVAILABLE_WHAT,
  d1ReadCoordinatorPresence,
  d1ReadLockHolder,
  d1ReadMergeGrant,
  mergeGrantConsumedD1Name,
  mergeLockD1Name,
} from "./lib/d1-locks.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

// Mesmo valor usado em `session-registry.ts`/`pr-create-review.mjs`/
// `block-askuserquestion-overnight-autonomous.mjs` — uma rodada
// abandonada/crashada não deve manter este guard armado pra sempre.
const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;

// #5787 Defeito 1: janela de liveness PRÁTICA (não só a janela absoluta de
// 24h). Uma sessão coordenadora VIVA bata heartbeat de minutos em minutos —
// 90 min de silêncio já é morte para efeito deste guard. O custo de errar
// pra permissivo aqui é limitado: sessão sem heartbeat há 90 min não tem
// subagente ativo pra proteger.
const SOFT_STALE_MS = 90 * 60 * 1000;

// #7702: janela de liveness do kind `interactive` — duplicada de
// `INTERACTIVE_SOFT_STALE_MS` (`scripts/lib/session-registry.ts`), pela mesma
// razão self-contained do resto deste arquivo. Bem mais curta que os 90 min
// de coordenadora, e de propósito: uma sessão interativa bate heartbeat a
// cada interação do editor, então 15 min de silêncio já significa que
// ninguém está ali. Usada só por `readLiveInteractiveRegistrationFor` — errar
// pra CURTO aqui é o lado seguro (a sessão volta a ser bloqueada, o
// comportamento pré-#7702).
const INTERACTIVE_SOFT_STALE_MS = 15 * 60 * 1000;

// #6168: o kind `interactive` (escrito automaticamente pelo beacon,
// `.claude/hooks/session-beacon.mjs`) NÃO entra aqui, e isso é uma decisão,
// não um esquecimento — uma sessão interativa não despacha subagente
// implementador nem decide quando entra merge, então promovê-la a
// coordenadora por relabel furaria exatamente o que este guard protege.
// O caminho legítimo dela pro merge é a concessão de janela (#6296, ver
// `readLiveMergeGrantFor` abaixo). `test/session-beacon-blast-radius.test.ts`
// trava que este conjunto continua com 3 kinds.
export const COORDINATOR_KINDS = new Set(["overnight", "develop", "continuo"]);

/**
 * Os kinds que têm AUTORIDADE DE MERGE (#7702) — subconjunto próprio de
 * `COORDINATOR_KINDS`, e a distinção é o ponto desta issue.
 *
 * `COORDINATOR_KINDS` responde *"há rodada ativa?"* — chamador sem registro
 * é subagente dela, bloqueia. `continuo` pertence a esse conjunto e continua
 * pertencendo: o tick DELA despacha subagente implementador, e é o registro
 * dela que impede esse subagente de mergear o próprio PR (#5716).
 *
 * Este conjunto responde a outra pergunta: *"quem decide que um merge
 * entra, e portanto pode conceder janela via `grant-merge`?"*. `continuo`
 * **não** responde a essa — `hermes/skills/hermes-diaria-continuo/SKILL.md`,
 * o skill que o cron do Hermes de fato roda (e o único consumidor real do
 * kind), diz em dois lugares que `continuo-pr-review.sh` é a **única
 * autoridade de merge**. O tick abre PR e para; review e merge são de outro
 * processo, em outro cron.
 *
 * Até o #7702 as duas perguntas eram o mesmo conjunto, e a consequência era
 * uma inversão: o kind que nunca mergeia (`continuo`) bloqueava o
 * `gh pr merge` de todo mundo, enquanto o que de fato mergeia
 * (`continuo-review`, de `continuo-pr-review.sh`) não bloqueia ninguém — é
 * deliberadamente não-coordenador. Pior, `continuo` roda como cron
 * (`attended: false`) e não responde a `grant-merge`: era uma coordenadora
 * que só bloqueia e nunca concede. Medido ao vivo em 09/09/2026, ao mergear
 * a PR #7696 de uma sessão interativa com o editor presente.
 *
 * `continuo-review` NÃO foi promovido pra cá nesta unidade, de propósito: ele
 * é o que de fato mergeia, mas não despacha subagente nenhum e o merge lock
 * já o serializa — dar a ele poder de BLOQUEAR peers seria ampliar o guard,
 * não corrigi-lo, e ninguém pediu isso.
 *
 * `test/session-beacon-blast-radius.test.ts` trava que este conjunto não
 * diverge de `MERGE_AUTHORITY_SESSION_KINDS` (`session-registry.ts`).
 */
export const MERGE_AUTHORITY_KINDS = new Set(["overnight", "develop"]);

/** TTL da concessão de janela (#6296) — duplicado de `MERGE_GRANT_TTL_MS` em
 * session-registry.ts, porque este hook é self-contained (sem import de `.ts`). */
export const MERGE_GRANT_TTL_MS = 10 * 60 * 1000;

/** TTL do merge lock (#5156 item 4) — duplicado de `MERGE_LOCK_TTL_MS`. */
export const MERGE_LOCK_TTL_MS = 2 * 60 * 1000;

/**
 * Tolerância de clock skew entre máquinas — duplicado de
 * `CLOCK_SKEW_TOLERANCE_MS` em `scripts/lib/session-registry.ts` (mesmo
 * racional: `data/sessions/` é compartilhado via Google Drive entre `Neo` e
 * `300`, e relógios não perfeitamente sincronizados podem fazer um
 * timestamp genuinamente recente, escrito por OUTRA máquina, parecer "no
 * futuro" pra quem lê). **A cópia deste valor aqui era a lacuna real do
 * fleet review #6303 Finding A:** `isMergeGrantLive`/`findLiveMergeGrant` (o
 * módulo irmão) já toleravam esse skew (`ageMs < -CLOCK_SKEW_TOLERANCE_MS`),
 * mas `readLiveMergeGrantFor` abaixo — a função que de fato alimenta a
 * decisão de bloquear `gh pr merge` — comparava contra `0` puro. Uma
 * concessão emitida por uma coordenadora com o relógio poucos segundos
 * adiantado tinha `ageMs < 0` na máquina que lê, e era descartada em
 * silêncio — reproduzindo, por outro mecanismo, o mesmo "conversa chegou a
 * acordo e o merge foi bloqueado assim mesmo" que a #6296 existe pra
 * consertar. O VALOR das duas cópias (aqui e em `session-registry.ts`) é
 * comparado de verdade (as duas constantes importadas lado a lado) em
 * `test/session-conflicts-and-merge-grant.test.ts`; o COMPORTAMENTO da
 * tolerância (concessão poucos segundos no futuro ainda vale, muito no
 * futuro não) tem cobertura direta em
 * `test/block-gh-pr-merge-subagent-hook.test.ts`.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 60 * 1000;

/**
 * Sentinela pra "o arquivo do merge lock EXISTE mas o conteúdo é
 * ilegível/inválido" (#6303 Finding C) — tratado pelo guard exatamente como
 * "alguém segura o lock" (o branch `typeof holder === "string"` de
 * `shouldBlockGhPrMerge` já bloqueia qualquer string que não seja
 * `callerSessionId`, e esta nunca é). A correlação com posse é forte, não
 * coincidência: `acquireMergeLock` (session-registry.ts) grava com
 * `writeFileSync(path, data, { flag: "wx" })` no fast path — a ÚNICA escrita
 * NÃO-atômica daquele módulo. Um crash bem no meio dela é o que deixa o
 * arquivo com conteúdo truncado/inválido, e conteúdo corrompido correlaciona
 * com uma aquisição MUITO recente, não com "ninguém segura". Tratar os dois
 * mecanismos como concordes (`acquireMergeLock` já trata "corrompido" como
 * CONTESTÁVEL, não como "livre") é o ponto do fix — antes dele, `undefined`
 * (indeterminado → permite) e "recém-adquirido por um crash" eram
 * indistinguíveis, e o guard honrava o pior dos dois. Nunca colide com um
 * `sessionId` real: contém `\0`, proibido em identificadores de sessão.
 */
export const LOCK_HOLDER_CORRUPTED = "\u0000corrupted-merge-lock";

/**
 * Lê o merge lock do repo `repo` (`data/sessions/` + `mergeLockFileName(repo)`;
 * `.merge-lock.json` é o do diaria-studio, #10618) e devolve quem o segura AGORA (#6296
 * defeito 1; estados refinados no #6303 Finding C).
 *
 * QUATRO retornos distintos, e a distinção é o miolo da correção:
 *   - `string` (sessionId real) — segura o lock, dentro do TTL;
 *   - `string` (`LOCK_HOLDER_CORRUPTED`) — arquivo EXISTE, conteúdo
 *     ilegível/inválido (JSON malformado, shape sem `heldBy`, ou
 *     `acquiredAt` ilegível) — tratado como POSSE DESCONHECIDA, não como
 *     "ninguém segura" (ver docstring da constante acima pro racional);
 *   - `null` — o arquivo NÃO existe, OU existe mas está expirado pelo TTL
 *     (abandonado) — ninguém segura, estado CONHECIDO;
 *   - `undefined` — não deu pra nem determinar se o arquivo existe, ou existe
 *     e a LEITURA falhou por I/O (erro que não é "ausente") — estado
 *     INDETERMINADO. **Nunca** é tratado como `null`.
 *
 * Por que a distinção `null`/`undefined` importa: o critério de aceite da
 * #6296 diz "coordenadora sem lock não mergeia", mas ler isso literalmente
 * sobre um estado INDETERMINADO transformaria uma falha transitória do
 * sync (EBUSY/EPERM, que `session-registry.ts` já documenta como
 * realista aqui) em bloqueio de merge legítimo. Estado desconhecido nunca
 * bloqueia; estado conhecido (ausente/expirado, OU corrompido), sim — cada um
 * pela razão oposta (ausente/expirado = sabidamente livre; corrompido =
 * sabidamente perigoso demais pra tratar como livre).
 */
export function readMergeLockHolder(repoRoot, now = Date.now(), repo = DIARIA_STUDIO_REPO) {
  // #10618: lock POR REPO — o merge de outro repo lê o lock daquele repo,
  // nunca o do diaria-studio (`.merge-lock.json` segue sendo o do default).
  const path = join(sessionsDir(repoRoot), mergeLockFileName(repo));

  let exists;
  try {
    exists = existsSync(path);
  } catch {
    return undefined; // nem deu pra determinar se existe — indeterminado
  }
  if (!exists) return null; // ausente — ninguém segura, estado conhecido

  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    // Existe mas a LEITURA falhou (EBUSY/EPERM do sync, plausivelmente
    // transitório) — indeterminado, nunca vira bloqueio por si só.
    return undefined;
  }

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return LOCK_HOLDER_CORRUPTED; // conteúdo ilegível — sinal forte de posse
  }
  if (!record || typeof record.heldBy !== "string" || record.heldBy === "") {
    return LOCK_HOLDER_CORRUPTED; // JSON válido mas shape inválido — mesmo tratamento
  }
  const acquiredMs = Date.parse(record.acquiredAt);
  if (!Number.isFinite(acquiredMs)) return LOCK_HOLDER_CORRUPTED; // campo ilegível — mesmo tratamento

  const ageMs = now - acquiredMs;
  // Expirado (TTL) = ninguém segura de fato; `session-registry.ts` já trata
  // lock além do TTL como abandonado e roubável.
  if (ageMs > MERGE_LOCK_TTL_MS) return null;
  return record.heldBy;
}

/**
 * Procura, entre as sessões COORDENADORAS ativas desta máquina, uma concessão
 * de janela de merge viva emitida para `sessionId` (#6296).
 *
 * Duplicado (não importado) de `findLiveMergeGrant`/`isMergeGrantLive` de
 * `scripts/lib/session-registry.ts` — mesma razão self-contained do resto
 * deste arquivo. **Precisão sobre o que é testado (#6303 Finding L — a
 * afirmação anterior aqui, "as duas cópias são travadas por teste", era
 * falsa: zero import cruzado existia):** esta função tem cobertura DIRETA,
 * com arquivos reais em disco, em
 * `test/block-gh-pr-merge-subagent-hook.test.ts` (grant válido/expirado/
 * consumido/auto-concedido/de-outra-sessão/no-futuro-dentro-e-além-da-
 * tolerância/concedente-stale). O que ainda NÃO existe é um teste que
 * importe `isMergeGrantLive`/`findLiveMergeGrant` do módulo `.ts` E esta
 * função lado a lado pra provar que as duas cópias concordam bit a bit — a
 * concordância de comportamento (inclusive a tolerância de clock skew do
 * Finding A) é mantida por disciplina manual, não por um teste cruzado.
 *
 * Invariantes que NÃO podem afrouxar aqui:
 *   - só coordenadora concede (`COORDINATOR_KINDS`);
 *   - `grantedTo === grantedBy` nunca vale, mesmo gravado à mão — auto-
 *     concessão é justamente o contorno que esta feature existe pra não abrir;
 *   - concessão consumida (`consumedAt`) não vale: uso único;
 *   - fora do TTL não vale;
 *   - **coordenadora STALE (heartbeat morto há mais de `SOFT_STALE_MS`) não
 *     concede** (#6303 Finding A, item relacionado) — espelha o filtro
 *     `session.stale` que `findLiveMergeGrant` (session-registry.ts) já
 *     aplica via `listActiveSessions`. Hoje é defesa em profundidade, não um
 *     bug vivo: conceder (`grantMergeWindow`) reescreve `lastHeartbeat` no
 *     mesmo write, e o TTL da concessão (10 min) é bem menor que
 *     `SOFT_STALE_MS` (90 min) — uma concessão viva nunca sobrevive tempo
 *     suficiente pra sua coordenadora ficar stale por outro motivo. Mas essa
 *     é uma premissa sobre OUTRO módulo (o TTL vive em `session-registry.ts`,
 *     não aqui), e a asserção explícita custa pouco — melhor que documentar
 *     "por que não precisa" e confiar que a premissa nunca muda.
 */
export function readLiveMergeGrantFor(repoRoot, sessionId, now = Date.now(), repo = undefined) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  const dir = sessionsDir(repoRoot);
  let entries;
  try {
    if (!existsSync(dir)) return null;
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  // #11113: consumo cross-máquina vive no registro da beneficiária, não no
  // arquivo da coordenadora — ver `.claude/hooks/lib/merge-grant-ledger.mjs`.
  const ledger = readMergeGrantConsumptions(repoRoot);
  // #13301: a cópia `.json.conflictN` conta como LIVENESS na varredura de
  // coordenadoras, nunca como concessão. A cópia é o perdedor do bisync (a
  // versão mais antiga) e pode trazer a concessão sem o `consumedAt` que o
  // real já tinha: lê-la aqui ressuscitaria uma janela de uso único.
  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.includes("-safeBackup-")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!record || !COORDINATOR_KINDS.has(record.kind)) continue;
      // #16786: concessão de coordenadora encerrada devolvida pelo sync não vale.
      if (isEndedSessionRecord(dir, record, entries)) continue;
      const grantorHeartbeatMs = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
      if (Number.isFinite(grantorHeartbeatMs) && now - grantorHeartbeatMs > SOFT_STALE_MS) continue;
      const grant = record.merge_grant;
      if (!grant || grant.grantedTo !== sessionId) continue;
      if (repo !== undefined && !grantMatchesRepo(grant, repo)) continue; // #10618: só o repo do merge
      if (grant.consumedAt) continue;
      if (ledgerConsumedAt(ledger, grant)) continue; // #11113: consumida do outro lado
      if (grant.grantedTo === grant.grantedBy) continue;
      const grantedMs = Date.parse(grant.grantedAt);
      if (!Number.isFinite(grantedMs)) continue;
      const ageMs = now - grantedMs;
      // #6303 Finding A: tolera clock skew (ver `CLOCK_SKEW_TOLERANCE_MS`
      // acima) — era `ageMs < 0` puro, e uma concessão emitida por máquina
      // com relógio poucos segundos adiantado era descartada em silêncio.
      if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) continue;
      return grant;
    } catch {
      // Entrada corrompida — ignora só ela, segue as demais.
    }
  }
  return null;
}

/**
 * Companheira de `readLiveMergeGrantFor` (#7171) — em vez de "existe uma
 * janela VIVA?", responde "existia uma janela pra mim que já foi CONSUMIDA
 * (`consumedAt` presente)?". Mesmo critério de identidade/janela temporal de
 * `readLiveMergeGrantFor` (coordenadora não-stale, `grantedTo === sessionId`,
 * `grantedAt` dentro do TTL + tolerância de skew), só que a checagem de
 * `consumedAt` é INVERTIDA: aqui ela precisa estar PRESENTE.
 *
 * Existe só para diagnosticar a causa do bloqueio com precisão (#7171): a
 * ordem correta nunca inclui um `consume-merge-grant` manual antes do `gh pr
 * merge` — quem carimba `consumedAt` é o próprio merge bem-sucedido, via o
 * hook automático `.claude/hooks/consume-merge-grant-on-merge.mjs` (#6303).
 * Uma sessão que consumiu a própria janela ANTES de mergear cai no mesmo
 * `"not-authorized"` de quem nunca teve concessão nenhuma — sem este sinal,
 * `buildBlockReason` não tem como distinguir os dois casos e a sessão
 * bloqueada recebe a mesma orientação genérica ("peça uma concessão"), que
 * não é o problema dela (ela TINHA uma; queimou sozinha).
 */
export function readConsumedGrantFor(repoRoot, sessionId, now = Date.now(), repo = undefined) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  const dir = sessionsDir(repoRoot);
  let entries;
  try {
    if (!existsSync(dir)) return null;
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const ledger = readMergeGrantConsumptions(repoRoot); // #11113
  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.includes("-safeBackup-")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!record || !COORDINATOR_KINDS.has(record.kind)) continue;
      const grantorHeartbeatMs = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
      if (Number.isFinite(grantorHeartbeatMs) && now - grantorHeartbeatMs > SOFT_STALE_MS) continue;
      const rawGrant = record.merge_grant;
      if (!rawGrant || rawGrant.grantedTo !== sessionId) continue;
      if (repo !== undefined && !grantMatchesRepo(rawGrant, repo)) continue; // #10618: só o repo do merge
      // #11113: consumo gravado no registro da beneficiária conta igual.
      const consumedAt = rawGrant.consumedAt ?? ledgerConsumedAt(ledger, rawGrant);
      if (!consumedAt) continue; // aqui é o OPOSTO de readLiveMergeGrantFor
      const grant = { ...rawGrant, consumedAt };
      if (grant.grantedTo === grant.grantedBy) continue;
      const grantedMs = Date.parse(grant.grantedAt);
      if (!Number.isFinite(grantedMs)) continue;
      const ageMs = now - grantedMs;
      if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) continue;
      return grant;
    } catch {
      // Entrada corrompida — ignora só ela, segue as demais.
    }
  }
  return null;
}

/**
 * #13596: a presença do D1 que se diz DESTA máquina só vale com algum registro
 * coordenador da mesma sessão na varredura (`scan.knownIds`, janela de 24h).
 * Presença de outra máquina (ou sem `machineTag`) passa: é o caso que a
 * presença existe para cobrir. Mesma regra de `presenceMachineConsistent` do
 * TS (`session-registry.ts`). Puro.
 */
export function presenceMachineConsistent(presence, scan, localTag) {
  if (!presence || typeof presence.machineTag !== "string" || presence.machineTag !== localTag) return true;
  return scan?.knownIds?.has(presence.sessionId) === true;
}

/**
 * #13596: aviso de stderr quando a concessão do D1 vale pela PRESENÇA da
 * concedente (sem registro dela nesta máquina). A linha `coordinator:` é
 * autodeclarada — quem tem a credencial do D1 grava para qualquer id —, então
 * o aceite nunca passa em silêncio. Puro.
 */
export function d1PresenceGrantNotice(grantedBy, presence) {
  const where = typeof presence?.machineTag === "string" ? `máquina ${presence.machineTag}` : "máquina não declarada";
  return (
    `merge-guard (#13596): concessão do D1 aceita pela PRESENÇA de ${grantedBy} no D1 (grantorVia: d1-presence, ` +
    `${presence?.kind ?? "?"}, ${where}) — o registro dela não está nesta máquina. Se essa coordenadora não ` +
    "existe, a linha foi forjada com a credencial do D1."
  );
}

/**
 * #13603: versão do aviso para o `systemMessage` (visível ao usuário a cada
 * merge). A presença de OUTRA máquina é o caminho normal entre máquinas: sem
 * aviso (`null`); o texto alarmista de `d1PresenceGrantNotice` fica só no
 * stderr e no run-log. Presença sem `machineTag` (ou desta máquina) leva um
 * texto neutro. Puro.
 */
export function d1PresenceGrantSystemNotice(grantedBy, presence, localTag = machineTag()) {
  const tag = typeof presence?.machineTag === "string" ? presence.machineTag : null;
  if (tag !== null && tag !== localTag) return null;
  return (
    `merge-guard (#13596): concessão do D1 de ${grantedBy} aceita pela presença dela no D1 ` +
    `(${tag === null ? "máquina não declarada" : `máquina ${tag}`}).`
  );
}

/**
 * #13242: aceita a concessão lida do D1 (`d1ReadMergeGrant`, já conferida em
 * forma, identidade, auto-concessão e repo) só com as MESMAS regras do arquivo
 * que dependem desta máquina. Pura.
 *   - a concedente precisa ser coordenadora com AUTORIDADE DE MERGE ativa na
 *     varredura (`scan.ids` + `scan.kinds`): basta qualquer versão sincronizada
 *     do registro dela, não a que traz a concessão — é o atraso dessa versão
 *     que o D1 contorna. Concedente desconhecida aqui nunca vale;
 *   - TTL de `grantedAt` com a mesma tolerância de skew;
 *   - consumo no registro da beneficiária (`ledger`) derruba.
 * A marca de consumo no D1 é conferida depois, pelo chamador, igual à da
 * concessão do arquivo.
 *
 * #13577: `d1Presence` (`presenceFromD1Row` da linha `coordinator:{id}`, ou
 * `null`) atesta a concedente quando a varredura NÃO a tem — registro ausente
 * nesta máquina ou parado no sync, o caso de 18/11/2026. Só vale com kind de
 * autoridade de merge e `sessionId` igual ao `grantedBy`. Concedente que a
 * varredura TEM decide pela varredura: continuo segue recusada mesmo com
 * presença no D1.
 *
 * #13596 (paridade com `findLiveMergeGrantInD1`, fail-closed):
 *   - registro coordenador SEM autoridade (continuo) da concedente em
 *     qualquer ponto da janela de 24h (`scan.nonAuthorityIds`, inclusive
 *     PARADO) recusa, antes de olhar a presença. Antes, o hook descartava o
 *     registro stale e aceitava pela presença, onde o TS já recusava;
 *   - presença que diz ser DESTA máquina (`machineTag === localTag`) sem
 *     nenhum registro coordenador da concedente aqui (`scan.knownIds`) não
 *     atesta nada: a coordenadora desta máquina escreve o registro no disco
 *     local, sem depender de sync, então a linha é sobra (`end` que não
 *     limpou o D1) ou foi escrita sem registro.
 */
export function acceptD1MergeGrant(
  d1Grant,
  sessionId,
  scan,
  ledger,
  now = Date.now(),
  d1Presence = null,
  localTag = machineTag(),
) {
  return d1MergeGrantRejectReason(d1Grant, sessionId, scan, ledger, now, d1Presence, localTag) === null
    ? d1Grant
    : null;
}

/**
 * #13603: o motivo pelo qual `acceptD1MergeGrant` recusa (ou `null` quando
 * aceita), para o run-log do hook nomear a recusa com o MESMO vocabulário de
 * `D1GrantRejection` do TS (`grantor-not-coordinator`, `grantor-unknown`,
 * `grantor-presence-local-without-record`) e os motivos que o TS trata como
 * "nenhuma concessão" (`not-for-session`, `consumed`, `expired`). Pura.
 */
export function d1MergeGrantRejectReason(
  d1Grant,
  sessionId,
  scan,
  ledger,
  now = Date.now(),
  d1Presence = null,
  localTag = machineTag(),
) {
  if (!d1Grant || typeof sessionId !== "string" || sessionId === "") return "not-for-session";
  if (d1Grant.grantedTo !== sessionId || d1Grant.grantedBy === d1Grant.grantedTo) return "not-for-session";
  if (scan?.nonAuthorityIds?.has(d1Grant.grantedBy)) return "grantor-not-coordinator";
  if (scan?.ids?.has(d1Grant.grantedBy)) {
    if (!MERGE_AUTHORITY_KINDS.has(scan.kinds?.get(d1Grant.grantedBy))) return "grantor-not-coordinator";
  } else {
    if (!d1Presence || d1Presence.sessionId !== d1Grant.grantedBy) return "grantor-unknown";
    if (!MERGE_AUTHORITY_KINDS.has(d1Presence.kind)) return "grantor-not-coordinator";
    if (!presenceMachineConsistent(d1Presence, scan, localTag)) return "grantor-presence-local-without-record";
  }
  if (ledger && ledgerConsumedAt(ledger, d1Grant)) return "consumed";
  const grantedMs = Date.parse(d1Grant.grantedAt);
  if (!Number.isFinite(grantedMs)) return "expired";
  const ageMs = now - grantedMs;
  if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) return "expired";
  return null;
}

/**
 * Resolve `ctx.grantWasConsumed` (#7171, escopo de PR #7223 review) — true
 * só quando a janela CONSUMIDA encontrada (`consumedGrant`, de
 * `readConsumedGrantFor`) de fato cobria o PR sendo mergeado AGORA. Mesmo
 * critério de escopo-por-PR de `grantCoversTarget` dentro de
 * `classifyMergeBlockCause`: `pr === undefined` (concessão genérica,
 * retrocompat) ou `pr === targetPr` contam; uma concessão consumida de OUTRO
 * PR não conta.
 *
 * Sem isto, `readConsumedGrantFor` casava só por `grantedTo === sessionId` +
 * `consumedAt` presente + janela de TTL — nunca comparava `grant.pr` contra
 * o PR alvo. Cenário real: a mesma sessão recebe concessões pra vários PRs em
 * sequência (comum no modelo de onda/lote, #6299) — consome legitimamente a
 * do PR A ao mergeá-lo, e minutos depois tenta mergear o PR B sem concessão
 * nenhuma. O bloqueio (`not-authorized`) continua correto; sem este fix,
 * `CONSUMED_GRANT_HINT` mentia "você tinha concessão válida pra ESTE PR e já
 * a queimou" — nunca houve concessão pra B, só pra A. Não afrouxa o
 * bloqueio, só corrige o diagnóstico.
 */
export function resolveGrantWasConsumed(consumedGrant, targetPr) {
  if (consumedGrant === null || consumedGrant === undefined) return false;
  return consumedGrant.pr === undefined || consumedGrant.pr === targetPr;
}

/**
 * Resolve a raiz do checkout PRINCIPAL do repo — nunca a raiz de um worktree
 * vinculado. Mesmo racional/implementação dos hooks irmãos: `data/sessions/`
 * mora na junction compartilhada, só visível a partir da raiz principal.
 */
export function resolveMainRepoRoot(
  execFn = execFileSync,
  looksLikeStudioRoot = looksLikeDiariaStudioRoot,
  hookDir = dirname(fileURLToPath(import.meta.url)),
) {
  // #10618: candidatos em ordem — o checkout do cwd (caso comum), o checkout
  // PRINCIPAL de onde este hook foi carregado (`--git-common-dir` rodado no
  // diretório do hook) e a raiz relativa ao arquivo. Com o cwd num checkout
  // de OUTRO repo (ex: worktree do vjpixel/diaria-design) o 1º não serve: sem
  // `data/sessions/`, a varredura diria "nenhuma rodada ativa" e o guard
  // liberaria qualquer merge.
  const commonRoot = (cwd) => {
    try {
      // windowsHide (#8017, mesma classe do #7952/#7959): via função injetada,
      // invisível ao guard estático que só casa o nome literal do child_process.
      const gitDir = execFn("git", ["rev-parse", "--git-common-dir"], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
      }).trim();
      return dirname(resolvePath(cwd ?? process.cwd(), gitDir));
    } catch {
      return null;
    }
  };
  for (const candidate of [commonRoot(undefined), commonRoot(hookDir), join(hookDir, "..", "..")]) {
    if (candidate && looksLikeStudioRoot(candidate)) return candidate;
  }
  // Nenhum candidato é o diaria-studio: `null` = INDETERMINADO. O chamador
  // trata como varredura degradada (bloqueia na dúvida), nunca como "sem rodada".
  return null;
}

/** `true` se `dir` pode ser a raiz do registro de sessões: tem
 * `data/sessions/` ou é um checkout do diaria-studio (`package.json` com
 * `"name": "diaria-studio"`, mesmo marcador de `resolveRepoRoot` em
 * `scripts/lib/session-registry.ts`). Um checkout do vjpixel/diaria-design
 * não tem nenhum dos dois. Nunca lança. */
export function looksLikeDiariaStudioRoot(dir) {
  try {
    if (existsSync(join(dir, "data", "sessions"))) return true;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return pkg?.name === "diaria-studio";
  } catch {
    return false;
  }
}

/**
 * #10618 — uma concessão (`merge_grant`) ou auto-autorização
 * (`self_authorized_merge`) só vale pro repo em que foi emitida. Sem `repo`
 * gravado = diaria-studio (todo record anterior ao #10618). O PR #23 do
 * vjpixel/diaria-design não é o #23 do diaria-studio: sem este filtro, uma
 * janela escopada `--pr 23` destravaria o merge do outro repo.
 */
export function grantMatchesRepo(grant, targetRepo) {
  if (!grant) return false;
  // Repo presente mas ilegível não casa com repo nenhum (nunca vira o default).
  const grantRepo = grant.repo === undefined ? DIARIA_STUDIO_REPO : normalizeRepoSlug(grant.repo);
  if (grantRepo === null) return false;
  const target = normalizeRepoSlug(targetRepo ?? "") ?? DIARIA_STUDIO_REPO;
  return grantRepo === target;
}

/**
 * #7712 — segundo sinal de identidade, independente de `session_id`.
 *
 * Medição direta (09/09/2026, 4 medições independentes concordantes,
 * inclusive uma lendo o `--session-id` injetado no processo REAL, não
 * inferido): um subagente despachado via ferramenta `Agent` com
 * `isolation: "worktree"` roda com o MESMO `session_id` do coordenador que o
 * despachou — não um `session_id` próprio. Isso invalida a premissa de que
 * `session_id` sozinho discrimina "é o coordenador" de "é um subagente dele"
 * (ver docblock de topo, revisado).
 *
 * `payload.cwd` do `PreToolUse` acompanha o worktree e os `cd` já executados
 * pela sessão corrente (doc oficial do harness, mesmo fato que
 * `resolveRepoRootCandidates` de `block-pr-create-pii-runtime-artifacts.mjs`
 * já documenta e usa). Coordenadoras (`/diaria-overnight`/`/diaria-develop`/
 * `/diaria-continuo`) sempre rodam no checkout PRINCIPAL — nunca despacham a
 * SI PRÓPRIAS para dentro de um worktree; só os subagentes implementadores
 * que elas despacham rodam isolados. Logo: uma chamada `gh pr merge` cujo
 * `cwd` resolve para dentro de um worktree VINCULADO não pode ser a
 * coordenadora, mesmo que `session_id` bata com o registro dela.
 *
 * Discriminador: `git rev-parse --git-dir` vs `--git-common-dir`, RODADOS
 * COM `cwd` EXPLÍCITO (nunca o cwd do processo do hook em si — ver nota
 * abaixo sobre por que isso importa). No checkout principal os dois
 * resolvem pro MESMO `.git`; num worktree vinculado, `--git-dir` aponta pra
 * `<main>/.git/worktrees/<nome>` enquanto `--git-common-dir` aponta pro
 * `.git` do checkout principal — divergem.
 *
 * Por que `cwd` explícito, nunca o cwd herdado do processo do hook: medição
 * ao vivo (mesma rodada #7712) mostrou que o ARQUIVO deste hook, quando
 * spawnado pelo harness pra uma sessão isolada em worktree, é carregado do
 * checkout PRINCIPAL (`${CLAUDE_PROJECT_DIR}` fica fixo na raiz original da
 * sessão, não acompanha `isolation: "worktree"`) — `process.cwd()`/
 * `import.meta.url` deste próprio arquivo não são confiáveis pra essa
 * pergunta. `payload.cwd`, em contraste, é o campo que o harness preenche
 * com o cwd REAL da chamada Bash que disparou o hook — é isso, não a
 * localização do arquivo do hook, que este discriminador precisa.
 *
 * `null` = indeterminado (sem `cwd` no payload, ou `git rev-parse` falhou) —
 * fail-open NA MESMA direção que o resto deste guard já trata sinais que não
 * deu pra ler: não vira um NOVO motivo de bloqueio sozinho, só deixa de
 * reforçar a identidade (mesmo custo que "scanDegraded" indeterminado já
 * tinha antes deste guard existir).
 */
export function isCallerInLinkedWorktree(cwd, execFn = execFileSync) {
  if (typeof cwd !== "string" || cwd.trim() === "") return null;
  try {
    // windowsHide (#8017): mesma razão de resolveMainRepoRoot acima.
    const opts = { encoding: "utf8", timeout: 10_000, cwd, windowsHide: true };
    const gitDir = resolvePath(cwd, execFn("git", ["rev-parse", "--git-dir"], opts).trim());
    const commonDir = resolvePath(cwd, execFn("git", ["rev-parse", "--git-common-dir"], opts).trim());
    // Lowercase também — fleet review #7849 item 2: no Windows, `git
    // rev-parse` pode devolver o mesmo diretório com capitalização de drive
    // distinta entre `--git-dir` e `--git-common-dir` dependendo de como o
    // path foi resolvido, o que produziria uma divergência espúria (falso
    // "está em worktree") mesmo apontando pro mesmo `.git`. Comparação
    // case-insensitive é segura aqui: o risco inverso (dois `.git` REAIS
    // distintos que só diferem em capitalização) não existe no filesystem
    // do Windows, que é case-insensitive por padrão.
    const norm = (p) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    return norm(gitDir) !== norm(commonDir);
  } catch {
    return null;
  }
}

export function sessionsDir(repoRoot) {
  return join(repoRoot, "data", "sessions");
}

/**
 * Cópia de conflito do rclone bisync (`{nome}.json.conflictN`, #13301).
 *
 * Por que a varredura precisa dela: com `--conflict-resolve newer
 * --conflict-loser num` (`scripts/systemd/gdrive-bisync.sh`) o bisync
 * renomeia o perdedor para `{nome}.json.conflictN` e só depois copia o
 * vencedor para o nome original. Nesse intervalo o `{nome}.json` some do
 * disco, e quando o `newer` não decide as duas versões ganham sufixo e o
 * original fica ausente até a próxima rodada (#13404). Medido na rodada
 * 261116b: a coordenadora `c9b75947…` sumiu da varredura por 12 s (12:32:22Z,
 * `sessionFoundInCoordinators: false`, `scanDegraded: false`) com o bisync
 * rodando, e o merge legítimo dela foi recusado como `not-authorized`.
 *
 * Mesma forma que `RCLONE_CONFLICT_SUFFIX_RE`/`rcloneConflictOriginalName`
 * de `scripts/lib/sync-conflict-copy.ts` (#12357), duplicada porque o hook é
 * self-contained (sem import de `.ts`); paridade travada por
 * `test/merge-guard-conflict-copy-13301.test.ts`.
 */
export const RCLONE_CONFLICT_SUFFIX_RE = /\.conflict(\d+)$/;

/** `s.json.conflict2` → `s.json`; `null` sem o sufixo (espelho do `.ts`). */
export function rcloneConflictOriginalName(name) {
  if (typeof name !== "string") return null;
  const m = RCLONE_CONFLICT_SUFFIX_RE.exec(name);
  if (!m) return null;
  const original = name.slice(0, m.index);
  return original.length > 0 ? original : null;
}

/**
 * Agrupa as cópias `.json.conflictN` de `entries` cujo arquivo real NÃO está
 * na listagem, por nome original (#13301). Cópia cujo real existe fica de
 * fora: o real decide sozinho, e a cópia (o PERDEDOR do `newer`, a versão
 * mais antiga) nunca ressuscita uma sessão que o real mostra parada.
 *
 * `degraded` sobe só por erro de I/O que não é ENOENT (mesmo critério do
 * arquivo real). JSON malformado numa cópia é ignorado SEM degradar: a cópia
 * é detrito de sync que pode ficar no disco por dias (43 delas em
 * `data/sessions/` na medição do #13301), e uma cópia ruim permanente
 * degradaria toda varredura, bloqueando todo merge que não segura o lock.
 * A cópia é evidência ADITIVA de liveness; sem ela o comportamento é o de
 * antes do #13301.
 */
function readOrphanConflictCopyGroups(dir, entries, acceptOriginal) {
  const present = new Set(entries);
  const groups = new Map();
  let degraded = false;
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const original = rcloneConflictOriginalName(name);
    if (!original || !original.endsWith(".json") || original.startsWith(".")) continue;
    if (original.includes("-safeBackup-")) continue;
    if (present.has(original)) continue;
    if (!acceptOriginal(original)) continue;
    let raw;
    try {
      raw = readFileSync(join(dir, name), "utf8");
    } catch (e) {
      if (e?.code !== "ENOENT") degraded = true;
      continue;
    }
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object") continue;
    const list = groups.get(original) ?? [];
    list.push(record);
    groups.set(original, list);
  }
  return { groups, degraded };
}

/**
 * Do grupo de cópias de conflito de `original`, devolve o registro que prova
 * a sessão VIVA, ou `null` (#13301). Puro.
 *
 * "Evidência de liveness da MESMA sessão, nunca registro novo":
 *   - a identidade vem do NOME original e o conteúdo tem de bater com ele
 *     (`{kind}-{machineTag}-{sessionId}.json`, o nome que `sessionFilePath`
 *     grava). Uma cópia não introduz sessão, kind nem máquina que o próprio
 *     arquivo não nomeie; cópia que não bate é descartada;
 *   - aqui é só o pré-filtro: `endedAt` em qualquer cópia do grupo descarta as
 *     que não têm heartbeat posterior a ele. Heartbeat posterior NÃO prova
 *     sessão viva (#16786): o veredito é de `isEndedSessionRecord`, que quem
 *     chama aplica e que só aceita `startedAt` posterior ao fim;
 *   - entre as cópias vivas, vale o heartbeat mais recente.
 * Os filtros de kind, máquina e janela de heartbeat continuam com quem chama,
 * os mesmos do arquivo real.
 */
export function liveRecordFromConflictCopies(original, records) {
  if (typeof original !== "string" || !Array.isArray(records)) return null;
  let endedMs = -Infinity;
  let best = null;
  let bestMs = -Infinity;
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (typeof record.sessionId !== "string" || record.sessionId === "") continue;
    if (typeof record.kind !== "string" || typeof record.machineTag !== "string") continue;
    if (`${record.kind}-${record.machineTag}-${record.sessionId}.json` !== original) continue;
    if (record.endedAt) {
      const ms = Date.parse(record.endedAt);
      // `endedAt` ilegível ainda é sinal de encerramento: conta como +∞.
      endedMs = Math.max(endedMs, Number.isFinite(ms) ? ms : Infinity);
      continue;
    }
    const hbMs = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
    if (!Number.isFinite(hbMs)) continue;
    if (hbMs > bestMs) {
      bestMs = hbMs;
      best = record;
    }
  }
  if (best === null || bestMs <= endedMs) return null;
  return best;
}

/**
 * Varredura de `data/sessions/*.json` (#6303 Finding B) — devolve os
 * `sessionId` de sessões COORDENADORAS ativas (mesmos critérios (a)/(b) de
 * `readActiveCoordinatorSessionIds` abaixo) **e** um sinal `degraded`
 * distinguindo "varredura CONFIRMADA" de "varredura possivelmente incompleta".
 *
 * Por que isso importa: `shouldBlockGhPrMerge` usa `activeCoordinatorSessionIds.size`
 * pra decidir a leniência "sou a única coordenadora, posso mergear sem lock"
 * (`holder === null && size <= 1` → permite). Esse `size` só é confiável na
 * medida em que a varredura que o produziu for confiável — e
 * `data/sessions/` mora sob o link `data/` sincronizado, onde EBUSY/EPERM transitório é
 * realista (`session-registry.ts` já documenta isso pro merge lock). Uma
 * falha lendo UMA entre DUAS coordenadoras reais desta máquina fazia `size`
 * valer 1 quando era 2: a sobrevivente se achava sozinha e mergeava sem lock
 * — a corrida de merge duplo que este guard inteiro existe pra evitar.
 *
 * `degraded: true` quando:
 *   - a listagem do DIRETÓRIO falhou (não dá nem pra saber quantos arquivos
 *     existem);
 *   - a LEITURA de uma entrada falhou por erro que não é "arquivo removido
 *     entre o readdir e a leitura" (ENOENT — corrida benigna, arquivo de
 *     verdade não existia mais, não é degradação);
 *   - o CONTEÚDO de uma entrada não parseou como JSON, ou o processamento de
 *     uma entrada lançou por qualquer outro motivo — JSON malformado aqui
 *     pode ser tanto "outra sessão escrevendo por cima agora" (benigno)
 *     quanto corrupção genuína; não dá pra distinguir com segurança, então os
 *     dois casos contam como degradação (preferir "não confio na contagem" a
 *     "confio errado").
 *
 * `degraded: false` quando o diretório está simplesmente AUSENTE (estado
 * CONHECIDO — "nenhuma sessão registrada ainda", não incerteza) ou quando a
 * varredura inteira completou sem nenhuma falha individual.
 *
 * #12547: "ausente" exige que o diretório nunca tenha existido. Se `data` (ou
 * `data/sessions`) é link/junction cujo alvo sumiu (Drive for desktop fechado
 * no Neo), a varredura volta `degraded: true` com `degradedReason` nomeando a
 * causa e a ação (`probeSessionsDir`, `scripts/lib/sessions-dir-probe.mjs`).
 * `degradedReason` só existe quando a causa é conhecida; a falha de leitura
 * de um arquivo individual segue sem ele.
 *
 * `opts.crossMachine` (#6621, default `false` — preserva o comportamento
 * histórico para quem não passa a opção): quando `true`, a filtragem por
 * `machineTag` (#5787 Defeito 2) é DESLIGADA e a varredura devolve
 * coordenadoras de QUALQUER máquina. Existe porque o filtro por máquina tem
 * dois papéis que o #6621 mostrou que não podem compartilhar o mesmo `Set`:
 * (a) identificar "sou subagente de uma coordenadora LOCAL" — esse papel
 * quer o filtro; (b) contar QUANTAS coordenadoras ativas existem pra decidir
 * a leniência "sou a única, posso mergear sem lock" (`classifyMergeBlockCause`,
 * branch `holder === null`) — esse papel é cross-máquina por natureza,
 * porque o merge lock e o registro de sessão são compartilhados via Google Drive
 * entre TODAS as máquinas do projeto. Com o filtro sempre ligado, uma
 * coordenadora viva só em OUTRA máquina fazia essa contagem valer 0/1
 * localmente, e a leniência liberava `gh pr merge` sem lock — o merge duplo
 * que este guard inteiro existe pra evitar, por um caminho que a filtragem
 * por máquina abria sem querer. O entrypoint CLI abaixo passa
 * `crossMachine: true` para alimentar `classifyMergeBlockCause`; o default
 * `false` é o que os testes deste módulo (e o único outro papel real do
 * filtro) continuam exercitando.
 *
 * #13301: com o `{nome}.json` ausente, a cópia `{nome}.json.conflictN` do
 * rclone bisync conta como o registro da MESMA sessão (identidade conferida
 * contra o nome, `endedAt` respeitado: `liveRecordFromConflictCopies`), com
 * os mesmos filtros de kind, máquina e heartbeat. `viaConflictCopy` lista os
 * `sessionId`s que só entraram assim.
 */
export function readActiveCoordinatorScan(repoRoot, now = Date.now(), opts = {}) {
  const crossMachine = opts.crossMachine === true;
  const dir = sessionsDir(repoRoot);
  const ids = new Set();
  // #7303: `kind` por `sessionId` das coordenadoras ativas — aditivo (o
  // shape antigo `{ids, degraded}` continua valendo pra todo consumidor
  // existente). Alimenta a checagem de auto-autorização: "a ÚNICA
  // coordenadora ativa é continuo?" precisa saber o kind de cada uma, não só
  // contar quantas existem.
  const kinds = new Map();
  // #7546: `attended` por `sessionId` — só populado quando o record TRAZ o
  // campo (boolean). Ausência é significativa e diferente de `false`: um
  // record gravado antes do #7546 não tem o campo, e nesse caso a leitura
  // correta continua sendo a antiga (por `kind`) — ver
  // `onlyUnreachableCoordinatorsActive`. Aditivo: o shape `{ids, kinds,
  // degraded}` de todo consumidor existente segue valendo.
  const attended = new Map();
  let entries;
  try {
    if (!existsSync(dir)) {
      // #12547: "ausente" só é estado conhecido quando o diretório nunca
      // existiu. Com `data` (junction pro Drive for desktop) apontando para
      // um alvo que sumiu, `existsSync` também dá `false`, e ler isso como
      // "nenhuma rodada ativa" liberava o merge em silêncio.
      const probe = probeSessionsDir(repoRoot);
      if (probe.degraded) return { ids, kinds, attended, degraded: true, degradedReason: probe.message };
      return { ids, kinds, attended, degraded: false };
    }
    entries = readdirSync(dir);
  } catch (e) {
    // não deu nem pra listar — contagem não confiável
    const code = String(e?.code ?? e?.message ?? e);
    return { ids, kinds, attended, degraded: true, degradedReason: `listagem de "${dir}" falhou (${code}).` };
  }
  const myTag = machineTag();
  let degraded = false;
  // #13301: `sessionId`s que só entraram por cópia `.json.conflictN` (o real
  // estava ausente na listagem). Aditivo, para o run-log dizer quando a
  // identidade da coordenadora veio da cópia.
  const viaConflictCopy = new Set();
  // #13596: coordenadoras CONHECIDAS na janela de 24h (`MAX_SESSION_AGE_MS`),
  // inclusive paradas além de `SOFT_STALE_MS` e fora de `ids`. Aditivo, só
  // para a concessão do D1 (`acceptD1MergeGrant`), com a mesma régua de
  // `findLiveMergeGrantInD1` (`listActiveSessions` lista as stale também):
  //   - `knownIds`: qualquer registro coordenador não encerrado da sessão;
  //   - `nonAuthorityIds`: algum desses registros é coordenadora SEM
  //     autoridade de merge (continuo). O TS recusa a concedente nesse caso
  //     mesmo com o registro parado; antes, o hook descartava o registro
  //     stale e aceitava pela presença no D1.
  const knownIds = new Set();
  const nonAuthorityIds = new Set();
  /** Mesmos filtros para o arquivo real e para a cópia de conflito. */
  const admit = (record) => {
    if (!record || typeof record !== "object") return false;
    if (!COORDINATOR_KINDS.has(record.kind)) return false;
    if (typeof record.sessionId !== "string" || record.sessionId === "") return false;
    // #5787 Defeito 2 / #6621: ignora sessões de outras máquinas — SÓ
    // quando `crossMachine` não foi pedido. `data/sessions/` é
    // compartilhado via Google Drive; o chamador que precisa do conjunto
    // GLOBAL (leniência de merge) passa `crossMachine: true` e este filtro
    // não se aplica.
    if (!crossMachine && (typeof record.machineTag !== "string" || record.machineTag !== myTag)) return false;
    // #16786: sessão que já chamou `end` não é coordenadora, mesmo que o sync
    // tenha devolvido o arquivo.
    if (isEndedSessionRecord(dir, record, entries)) return false;
    const heartbeatIso = record.lastHeartbeat ?? record.startedAt;
    const heartbeatMs = Date.parse(heartbeatIso ?? "");
    if (!Number.isFinite(heartbeatMs)) return false;
    const ageMs = now - heartbeatMs;
    // #13596: mesma janela de `listActiveSessions` (24h, skew tolerado),
    // antes do corte de liveness — o registro parado também conta aqui.
    if (ageMs >= -CLOCK_SKEW_TOLERANCE_MS && ageMs <= MAX_SESSION_AGE_MS) {
      knownIds.add(record.sessionId);
      if (!MERGE_AUTHORITY_KINDS.has(record.kind)) nonAuthorityIds.add(record.sessionId);
    }
    if (ageMs < 0 || ageMs > MAX_SESSION_AGE_MS) return false;
    // #5787 Defeito 1: janela de liveness prática (90 min). Uma sessão que
    // não bateu heartbeat há mais de SOFT_STALE_MS está morta para efeito
    // deste guard — não tem subagente ativo pra proteger.
    if (ageMs > SOFT_STALE_MS) return false;
    ids.add(record.sessionId);
    kinds.set(record.sessionId, record.kind);
    if (typeof record.attended === "boolean") attended.set(record.sessionId, record.attended);
    return true;
  };
  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.includes("-safeBackup-")) continue;
    let raw;
    try {
      raw = readFileSync(join(dir, name), "utf8");
    } catch (e) {
      // ENOENT = arquivo removido entre o readdir e a leitura, corrida
      // benigna (equivalente a "nunca existiu de fato"); qualquer OUTRO
      // código (EBUSY/EPERM/EACCES do sync) é falha de I/O real — a
      // varredura pode estar subcontando coordenadoras genuinamente vivas.
      if (e?.code !== "ENOENT") degraded = true;
      continue;
    }
    try {
      admit(JSON.parse(raw));
    } catch {
      // JSON malformado (pode ser outra sessão escrevendo agora, ou
      // corrupção genuína — não dá pra distinguir com segurança) OU qualquer
      // outra falha processando esta entrada específica: ignora só ela, mas
      // marca a varredura como degradada — não confiamos mais no `size`
      // final pra decidir "sou a única coordenadora".
      degraded = true;
    }
  }
  // #13301: real ausente + cópia `.json.conflictN` presente = o bisync no
  // meio do rename. A cópia atesta a sessão que o próprio nome nomeia
  // (`liveRecordFromConflictCopies`), com os mesmos filtros do real.
  const copies = readOrphanConflictCopyGroups(dir, entries, () => true);
  if (copies.degraded) degraded = true;
  for (const [original, records] of copies.groups) {
    const record = liveRecordFromConflictCopies(original, records);
    // Sessão já contada por um arquivo real: o real decide `kind`/`attended`.
    if (record === null || ids.has(record.sessionId)) continue;
    if (admit(record)) viaConflictCopy.add(record.sessionId);
  }
  return { ids, kinds, attended, degraded, viaConflictCopy, knownIds, nonAuthorityIds };
}

/**
 * Wrapper de compatibilidade sobre `readActiveCoordinatorScan` — devolve só
 * o `Set` de `sessionId`s, descartando o sinal `degraded`. Mantido para os
 * chamadores que só precisam da lista (ex: comparação de igualdade de
 * `sessionId`, fora do cálculo de leniência "solo"); `shouldBlockGhPrMerge`
 * usa `readActiveCoordinatorScan` diretamente, via `ctx.scanDegraded` no
 * entrypoint CLI abaixo, exatamente pra não perder esse sinal na chamada que
 * mais precisa dele.
 *
 * Fail-soft em qualquer ponto: diretório ausente, erro de leitura, JSON
 * malformado, ou entrada sem os campos esperados são simplesmente ignorados —
 * nunca lança.
 */
export function readActiveCoordinatorSessionIds(repoRoot, now = Date.now(), opts = {}) {
  return readActiveCoordinatorScan(repoRoot, now, opts).ids;
}

/**
 * `true` quando existe PELO MENOS 1 coordenadora ativa E NENHUMA delas
 * consegue receber um pedido de `grant-merge` — o único estado em que a
 * auto-autorização (`SelfAuthorizedMerge`, #7303) pode valer. `false` tanto
 * quando não há coordenadora nenhuma (nada bloqueado, nada a contornar)
 * quanto quando há pelo menos uma ALCANÇÁVEL (o caminho normal de
 * `grant-merge` continua sendo o único).
 *
 * **#7546 — a pergunta é "alcançável?", não "qual o kind?".** Até esta
 * issue a função se chamava `onlyContinuoCoordinatorsActive` e decidia por
 * `kind !== "continuo"`, assumindo que toda `overnight`/`develop` conversa.
 * Falso pra uma rodada rodando como task agendada/dispatched: existe, está
 * ativa, e não há como entregar mensagem nenhuma a ela — medido ao vivo em
 * 06/09/2026 (`SendMessage`, `ListAgents` e `ccd_session_mgmt` os três
 * confirmaram). Esta é a MESMA correção que `selfAuthorizeMerge`
 * (`scripts/lib/session-registry.ts`) recebeu; as duas cópias precisam
 * concordar, senão o `gh pr merge` real segue bloqueado apesar da
 * auto-autorização ter sido concedida (a lógica é duplicada aqui, não
 * importada, pela mesma razão self-contained do resto deste arquivo).
 *
 * Precedência por sessão, nesta ordem:
 *   1. `attended === false` no record → INALCANÇÁVEL (sinal explícito,
 *      gravado por `register --unattended`);
 *   2. `attended === true` → alcançável;
 *   3. campo AUSENTE (record anterior ao #7546) → cai na leitura antiga,
 *      `kind === "continuo"` decide. Preserva exatamente o comportamento
 *      pré-#7546 pros registros que já estão em disco.
 *
 * Pura — opera sobre o `kinds`/`attended` já lidos por
 * `readActiveCoordinatorScan`. Aceita o scan inteiro; um scan sem `attended`
 * (chamador antigo) degrada sozinho pra leitura por kind, nunca lança.
 */
export function onlyUnreachableCoordinatorsActive(scan) {
  const kinds = scan?.kinds;
  if (!(kinds instanceof Map) || kinds.size === 0) return false;
  const attended = scan?.attended instanceof Map ? scan.attended : new Map();
  for (const [sessionId, kind] of kinds.entries()) {
    const flag = attended.get(sessionId);
    const unreachable = flag === false || (flag === undefined && kind === "continuo");
    if (!unreachable) return false;
  }
  return true;
}

/**
 * `true` quando há PELO MENOS 1 rodada ativa e NENHUMA delas tem autoridade
 * de merge (#7702) — na prática, "as únicas rodadas de pé são `continuo`".
 *
 * Distinta de `onlyUnreachableCoordinatorsActive`, e as duas respondem
 * perguntas que se pareciam antes desta issue:
 *   - *inalcançável* (aquela) = "não dá pra PEDIR janela a ninguém" → é o
 *     que habilita o escape hatch de auto-autorização (#7303);
 *   - *sem autoridade de merge* (esta) = "não há a QUEM pedir, porque
 *     ninguém ativo decide merge nenhum" → não há o que contornar, a
 *     sessão interativa simplesmente não devia estar bloqueada.
 *
 * Uma `overnight` rodando com `--unattended` é inalcançável mas TEM
 * autoridade: continua bloqueando (e o hatch do #7303 continua sendo o
 * caminho dela). Um `continuo` é as duas coisas — e é o único caso hoje.
 *
 * Pura — opera sobre o `kinds` já lido por `readActiveCoordinatorScan`.
 */
export function everyActiveRoundLacksMergeAuthority(scan) {
  const kinds = scan?.kinds;
  if (!(kinds instanceof Map) || kinds.size === 0) return false;
  for (const kind of kinds.values()) {
    if (MERGE_AUTHORITY_KINDS.has(kind)) return false;
  }
  return true;
}

/**
 * `true` quando `sessionId` tem um registro VIVO de kind `interactive` em
 * `data/sessions/` (#7702).
 *
 * É o discriminador que separa "sessão interativa de verdade" de "subagente
 * despachado pela rodada", e ele existe de graça: `session-beacon.mjs`
 * registra a sessão do checkout PRINCIPAL como `interactive`, e recusa
 * explicitamente registrar quem roda de um worktree vinculado — que é
 * exatamente como o implementador do fluxo contínuo roda (`claude -p` via
 * `claude-delegate.sh`, `isolation: "worktree"`). Esse subagente não tem
 * registro `interactive`, e a leniência do #7702 não o alcança.
 *
 * **O alcance dessa garantia é o fluxo contínuo, não "subagente" em geral —
 * não generalizar (#7712).** Há um SEGUNDO caminho de dispatch, a ferramenta
 * `Agent` (in-process), cujo comportamento diverge: medido em 09/09/2026,
 * um subagente despachado por ela não ganha registro próprio, e há indício
 * de que as chamadas dele carregam o `session_id` da sessão-MÃE — nesse caso
 * ele apareceria a esta função como a mãe, com o registro dela emprestado.
 * O docblock do topo deste arquivo afirma o contrário ("rodam com
 * `session_id` PRÓPRIO"); a divergência está aberta na #7712 e é
 * PRÉ-EXISTENTE a esta função (se confirmada, atinge o discriminador do
 * #5716 inteiro, não só esta leniência).
 *
 * Por que isso não bloqueia o #7702: a leniência só liga quando a única
 * rodada ativa é `continuo`, que dispacha por `claude -p` e omite a
 * ferramenta `Agent` do `--tools`. E uma sessão `interactive` sem rodada
 * ativa nenhuma já podia mergear sem passar por aqui (#5251) — subagente de
 * mãe interativa nunca esteve coberto por este guard, com ou sem #7702.
 *
 * **Falso negativo é o lado seguro, e é conhecido:** uma sessão interativa
 * rodando a partir de um worktree também não emite beacon (consequência
 * declarada em `session-beacon.mjs`), então cai aqui como `false` e continua
 * bloqueada — degradação pro comportamento pré-#7702, nunca um bypass.
 *
 * Mesma disciplina de liveness da varredura de coordenadoras
 * (`SOFT_STALE_MS`/`MAX_SESSION_AGE_MS`): registro velho não conta. Busca
 * por sufixo `-{sessionId}.json` como `readLiveSelfAuthorizationFor`, e
 * exige `kind === "interactive"` no conteúdo — o nome do arquivo sozinho não
 * decide. Nunca lança: qualquer falha vira `false` (bloqueia).
 */
export function readLiveInteractiveRegistrationFor(repoRoot, sessionId, now = Date.now()) {
  if (typeof sessionId !== "string" || sessionId === "") return false;
  const dir = sessionsDir(repoRoot);
  let entries;
  try {
    if (!existsSync(dir)) return false;
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  const suffix = `-${sessionId}.json`;
  for (const name of entries) {
    if (!name.endsWith(suffix) || name.startsWith(".") || name.includes("-safeBackup-")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!record || typeof record !== "object") continue;
      if (record.kind !== "interactive") continue;
      if (record.sessionId !== sessionId) continue;
      if (isEndedSessionRecord(dir, record, entries)) continue; // #16786
      const heartbeatMs = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
      if (!Number.isFinite(heartbeatMs)) continue;
      const ageMs = now - heartbeatMs;
      if (ageMs < 0 || ageMs > INTERACTIVE_SOFT_STALE_MS) continue;
      return true;
    } catch {
      // Entrada ilegível: não conta como prova de sessão interativa viva.
      // Fail-closed — o efeito é bloquear, que é o comportamento anterior.
    }
  }
  // #13301: o registro `interactive` também passa pelo bisync. Real ausente
  // + cópia `.json.conflictN` com a mesma identidade = sessão ainda viva.
  const copies = readOrphanConflictCopyGroups(dir, entries, (original) => original.endsWith(suffix));
  for (const [original, records] of copies.groups) {
    const record = liveRecordFromConflictCopies(original, records);
    if (record === null || record.kind !== "interactive" || record.sessionId !== sessionId) continue;
    if (isEndedSessionRecord(dir, record, entries)) continue; // #16786
    const heartbeatMs = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
    if (!Number.isFinite(heartbeatMs)) continue;
    const ageMs = now - heartbeatMs;
    if (ageMs < 0 || ageMs > INTERACTIVE_SOFT_STALE_MS) continue;
    return true;
  }
  return false;
}

/**
 * Procura, no PRÓPRIO record de `sessionId` (qualquer kind — ao contrário de
 * `readLiveMergeGrantFor`, que só varre coordenadoras), uma auto-autorização
 * de merge viva (#7303, `SelfAuthorizedMerge`).
 *
 * Diferente de `readLiveMergeGrantFor`: a auto-autorização não é emitida por
 * OUTRA sessão pra esta — é a própria sessão bloqueada se autorizando (ver
 * `selfAuthorizeMerge` em `scripts/lib/session-registry.ts`), então a busca é
 * por SUFIXO `-{sessionId}.json` (qualquer kind), não por `grantedTo` dentro
 * de coordenadoras. Duplicado (não importado) pela mesma razão self-contained
 * do resto deste arquivo.
 *
 * Mesma disciplina de TTL/clock-skew de `readLiveMergeGrantFor`. `null` em
 * qualquer estado onde não dá pra confirmar — nunca lança.
 */
export function readLiveSelfAuthorizationFor(repoRoot, sessionId, now = Date.now(), repo = undefined) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  const dir = sessionsDir(repoRoot);
  const suffix = `-${sessionId}.json`;
  let entries;
  try {
    if (!existsSync(dir)) return null;
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!name.endsWith(suffix) || name.startsWith(".") || name.includes("-safeBackup-")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      const auth = record?.self_authorized_merge;
      if (!auth || typeof auth.authorizedAt !== "string") continue;
      if (isEndedSessionRecord(dir, record, entries)) continue; // #16831
      if (repo !== undefined && !grantMatchesRepo(auth, repo)) continue; // #10618
      const authorizedMs = Date.parse(auth.authorizedAt);
      if (!Number.isFinite(authorizedMs)) continue;
      const ageMs = now - authorizedMs;
      if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) continue;
      return auth;
    } catch {
      // Entrada corrompida — ignora só ela, segue as demais.
    }
  }
  return null;
}

/** Resolve a tag de máquina atual — mesma função usada em `session-registry.ts`
 * (`machineTag()`), duplicada aqui porque o hook é self-contained (sem import
 * de `.ts`). #5787 Defeito 2: preciso comparar `record.machineTag` contra a
 * máquina onde o hook roda, já que `data/sessions/` é compartilhado via
 * Google Drive entre 300/Neo.
 */
export function machineTag() {
  try {
    return (hostname() || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  } catch {
    return "unknown";
  }
}

/**
 * Remove o CONTEÚDO de spans entre aspas (simples ou duplas), preservando
 * tudo fora deles — inclusive newlines. Usado para que `gh pr merge`
 * aparecendo dentro de uma string entre aspas (single-line OU multi-line,
 * ex: um `--body "...\ngh pr merge...\n..."`) nunca seja visto pelo matcher
 * de separadores de comando (#5805 — ver docstring de `isGhPrMergeCommand`).
 *
 * Aspas simples: sem escape interno (semântica de shell — `\` dentro de
 * `'...'` é literal). Aspas duplas: `\"` escapada não fecha o span. Aspa não
 * fechada até o fim da string: tudo dali em diante é tratado como dentro do
 * span (mesmo trade-off de "comando malformado degrada pra fail-closed
 * nessa cauda" já aceito pelo restante do guard — ver topo do arquivo).
 */
export { stripQuotedSpans };

/**
 * `isGhPrMergeCommand` (é um `gh pr merge` REAL?) e `extractGhPrMergeTargetPr`
 * (#6303 Finding S — nº da PR da ÚLTIMA invocação, `undefined` sem número)
 * vivem em `./lib/gh-pr-merge-command.mjs` desde o #10681 — fonte única deste
 * guard e de `consume-merge-grant-on-merge.mjs`.
 *
 * Histórico: #5787 Defeito 3 — o regex antigo casava com a CITAÇÃO de
 * `gh pr merge` dentro do corpo de uma issue. #5805 — newline precisa contar
 * como separador sem reabrir o Defeito 3 em variante multi-linha
 * (`--body "...\ngh pr merge..."`). Até o #10681 isso era um regex sobre
 * `stripQuotedSpans(command)` que só aceitava `gh pr merge` no início ou
 * depois de separador — e não via `GH_REPO=x gh pr merge`, `env`/`command`/
 * `sudo` antes do gh, `/usr/bin/gh`, `gh pr -R x merge`, subshell nem
 * `bash -c '...'`: o guard nem rodava. Hoje um lexer separa os comandos
 * simples (aspas resolvidas, então texto citado nunca ocupa a posição de
 * comando) e lê cada um pela posição de comando. Limites conhecidos: topo de
 * `./lib/gh-pr-merge-command.mjs`.
 */
export { isGhPrMergeCommand, extractGhPrMergeTargetPr };

/**
 * Função pura — decide se um `gh pr merge` deve ser bloqueado, dado o
 * conjunto de `sessionId`s de coordenadores ativos já lido e o `session_id`
 * da chamada ATUAL. Sem I/O, 100% testável.
 *
 * Bloqueia quando: existe ≥1 rodada coordenadora ativa registrada E o
 * `session_id` da chamada não é o de nenhuma delas. Ver docblock do topo do
 * arquivo pro racional completo (inclui o trade-off aceito de bloquear, não
 * permitir, na ambiguidade — direção oposta da maioria dos hooks irmãos, de
 * propósito, porque aqui o custo de um falso negativo é maior que o de um
 * falso positivo).
 *
 * `ctx` (todos opcionais, todos aditivos desde #6296/#6303):
 *   - `hasLiveGrant` / `grantPr` — existência e escopo (opcional) da
 *     concessão de janela viva pra este `callerSessionId` (ver Finding S
 *     abaixo);
 *   - `targetPr` — número do PR que ESTE `gh pr merge` está de fato
 *     mergeando (extraído por `extractGhPrMergeTargetPr`), `undefined`
 *     quando indeterminado;
 *   - `mergeLockHolder` — resultado de `readMergeLockHolder`;
 *   - `scanDegraded` — `true` quando a varredura que produziu
 *     `activeCoordinatorSessionIds` não é confiável (ver
 *     `readActiveCoordinatorScan`, Finding B);
 *   - `roundsLackMergeAuthority` (#7702) — `true` quando NENHUMA rodada
 *     ativa tem autoridade de merge (`everyActiveRoundLacksMergeAuthority`);
 *   - `callerIsLiveInteractive` (#7702) — `true` quando o chamador tem
 *     registro `interactive` vivo (`readLiveInteractiveRegistrationFor`).
 *
 * Todos comparados com `=== true`/`!== true` ESTRITO, nunca por truthiness:
 * é isso que dá ao `undefined` de um chamador que não popula o campo a
 * semântica segura de "não libera" (comportamento pré-#7702 preservado).
 */
/**
 * Classifica a CAUSA de um bloqueio (#6497) — mesma lógica de
 * `shouldBlockGhPrMerge` (que só precisa saber SE bloqueia), mas devolvendo
 * o MOTIVO em vez de um booleano. Existe pra que `buildBlockReason` consiga
 * emitir a instrução PRECISA em vez de sempre o mesmo texto genérico —
 * achado do #6497: a sessão bloqueada por CONTENÇÃO (lock preso/ausente com
 * outra coordenadora ativa) via o mesmo texto de quem simplesmente não tinha
 * identidade nenhuma, e o texto nunca mencionava "merge lock" — a sessão
 * confirmava a concessão, tentava de novo, era bloqueada de novo, num loop.
 *
 * `null` = não bloqueia. Retornos possíveis quando bloqueia:
 *   - `"scan-degraded"` — varredura de sessões não é confiável (não dá pra
 *     saber se há rodada ativa, ou se há mais de uma coordenadora).
 *   - `"not-authorized"` — quem chama não é coordenadora registrada nem tem
 *     concessão viva que cubra o PR alvo.
 *   - `"lock-held-other"` — outra sessão segura o merge lock agora (inclusive
 *     o sentinela `LOCK_HOLDER_CORRUPTED` — conteúdo ilegível é posse
 *     desconhecida, não "livre").
 *   - `"contention-multi-coordinator"` — 2+ coordenadoras ativas, lock livre:
 *     é preciso adquirir o lock antes de mergear (não é mais questão de
 *     identidade — quem chama já tem direito, falta só a vez).
 *   - `"contention-grantee"` — 1 coordenadora ativa, mas quem chama é a
 *     BENEFICIADA de uma concessão (não a própria coordenadora): mesma
 *     exigência de lock, porque há duas sessões em jogo mesmo com só uma
 *     coordenadora — corolário de "a concessão destrava identidade, nunca
 *     tempo" (#6303 P1·a).
 *
 * Implementação preservada 1:1 da versão anterior de `shouldBlockGhPrMerge`
 * (mesma ordem de checagem, mesmas condições) — só a forma do retorno mudou,
 * de booleano para motivo nomeado.
 */
export function classifyMergeBlockCause(activeCoordinatorSessionIds, callerSessionId, ctx = {}) {
  if (callerSessionId === undefined || callerSessionId === null || callerSessionId === "") return null;

  const coordinators = activeCoordinatorSessionIds ?? new Set();

  // #6303 review cruzado (P1·b): NENHUMA coordenadora identificada tem DUAS
  // leituras opostas, e antes desta correção as duas colapsavam em "permite".
  //
  //   - varredura CONFIÁVEL e vazia → de fato não há rodada ativa: permite,
  //     que é o caminho de uma sessão interativa comum (#5251);
  //   - varredura DEGRADADA (o `readdirSync` lançou, ou TODA entrada falhou
  //     no parse) → não dá pra saber se há rodada. É o PIOR caso de
  //     degradação, e era justamente o que escapava: o fix do Finding B só
  //     consultava `scanDegraded` no ramo `holder === null`, que exige
  //     `size > 0` — inalcançável quando a varredura não identificou
  //     ninguém. Uma rodada real, ilegível por um soluço de I/O do sync
  //     naquele instante, era tratada igual a "não há rodada".
  //
  // Bloquear aqui é o que o docblock deste arquivo promete ("prefere
  // bloquear na dúvida") — o custo de um falso positivo é uma PR esperando
  // merge manual; o de um falso negativo é o incidente do #5716.
  if (coordinators.size === 0) return ctx.scanDegraded === true ? "scan-degraded" : null;

  const holder = ctx.mergeLockHolder;

  // #6303 review cruzado (P1·a): o LOCK É AVALIADO PRIMEIRO, e vale pra todo
  // mundo — inclusive pra quem tem concessão de janela.
  //
  // Antes desta correção o ramo da concessão dava `return false` ANTES da
  // checagem de lock, e `grantMergeWindow` nunca validava o kind de
  // `grantedTo`. Somados: `grant-merge --granted-to {sessionId de OUTRA
  // coordenadora}` sucedia, e o `gh pr merge` seguinte dela pulava a
  // composição com o lock — reabrindo exatamente a corrida de merge duplo
  // que o §DEFEITO 1 desta mesma unidade fecha. Com concessão cruzada
  // (A→B e B→A), as duas mergeavam sem lock.
  //
  // A separação que corrige: **a concessão destrava IDENTIDADE ("quem pode
  // mergear"), nunca TEMPO ("quando pode")**. Quem serializa continua sendo
  // o lock, para todos.
  if (typeof holder === "string" && holder !== callerSessionId) return "lock-held-other";

  // #7702: rodada ativa SEM autoridade de merge não bloqueia sessão
  // interativa registrada.
  //
  // O caso é `continuo` de pé e mais nada. Ela despacha subagente
  // implementador — por isso continua em `COORDINATOR_KINDS`, e por isso o
  // subagente dela continua caindo em "not-authorized" logo abaixo (não tem
  // registro `interactive`: roda em worktree vinculado, e o beacon recusa
  // registrar de lá). Mas ela não mergeia nada: `continuo-pr-review.sh` é a
  // única autoridade de merge do fluxo. Bloquear uma sessão interativa em
  // nome dela cobrava `grant-merge` de um cron que não responde, pra
  // proteger uma serialização que não existe — o que sobrava era o escape
  // hatch do #7303 como caminho OBRIGATÓRIO de todo merge interativo
  // enquanto o contínuo estivesse no ar, que é a maior parte do dia.
  //
  // Só três coisas juntas liberam, e nenhuma é dispensável:
  //   - TODA rodada ativa sem autoridade de merge (uma `overnight`/`develop`
  //     no ar, mesmo `--unattended`, volta a bloquear — o caminho dela é o
  //     #7303);
  //   - varredura CONFIÁVEL (`scanDegraded`) — sem isso, "só tem continuo"
  //     pode ser uma `overnight` que o I/O do sync não deixou ler, e a
  //     regra deste arquivo é bloquear na dúvida;
  //   - chamador com registro `interactive` VIVO — é o que prova que não é
  //     subagente.
  //
  // **Destrava IDENTIDADE, nunca TEMPO** — mesmo princípio da concessão
  // (#6303 P1·a) e da auto-autorização (#7303), e aqui ele não é cerimônia:
  // `continuo-pr-review.sh` É a autoridade de merge do fluxo contínuo, roda
  // no próprio cron, e registra-se como `continuo-review` — kind que NÃO
  // está em `COORDINATOR_KINDS` e portanto é INVISÍVEL a esta varredura.
  // Liberar sem lock aqui correria contra justamente o processo que de fato
  // mergeia. Então esta sessão passa a porta de identidade abaixo e cai na
  // regra de contenção como qualquer outra: pega o merge lock e mergeia.
  //
  // O ganho real não é pular o lock — é deixar de precisar de
  // `grant-merge` (de um cron que não responde) ou de `self-authorize-merge`
  // (#7303) só pra ter DIREITO de mergear. De 3 passos e uma decisão de
  // julgamento pra 1 passo mecânico.
  const lenientInteractive =
    ctx.roundsLackMergeAuthority === true &&
    ctx.scanDegraded !== true &&
    ctx.callerIsLiveInteractive === true;

  // #6296 — DEFEITO 2: a janela concedida por conversa ganha representação
  // mecânica. Medido ao vivo em 260826: o protocolo inteiro da Parte F do
  // #6168 rodou (peer achado, SendMessage entregue, colisão por arquivo
  // conferida nos 3 PRs dele, janela concedida, merge lock adquirido) e o
  // `gh pr merge` foi bloqueado assim mesmo, porque este guard só olhava
  // `session_id` contra o registro. A conversa chegou a acordo e não teve
  // efeito nenhum sobre o mecanismo.
  //
  // A concessão NÃO afrouxa o guard: continua sendo a COORDENADORA quem
  // decide que um merge entra (ela é a única que concede, e nunca a si
  // mesma), com TTL curto e uso único. O que muda é que a decisão dela agora
  // é legível por este hook em vez de existir só no transcript de duas
  // sessões.
  //
  // #6303 Finding S: até aqui `hasLiveGrant === true` bypassava o guard
  // INCONDICIONALMENTE — uma concessão emitida "pro PR #100, depois de
  // conferir colisão por arquivo contra os PRs abertos da rodada" virava,
  // mecanicamente, permissão em branco pra mergear QUALQUER PR durante o TTL
  // inteiro. A conferência que justifica a concessão virava decorativa.
  // Agora ela só bypassa quando:
  //   - `grantPr` é `undefined` — concessão GENÉRICA (retrocompat: toda
  //     concessão emitida antes do #6303, ou emitida sem `--pr`, continua
  //     valendo pra qualquer merge, exatamente como sempre valeu);
  //   - `grantPr === targetPr` — concessão ESCOPADA que bate com o PR sendo
  //     mergeado agora.
  // Concessão escopada que NÃO bate (inclusive `targetPr` INDETERMINADO,
  // `undefined`) não bypassa — cai pro resto da lógica normal abaixo. A
  // dúvida fecha aqui, não abre: nunca honra uma concessão escopada sobre um
  // alvo que não deu pra determinar.
  // #7303: auto-autorização (`SelfAuthorizedMerge`) entra na MESMA porta de
  // identidade que a concessão de coordenadora — mesmo critério de escopo
  // por PR (genérica bypassa qualquer PR; escopada só bate com o alvo).
  // `ctx.hasSelfAuthorization` já vem calculado com a re-checagem ao vivo
  // (não confia só no snapshot gravado por `selfAuthorizeMerge` — ver
  // entrypoint CLI abaixo): mesmo que a auto-autorização ainda esteja dentro
  // do TTL, ela só conta se, NESTE INSTANTE, a composição de coordenadoras
  // ativas continuar sendo só `continuo` (defesa em profundidade: se uma
  // coordenadora `overnight`/`develop` entrou no ar entre a auto-autorização
  // e esta tentativa de merge, a auto-autorização é revogada — o caminho
  // normal de `grant-merge` volta a ser o único).
  const selfAuthCoversTarget =
    ctx.hasSelfAuthorization === true && (ctx.selfAuthPr === undefined || ctx.selfAuthPr === ctx.targetPr);
  const grantCoversTarget =
    (ctx.hasLiveGrant === true && (ctx.grantPr === undefined || ctx.grantPr === ctx.targetPr)) ||
    selfAuthCoversTarget;

  // #7712: `session_id` sozinho não basta mais — um subagente despachado via
  // `Agent` com `isolation: "worktree"` roda com o MESMO `session_id` do
  // coordenador que o despachou (medido diretamente, 4 medições
  // independentes concordantes), então `coordinators.has(callerSessionId)`
  // dá `true` tanto pra coordenadora real quanto pra QUALQUER subagente dela
  // — exatamente o furo de origem do #5716/#4740/#5713. `callerInLinkedWorktree
  // === true` é o segundo sinal (ver `isCallerInLinkedWorktree`): coordenadora
  // nunca roda de dentro de um worktree vinculado, só subagente roda. Quando
  // esse sinal é POSITIVO, ele VETA a identidade de coordenadora mesmo com
  // `session_id` batendo — é a chamada real que o #5716 original queria
  // bloquear. `callerInLinkedWorktree` INDETERMINADO (`null`, `undefined`)
  // não veta nada — mesmo fail-open que os outros sinais deste guard já
  // usam pra estado que não deu pra ler.
  const isCoordinator = coordinators.has(callerSessionId) && ctx.callerInLinkedWorktree !== true;
  // Duas portas de identidade, e só duas. Note que isto NÃO é mais um
  // retorno terminal — passar aqui só significa "tem direito de mergear"; se
  // pode mergear AGORA é o bloco de lock abaixo que decide (P1·a).
  // #7702 acrescentou a TERCEIRA porta (`lenientInteractive`, computada
  // acima): sessão interativa registrada quando nenhuma rodada ativa tem
  // autoridade de merge. Não afrouxa a proteção do #5716 — subagente não tem
  // registro `interactive` (roda em worktree vinculado, e o beacon recusa
  // registrar de lá), então continua caindo aqui.
  if (!grantCoversTarget && !isCoordinator && !lenientInteractive) return "not-authorized"; // comportamento pré-#6296

  // #6296 — DEFEITO 1: dois mecanismos governavam a mesma ação sem se
  // compor. `grep -c 'mergeLock\|merge-lock\|\.merge-lock'` neste arquivo
  // devolvia 0: o guard nunca consultava o lock, então "quem tem direito de
  // mergear" e "a janela de merge está livre agora" eram perguntas
  // respondidas por mecanismos que não se falavam.
  //
  // Leitura deliberadamente mais ESTREITA que a letra do critério de aceite
  // ("coordenadora sem lock não mergeia"), e o motivo é a direção do
  // fail-safe:
  //   - lock seguro por OUTRA sessão (inclusive o sentinela
  //     `LOCK_HOLDER_CORRUPTED`, #6303 Finding C — conteúdo ilegível é POSSE
  //     desconhecida, não "livre")   → bloqueia (é o dano real: dois merges
  //     concorrentes em master);
  //   - lock ausente E a varredura de coordenadoras é DEGRADADA (#6303
  //     Finding B) → bloqueia. A leniência "solo" abaixo depende de confiar
  //     em `activeCoordinatorSessionIds.size` — uma varredura que não
  //     conseguiu ler/parsear uma entrada pode estar SUBCONTANDO
  //     coordenadoras reais, e a sobrevivente se achar sozinha quando não
  //     está é exatamente a corrida de merge duplo que este guard existe pra
  //     evitar;
  //   - lock ausente E há OUTRA coordenadora ativa (varredura confiável) →
  //     bloqueia (há contenção de verdade; pegar o lock deixa de depender de
  //     a skill lembrar);
  //   - lock ausente E esta é a ÚNICA coordenadora (varredura confiável) →
  //     PERMITE. Não há com quem serializar, e bloquear aqui quebraria toda
  //     rodada solo — que é o caso comum — sem prevenir dano nenhum;
  //   - estado do lock INDETERMINADO (`undefined`: I/O do sync) →
  //     PERMITE. Nunca transformar falha transitória de leitura em bloqueio
  //     de merge legítimo — distinto do conteúdo CORROMPIDO acima, que é
  //     estado CONHECIDO (arquivo existe, não parseia).
  // Lock AUSENTE (`null`) ou INDETERMINADO (`undefined`): só permite quando
  // não há contenção real. O caso `undefined` entrou aqui no review cruzado
  // do #6303 (P2): `.merge-lock.json` mora no MESMO diretório sincronizado
  // que os arquivos de sessão, então um soluço de I/O do sync degrada os
  // dois sinais junto — permitir sobre lock ilegível E varredura degradada
  // seria confiar em dois estados que ninguém conseguiu ler.
  // #11347: coordenadora identificada com lock próprio mantém a serialização
  // mesmo com registros de peers ilegíveis. Os demais casos bloqueiam, inclusive
  // com o lock INDETERMINADO (P2 do review cruzado): `.merge-lock.json` mora
  // no MESMO diretório sincronizado que os arquivos de sessão, então um
  // soluço de I/O do sync degrada os dois sinais junto, e permitir aí
  // seria confiar em dois estados que ninguém conseguiu ler.
  if (ctx.scanDegraded === true && !(isCoordinator && holder === callerSessionId)) return "scan-degraded";

  // A regra de CONTENÇÃO exige saber que o lock está ausente. Ela NÃO se
  // aplica a `undefined` (não deu pra ler): "estado indeterminado nunca
  // bloqueia" é o fail-safe declarado desta função desde o #6296, e o que o
  // review cruzado pediu foi cruzar `undefined` com `scanDegraded` (feito
  // acima), não transformar toda leitura falha em bloqueio.
  if (holder === null) {
    // Duas ou mais coordenadoras ativas e ninguém segurando o lock: pegar o
    // lock deixou de depender de a skill lembrar.
    if (coordinators.size > 1) return "contention-multi-coordinator";
    // Uma coordenadora só, mas quem chama NÃO é ela — logo é uma sessão com
    // concessão, e há duas sessões em jogo. Isso é contenção por definição:
    // a beneficiada também passa pelo lock. Corolário direto de "a concessão
    // destrava identidade, não tempo" (P1·a).
    if (!isCoordinator) return "contention-grantee";
  }
  return null;
}

export function shouldBlockGhPrMerge(activeCoordinatorSessionIds, callerSessionId, ctx = {}) {
  return classifyMergeBlockCause(activeCoordinatorSessionIds, callerSessionId, ctx) !== null;
}

/**
 * Mensagem mostrada ao subagente/sessão quando a chamada é negada (#5716,
 * reescrita no #6303 Finding K, revisada de novo no #6497).
 *
 * Achado do fleet review da #6303: a versão anterior deste texto era o que a
 * sessão bloqueada de fato LÊ em produção, e terminava recomendando
 * `register --kind {overnight|develop|continuo}` pra QUALQUER um que se
 * visse bloqueado — inclusive uma sessão interativa comum, que é justamente
 * quem esta PR (#6296) existe pra desbloquear por outro caminho. Rodar
 * `register` ali fabrica identidade de coordenadora e FURA o guard — o
 * antipadrão exato que este hook existe pra fechar. Agora o texto distingue
 * os dois casos reais pós-#6296.
 *
 * Três defeitos corrigidos no #6497 (achado ao vivo: sessão interativa no
 * `300` tentou mergear com uma rodada `/diaria-develop` ativa no `Neo`):
 *
 *   1. **Não mencionava o merge lock.** O texto terminava em "confirmar com
 *      `check-merge-grant`, e só então tentar `gh pr merge` de novo" — mas
 *      com `holder === null && coordinators.size > 1` a BENEFICIADA da
 *      concessão também cai em bloqueio (`classifyMergeBlockCause` acima,
 *      `"contention-grantee"`/`"contention-multi-coordinator"` — a
 *      concessão destrava IDENTIDADE, nunca TEMPO, #6303 P1·a). Sem o passo
 *      do lock no texto, a sessão reconfirmava o grant e tentava de novo em
 *      loop. Agora o texto genérico já cita `merge-lock-acquire`/
 *      `merge-lock-release` explicitamente, e `buildBlockReason` (abaixo)
 *      ainda acrescenta `LOCK_CONTENTION_HINT` quando a causa REAL do
 *      bloqueio é de fato o lock — texto preciso em vez de só genérico.
 *   2. **"nesta máquina" era falso.** `data/sessions/*.json` é sincronizado
 *      via Google Drive entre as máquinas do projeto — uma sessão no `300`
 *      pode estar bloqueada por uma coordenadora rodando no `Neo`. O texto
 *      agora fala em registro COMPARTILHADO entre máquinas, nunca "nesta
 *      máquina".
 *   3. **`--kind` de `grant-merge` sem dono explícito.** O parágrafo anterior
 *      fala em `register --kind {overnight|develop|continuo}` (o kind da
 *      PRÓPRIA sessão); o exemplo de `grant-merge` que vinha logo depois,
 *      sem nomear de quem é o `--kind`, induzia a mesma leitura errada
 *      (#6331: é o kind da CONCEDENTE, nunca da beneficiária). O texto agora
 *      nomeia explicitamente "da concedente" no exemplo.
 */
export const BLOCK_REASON =
  "gh pr merge bloqueado pelo guard mecânico do overnight/develop (#5716): há uma rodada " +
  "/diaria-overnight, /diaria-develop ou /diaria-continuo ativa (registro COMPARTILHADO entre máquinas via " +
  "Google Drive, data/sessions/*.json — não é necessariamente desta máquina) e esta chamada não pertence à " +
  "sessão coordenadora registrada. Regra 11 de context/overnight-dispatch-rules.md: nenhum subagente " +
  "implementador espera CI, roda fleet review, ou mergeia o próprio PR — isso é trabalho exclusivo do " +
  "coordenador top-level, depois do fleet review pré-merge e do Gate 2. Se você é o subagente " +
  "implementador: pare aqui, faça o self-review (regra 7), e retorne o número do PR + \"self-review: N " +
  "findings\" ao coordenador — nunca chame gh pr merge você mesmo. Se você É a coordenadora e está vendo " +
  "este bloqueio por engano (ex: seu próprio registro expirou por staleness), rode `npx tsx " +
  "scripts/lib/session-registry.ts register --kind {overnight|develop|continuo}` (o SEU kind, o da sessão " +
  "que está chamando) pra RENOVAR o registro que já era seu, e tente de novo — isto nunca cria uma " +
  "identidade nova. Se você NÃO é coordenadora (ex: sessão interativa, #6296): NUNCA rode `register` — isso " +
  "fabrica identidade de coordenadora e fura este guard. O caminho correto é pedir a janela de merge à " +
  "coordenadora ativa (sem depender de SendMessage: `session-registry.ts request-merge --pr N --sha {HEAD de 40 " +
  "hex}`, que só registra o pedido e não autoriza nada, #17816; ela concede via `session-registry.ts grant-merge --kind {kind DELA, a concedente} " +
  "--granted-to {seu session_id} [--pr N]`), confirmar com `session-registry.ts check-merge-grant`, e SÓ " +
  "ENTÃO — antes de tentar `gh pr merge` de novo — adquirir o merge lock com `session-registry.ts " +
  "merge-lock-acquire --pr N` (a concessão destrava IDENTIDADE, nunca TEMPO: havendo outra coordenadora " +
  "ativa, é o lock que ainda serializa quem mergeia agora), liberando com `merge-lock-release --pr N` " +
  "depois do merge (ou se desistir). Reconfirmar a concessão sem adquirir o lock repete o mesmo bloqueio. " +
  "Se TODA coordenadora ativa for INALCANÇÁVEL — `continuo` (cron), ou uma overnight/develop registrada " +
  "com `register --unattended` porque roda como task agendada/dispatched, sem quem leia SendMessage " +
  "(#7303, #7546): `session-registry.ts self-authorize-merge --reason \"...\" [--pr N]` é o escape hatch — " +
  "recusa sozinho se houver alguma coordenadora ALCANÇÁVEL ativa (nesse caso, peça a janela dela " +
  "normalmente); depois dele, o passo de merge-lock-acquire acima continua obrigatório do mesmo jeito. " +
  "#7702: se as ÚNICAS rodadas ativas forem `continuo`, você NÃO precisa nem de grant-merge nem de " +
  "self-authorize-merge — `continuo` não tem autoridade de merge (quem mergeia no fluxo dela é " +
  "`continuo-pr-review.sh`), então uma sessão interativa REGISTRADA já tem direito de mergear. Nesse " +
  "caso este bloqueio é só o merge lock: rode `session-registry.ts merge-lock-acquire --pr N`, mergeie, " +
  "e `merge-lock-release --pr N`. (Se você é sessão interativa e mesmo assim caiu em \"not-authorized\", " +
  "seu registro `interactive` não está vivo — sessão rodando de um worktree não emite beacon, ver " +
  "`session-beacon.mjs`.)";

/**
 * Complemento ao `BLOCK_REASON` explicando POR QUE uma concessão de merge
 * ESCOPADA (`--pr N`) não cobriu esta chamada (#6322 achado 2).
 *
 * Cenário que motivou: a coordenadora concede `grant-merge --granted-to X
 * --pr 105`; a sessão `X` roda `gh pr merge` SEM número explícito (uso
 * normal — o `gh` infere pela branch corrente). `extractGhPrMergeTargetPr`
 * devolve `undefined`, `grantCoversTarget` fica `false` (a dúvida fecha, não
 * abre — ver `shouldBlockGhPrMerge`), e o merge é bloqueado mesmo com
 * concessão válida em mãos, sem que `BLOCK_REASON` mencionasse essa exigência
 * em nenhum lugar — a sessão beneficiada via um bloqueio inexplicável.
 */
export const SCOPED_GRANT_HINT =
  "Você tem uma concessão de merge ATIVA, mas ela é ESCOPADA a um PR específico (--pr N) e este `gh pr " +
  "merge` não informou o número do PR explicitamente (o `gh` estava inferindo pela branch corrente) — ou " +
  "informou um número diferente do PR concedido. Concessão escopada só cobre o PR exato dela: rode `gh pr " +
  "merge <número-do-PR-concedido> ...` com o número explícito e tente de novo.";

/**
 * Complemento ao `BLOCK_REASON` quando a causa REAL do bloqueio é o MERGE
 * LOCK, não a ausência de identidade/concessão (#6497). `BLOCK_REASON` já
 * cita `merge-lock-acquire`/`merge-lock-release` de forma genérica; este
 * hint entra só quando `classifyMergeBlockCause` confirma que é exatamente
 * esse o motivo (`"lock-held-other"`, `"contention-multi-coordinator"` ou
 * `"contention-grantee"` — ver `buildBlockReason`), nomeando a causa em vez
 * de deixar a sessão bloqueada reconfirmar o grant achando que ele não
 * "pegou".
 */
export const LOCK_CONTENTION_HINT =
  "O motivo REAL deste bloqueio agora é o MERGE LOCK do repo do PR (data/sessions/.merge-lock.json pro " +
  "diaria-studio; .merge-lock--{owner}--{repo}.json pros outros, #10618), não a falta de " +
  "identidade — se você já confirmou `check-merge-grant: granted: true` (ou já é a coordenadora " +
  "registrada) e caiu aqui de novo mesmo assim, é porque a concessão destrava IDENTIDADE, nunca TEMPO " +
  "(#6303 P1·a): havendo outra coordenadora ativa (ou o lock preso com outra sessão), é o lock quem " +
  "serializa quem mergeia AGORA. Passo certo: `npx tsx scripts/lib/session-registry.ts merge-lock-acquire " +
  "--pr N` (com `--repo owner/name` quando o PR não é do diaria-studio) ANTES de rodar `gh pr merge` de " +
  "novo, e `merge-lock-release --pr N` (mesmo `--repo`) depois (sucesso ou desistência). Reconfirmar a " +
  "concessão de novo sem adquirir o lock só repete este mesmo bloqueio.";

/**
 * Complemento ao `BLOCK_REASON` quando a causa REAL do bloqueio é uma
 * concessão que a PRÓPRIA sessão bloqueada consumiu antes de mergear (#7171).
 *
 * Cenário que motivou (reproduzido ao vivo, PR #7157): `check-merge-grant`
 * confirmou `granted: true`, e a sessão rodou `consume-merge-grant` **antes**
 * do `gh pr merge`, seguindo a leitura natural do nome do subcomando
 * ("confira que existe, depois consuma para usar" — modelo mental de
 * qualquer token de uso único). `consumedAt` é o carimbo que o MERGE deixa,
 * nunca um passo que o beneficiário roda antes — quem carimba de verdade,
 * automaticamente, é o hook `.claude/hooks/consume-merge-grant-on-merge.mjs`
 * (#6303) DEPOIS que `gh pr merge` sucede. Chamar `consume-merge-grant` à mão
 * antes do merge destrói exatamente a autorização que este guard ia
 * consultar — e o comando responde `ok`, sem indicar que acabou de queimar a
 * própria janela.
 *
 * Sem este hint, quem caiu nessa armadilha via o mesmo `BLOCK_REASON`
 * genérico de "peça uma concessão à coordenadora" — verdade, mas sem nomear
 * que ela JÁ TINHA uma e a destruiu sozinha, o que muda o diagnóstico (não é
 * "faltou pedir", é "não chame consume-merge-grant de novo antes de
 * mergear").
 */
export const CONSUMED_GRANT_HINT =
  "Você TINHA uma concessão de merge válida para este PR, mas ela já está CONSUMIDA (`consumedAt` " +
  "presente). `consumedAt` é o carimbo que um `gh pr merge` deixa (automaticamente, via " +
  "`.claude/hooks/consume-merge-grant-on-merge.mjs`, #6303) — `check-merge-grant` e `merge-lock-acquire` " +
  "nunca o escrevem (#8793). Causas conhecidas: `consume-merge-grant` rodado à mão antes do merge (#7171), " +
  "ou um `gh pr merge` anterior desta sessão para este PR já ter passado pelo hook (#8793). Confira " +
  "`gh pr view N --json state` — se o PR já está MERGED, não há nada a refazer. A janela é de uso único e " +
  "não pode ser 'reativada': a saída é pedir uma NOVA concessão à coordenadora (`grant-merge --granted-to " +
  "{seu session_id} --pr N`) e NÃO chamar `consume-merge-grant` — o hook cuida disso depois do merge.";

/**
 * #10618 — combina os donos dos locks de VÁRIOS repos (comando que mexe em
 * mais de um) num só valor pra `classifyMergeBlockCause`, sempre pelo lado
 * mais restritivo SEGUNDO `classifyMergeBlockCause`: lock de OUTRA sessão
 * (inclusive o sentinela de corrompido) > livre (`null`) > indeterminado
 * (`undefined`) > da própria sessão.
 *
 * #10776: `null` vem ANTES de `undefined` — é o `null` que ativa a regra de
 * contenção (`contention-multi-coordinator`/`contention-grantee`); `undefined`
 * só bloqueia junto com varredura degradada, que o classificador confere à
 * parte. Na ordem antiga, lock do studio livre + falha de I/O no lock do
 * design dava `undefined` e liberava o merge que o studio sozinho bloquearia.
 */
export function combineMergeLockHolders(holders, callerSessionId) {
  const other = holders.find((h) => typeof h === "string" && h !== callerSessionId);
  if (other !== undefined) return other;
  if (holders.some((h) => h === null)) return null;
  if (holders.some((h) => h === undefined)) return undefined;
  return holders.length > 0 ? callerSessionId : null;
}

/**
 * #12842: holder efetivo do merge lock com o D1, para N repos. Combina o
 * arquivo e o D1 de CADA repo (`combineWithD1LockHolders`, mesma posição em
 * `localHolders` e `d1HoldersByRepo`) e só então colapsa os repos
 * (`combineMergeLockHolders`). Colapsar antes e somar o D1 depois deixava o
 * lock do 1º repo cobrir o 2º: arquivo [eu, livre] + D1 [eu, livre] virava
 * "eu" e o merge multi-repo passava sem o lock do 2º (#10776, review P1-b).
 */
export function combineMergeLockHoldersWithD1(localHolders, d1HoldersByRepo, callerSessionId) {
  return combineMergeLockHolders(
    localHolders.map((h, i) => combineWithD1LockHolders(h, d1HoldersByRepo[i] ?? [], callerSessionId)),
    callerSessionId,
  );
}

/**
 * #15076: caminho pronto para colar num `cd` que funcione igual no Git Bash e
 * no PowerShell. Barras invertidas viram `/` (o Git Bash come a `\` fora de
 * aspas, e as duas shells aceitam `C:/...`), e o caminho vai entre aspas
 * simples, literais nas duas shells (nada de `$` expandido). Caminho com `'`
 * cai em aspas duplas, que as duas também aceitam.
 */
export function formatCdPathForShell(root) {
  const path = String(root).trim().replaceAll("\\", "/");
  return path.includes("'") ? `"${path}"` : `'${path}'`;
}

/**
 * Dica de saída para a coordenadora que deu `cd` num worktree de agente e
 * teve o `gh pr merge` vetado por `callerInLinkedWorktree` (#11449, rodada
 * 261027e). O `cd` tem de ser um comando PRÓPRIO: `payload.cwd` é o cwd da
 * sessão ANTES do comando, então `cd <principal> && gh pr merge N` continua
 * chegando ao guard com o cwd do worktree e é negado de novo. `root` ausente
 * (raiz não resolvida) cai na orientação genérica, sem inventar caminho.
 *
 * #15076: o caminho sai com barras normais e entre aspas
 * (`formatCdPathForShell`). `cd C:\Users\...` cru perde as barras invertidas
 * no Git Bash (`cd: C:Users...: No such file or directory`).
 */
export function buildReturnToMainCheckoutHint(root) {
  if (typeof root === "string" && root.trim() !== "") {
    return (
      `Rode \`cd ${formatCdPathForShell(root)}\` como comando standalone (sozinho, sem \`&&\` no mesmo comando: o guard lê o cwd ` +
      "de antes do comando) e repita o `gh pr merge`. Confira o cwd enviado pela ferramenta."
    );
  }
  return (
    "Rode `cd` para o checkout principal como comando standalone (sozinho, sem `&&` no mesmo comando: o guard " +
    "lê o cwd de antes do comando) e repita o `gh pr merge`. Confira o cwd enviado pela ferramenta."
  );
}

/**
 * Sufixo da mensagem de bloqueio quando o PR não é (só) do diaria-studio (#10618).
 * `unlisted` (#11501): `{ repo, pr }` quando o comando prova mirar um único
 * repo FORA de `issue_repos` (`resolveMergeTargets(...).unlistedRepo`) — a
 * mensagem nomeia o lock que o guard confere (o do diaria-studio) em vez da
 * genérica de "forma que o guard não consegue provar".
 */
export function buildRepoHint(targetRepos, complex = false, unlisted = null, strictReason = null) {
  const foreign = targetRepos.filter((r) => r !== DIARIA_STUDIO_REPO);
  if (complex && unlisted && typeof unlisted.repo === "string") {
    const n = Number.isInteger(unlisted.pr) ? unlisted.pr : "N";
    return (
      ` (#11501) Este PR é de ${unlisted.repo}, que está FORA de platform.config.json → issue_repos: ` +
      `o guard NÃO aceita o lock próprio dele (\`--repo ${unlisted.repo}\`) e confere o lock do diaria-studio ` +
      "(typo, fork ou nome antigo de repo renomeado podem cair no studio, #10618), sem concessão/auto-autorização. " +
      `Pegue o lock do studio — \`npx tsx scripts/lib/session-registry.ts merge-lock-acquire --pr ${n}\`, SEM --repo — ` +
      "e rode o merge sozinho; solte com `merge-lock-release` sem --repo. Para o repo ter lock próprio, ele precisa " +
      "entrar em issue_repos (o que também o põe na varredura das rodadas)."
    );
  }
  if (complex) {
    // #13287: nomeia o critério que falhou — antes a sessão só via a frase
    // genérica e caía para `gh pr merge N --squash`, perdendo o
    // `--match-head-commit` (merge sem travar o commit avaliado).
    const why =
      typeof strictReason === "string" && strictReason !== "" ? ` Critério que falhou: ${strictReason}.` : "";
    return (
      " (#10618) O comando não está na forma que o guard consegue provar (`gh pr merge N|<URL canônica> " +
      "[--squash|--merge|--rebase|-d|--auto|--admin] [-R owner/name] [--match-head-commit <SHA literal de 40 hex>] " +
      '[--subject "…"] [--body-file /caminho/absoluto | --body "…"]`, sozinho, sem `$`/clusters, texto de subject/body ' +
      'sem `"` interno, `$`, crase, `;`, `&`, `|` nem quebra de linha real. Corpo de várias linhas: grave o arquivo ' +
      "(Write) e use `--body-file` (no `--body`, `\\n` vai literal para o commit), " +
      "opcionalmente `cd /caminho/absoluto && ` e `2>&1 | tail -N`)." +
      why +
      ` Fora dessa forma o guard confere o lock de todo repo que ele pode tocar (${targetRepos.join(", ")}) e ` +
      "não aceita concessão/auto-autorização. Para gravar texto, use a ferramenta Write. Rode o merge sozinho, nessa forma."
    );
  }
  if (targetRepos.length > 1) {
    return (
      ` (#10618) Este comando mexe em MAIS DE UM repo (${targetRepos.join(", ")}): o guard confere o lock de ` +
      "todos e não aceita concessão/auto-autorização (cada uma vale pra um repo só). Rode um `gh pr merge` por " +
      "repo, cada um com o lock dele."
    );
  }
  if (foreign.length === 0) return "";
  const r = foreign[0];
  return (
    ` (#10618) Este PR é de ${r}: merge lock, concessão e auto-autorização são POR REPO — acrescente ` +
    `\`--repo ${r}\` a merge-lock-acquire/merge-lock-release/merge-lock-renew/grant-merge/self-authorize-merge.`
  );
}

/**
 * Monta a mensagem de bloqueio final. Três hints aditivos, independentes:
 *   - `SCOPED_GRANT_HINT` quando existe concessão ESCOPADA para quem está
 *     chamando (`ctx.hasLiveGrant && ctx.grantPr !== undefined`) mas ela não
 *     cobriu esta chamada (`ctx.grantPr !== ctx.targetPr` — inclusive
 *     `targetPr` indeterminado);
 *   - `LOCK_CONTENTION_HINT` (#6497) quando `ctx.blockCause` (produzido por
 *     `classifyMergeBlockCause`) indica que a causa real é o merge lock, não
 *     a identidade — nomeia a exigência real em vez de deixar a sessão
 *     bloqueada reconfirmar um grant que já é válido.
 *   - `CONSUMED_GRANT_HINT` (#7171) quando `ctx.blockCause === "not-authorized"`
 *     E `ctx.grantWasConsumed === true` (ver `readConsumedGrantFor`) — a
 *     sessão bloqueada TINHA uma concessão válida e a consumiu ela mesma
 *     antes de mergear (ordem errada: `consumedAt` é o carimbo que o merge
 *     bem-sucedido deixa, nunca um passo prévio), em vez de nunca ter
 *     recebido concessão nenhuma.
 */
export function buildBlockReason(ctx = {}) {
  return buildApiExpansionHint(ctx.command) + coreBlockReason(ctx);
}

/**
 * #16659: quando tudo que o detector achou é `gh api` com expansão que ele não
 * lê, diz o que disparou e como contornar. #17059: idem para brace expansion
 * (sem citar o trecho, que pode ser segredo). Só texto: não decide nada.
 */
export function buildApiExpansionHint(command) {
  // Nunca lança: exceção aqui cairia no catch fail-open do hook e o deny sumiria.
  try {
    if (typeof command !== "string") return "";
    const invocations = findGhPrMergeInvocations(command);
    if (invocations.length === 0) return "";
    if (invocations.every((inv) => inv.brace === true)) {
      return (
        "[causa do texto abaixo: chaves com vírgula ou `..` sem aspas (brace expansion do shell). O guard não " +
        "sabe quais palavras o comando recebe e trata a chamada como possível merge. Contorno: ponha aspas em " +
        "volta do trecho com chaves ou escreva cada palavra literal; numa leitura, isso basta.] "
      );
    }
    if (!invocations.every((inv) => typeof inv.expansion === "string")) return "";
    const cited = [...new Set(invocations.map((inv) => inv.expansion))]
      .join(", ")
      .slice(0, 80)
      .replace(/\$([A-Za-z_]\w*)/g, (_, name) => (isDelimitedVar(command, name) ? `$${name}` : "$VAR"));
    return (
      `[gh api com expansão não resolvida: ${cited}. O guard não lê o valor e trata a chamada como possível merge. ` +
      "Contorno: escreva o endpoint (e o método) literal no comando; numa leitura sem -X nem -f, aspas duplas em " +
      "volta da variável do endpoint também bastam.] "
    );
  } catch {
    return "";
  }
}

/**
 * O nome aparece delimitado no comando? `$R"x"` chega do lexer como `$Rx`, com o
 * literal colado (que pode ser segredo) dentro do nome: sem delimitador visível,
 * a mensagem cita só `$VAR`.
 */
function isDelimitedVar(command, name) {
  return new RegExp(
    `\\$\\{[#!]?${name}(?!\\w)|\\$${name}(?=$|[\\s/;|&()<>.:,?=#@%+{}\\[\\]-]|"(?=$|[\\s/;|&)]))`,
  ).test(command);
}

/** Detecção para montar mensagem: falha vira lista vazia, nunca exceção. */
function invocationsForMessage(command) {
  try {
    return findGhPrMergeInvocations(command);
  } catch {
    return [];
  }
}

function coreBlockReason(ctx) {
  // #10926: GraphQL opaco não é prova de `gh pr merge`; não orientar
  // registro/concessão para quem só está consultando ou resolvendo threads.
  if (typeof ctx.command === "string") {
    const invocations = invocationsForMessage(ctx.command);
    if (invocations.length > 0 && invocations.every((inv) => inv.via === "api-graphql")) {
      return "gh api graphql bloqueado pelo guard mecânico (#5716): a query contém uma operação " +
        "de merge/alteração de refs ou não pode ser inspecionada estaticamente (expansão do shell, " +
        "arquivo ou flags opacas). Isso não significa que o comando execute gh pr merge. " +
        "Para consultar ou resolver threads, use query literal entre aspas simples e passe os valores " +
        "como variáveis GraphQL via -f/-F (ex.: -F n=\"$n\" e -f t=\"$t\"). " +
        "Não altere a identidade da sessão para liberar uma consulta. Operações reais de merge " +
        "continuam exclusivas do fluxo da coordenadora.";
    }
  }
  if (ctx.blockCause === "scan-degraded") {
    // #12547: com causa conhecida (junction de `data/` pendente), a mensagem
    // diz qual é e o que fazer, em vez do texto genérico de I/O.
    if (typeof ctx.scanDegradedReason === "string" && ctx.scanDegradedReason !== "") {
      return "gh pr merge bloqueado (#5716): varredura de sessões degradada. " + ctx.scanDegradedReason +
        " Não foi possível confirmar a coordenação e a serialização. Não altere a identidade da sessão.";
    }
    return "gh pr merge bloqueado (#5716): varredura de sessões degradada/ilegível. " +
      "Não foi possível confirmar a coordenação e a serialização; confira os erros de I/O em data/sessions/ " +
      "e renove o merge lock da coordenadora antes de tentar novamente. Não altere a identidade da sessão.";
  }
  if (ctx.blockCause === "not-authorized" && ctx.callerInLinkedWorktree === true) {
    return "gh pr merge bloqueado (#5716): payload.cwd aponta para um worktree vinculado. " +
      "Mesmo com session_id registrado, essa chamada não comprova ser da coordenadora top-level. " +
      buildReturnToMainCheckoutHint(ctx.mainCheckoutRoot) +
      " Não remova worktrees para liberar o guard.";
  }
  const hasScopedGrant = ctx.hasLiveGrant === true && ctx.grantPr !== undefined;
  const grantMissedTarget = hasScopedGrant && ctx.grantPr !== ctx.targetPr;
  let reason = grantMissedTarget ? `${BLOCK_REASON} ${SCOPED_GRANT_HINT}` : BLOCK_REASON;
  if (
    ctx.blockCause === "lock-held-other" ||
    ctx.blockCause === "contention-multi-coordinator" ||
    ctx.blockCause === "contention-grantee"
  ) {
    reason = `${reason} ${LOCK_CONTENTION_HINT}`;
  }
  // #7171: "not-authorized" cobre dois cenários bem diferentes — nunca teve
  // concessão nenhuma, ou TINHA uma e a consumiu (à mão) antes de mergear.
  // `ctx.grantWasConsumed` distingue os dois; sem o hint, o segundo caso via
  // a mesma orientação genérica de "peça uma concessão", que não nomeia o
  // erro real (chamou consume-merge-grant na ordem errada).
  if (ctx.blockCause === "not-authorized" && ctx.grantWasConsumed === true) {
    reason = `${reason} ${CONSUMED_GRANT_HINT}`;
  }
  return reason;
}

/**
 * #13287: abertura da recusa com o critério que de fato bloqueou, antes do
 * texto longo. Na rodada 261116 o bloqueio real foi de identidade (a sessão
 * não apareceu entre as coordenadoras naquele instante, `not-authorized`), mas
 * a única frase específica da mensagem era o sufixo de forma do #10618, e a
 * coordenadora concluiu que a forma do comando era o problema.
 */
export function describeBlockCause(blockCause, ctx = {}) {
  // Lock: no modo estrito a forma do comando decide QUAIS locks entram, então
  // ela pode ser parte da causa. Varredura degradada independe da forma.
  const lockScope =
    ctx.complex === true ? " Nesta forma de comando o guard confere o lock de todos os repos listados no fim." : "";
  const forma = ctx.complex === true ? " A forma do comando NÃO é a causa." : "";
  switch (blockCause) {
    case "not-authorized":
      if (ctx.callerInLinkedWorktree === true) {
        return "[causa: not-authorized — o cwd da chamada é um worktree vinculado, não o checkout principal.]";
      }
      return (
        "[causa: not-authorized — esta sessão não aparece entre as coordenadoras ativas do registro " +
        "(data/sessions/) neste instante e não tem concessão que cubra este PR." +
        (ctx.complex === true ? " A forma do comando não é a causa, mas nela concessão nem contaria (ver o fim)." : "") +
        "]"
      );
    case "lock-held-other":
      return `[causa: lock-held-other — o merge lock de um repo que o comando toca está com outra sessão.${lockScope}]`;
    case "contention-multi-coordinator":
      return `[causa: contention-multi-coordinator — há mais de uma coordenadora ativa e esta não detém o merge lock.${lockScope}]`;
    case "contention-grantee":
      return `[causa: contention-grantee — concessão válida, mas sem o merge lock com outra coordenadora ativa.${lockScope}]`;
    case "scan-degraded":
      return `[causa: scan-degraded — a varredura de data/sessions/ não foi confiável.${forma}]`;
    default:
      return typeof blockCause === "string" && blockCause !== "" ? `[causa: ${blockCause}]` : "";
  }
}

/**
 * Detecção de merge do guard com try/catch PRÓPRIO (#10689 L): exceção dentro
 * do detector é `isMerge: true` (com `error`), nunca o catch fail-open do fim
 * do hook. `diagnostics`: avisos do detector (config do gh ilegível), pra log.
 * `detect` é injetável só pros testes.
 */
export function detectMergeForGuard(command, { detect = isGhPrMergeCommand } = {}) {
  const diagnostics = [];
  try {
    const isMerge = detect(command, { onDiagnostic: (kind, details) => diagnostics.push({ kind, details }) });
    return { isMerge: isMerge === true, error: null, diagnostics };
  } catch (e) {
    return { isMerge: true, error: e instanceof Error ? e.message : String(e), diagnostics };
  }
}

/**
 * Resolução usada quando a detecção ou a resolução de alvo lançou (#10689 L):
 * modo ESTRITO com o diaria-studio e todo repo de `issue_repos` — nenhuma
 * concessão conta, todo lock é conferido.
 */
export function strictAllReposResolution(allowed = loadAllowedForeignRepos()) {
  return {
    mode: "strict",
    targets: [DIARIA_STUDIO_REPO, ...allowed],
    grantRepo: null,
    pr: null,
    explicitRepo: null,
    indeterminate: true,
    strictReason: "falha ao ler o comando (detecção ou resolução de alvo lançou erro)",
  };
}

/**
 * Filtro do despachante único (#14045): `true` quando o hook tem algo a
 * decidir. É o mesmo primeiro filtro do `runHook` abaixo (tool Bash +
 * `detectMergeForGuard`, que já trata exceção na detecção como merge). Puro:
 * não lê `data/` nem chama git; o despachante só roda o hook, em processo
 * próprio, quando ele dá `true`.
 */
export function appliesTo(payload) {
  if (payload.tool_name && payload.tool_name !== "Bash") return false;
  return detectMergeForGuard(payload.tool_input?.command).isMerge;
}

// #2019-style CLI guard — só roda o corpo do hook quando este arquivo é o
// entrypoint (nunca ao ser importado por test/block-gh-pr-merge-subagent-hook.test.ts).
const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => runHook(data));
}

export const OTHER_SHELL_GRANT_REASON =
  "gh pr merge bloqueado (#17052): há concessão de merge de uso único viva para esta sessão, e ela só é " +
  "consumida quando o merge roda na ferramenta Bash. Rode o mesmo gh pr merge pela ferramenta Bash.";

/**
 * Corpo do hook (#14045): recebe o stdin cru do PreToolUse e escreve a saída
 * JSON por `write`. O despachante único dos guards de Bash
 * (`pretooluse-bash-dispatch.mjs`) chama esta função no próprio processo; o
 * CLI acima passa o `process.stdout.write` de sempre. O corpo mantém a
 * indentação de antes do #14045 para o diff ficar só nas bordas.
 */
export async function runHook(data, write = (s) => process.stdout.write(s)) {
    try {
      const payload = JSON.parse(data || "{}");
      if (payload.tool_name && payload.tool_name !== "Bash") return;
      const command = payload.tool_input?.command;
      // #10689 L: a detecção tem try/catch PRÓPRIO — uma exceção dentro dela
      // não pode cair no catch fail-open do fim do hook. Exceção = merge, no
      // modo estrito (todo lock de todo repo permitido, nenhuma concessão).
      const detection = detectMergeForGuard(command);
      const diagnostics = detection.diagnostics;
      let detectionError = detection.error;
      if (!detection.isMerge) return;
      const repoRoot = resolveMainRepoRoot();
      if (repoRoot !== null) {
        if (detectionError !== null) {
          appendHookRunLog(repoRoot, "merge-guard", "warn", "merge_detection_error", { error: detectionError });
        }
        for (const d of diagnostics) appendHookRunLog(repoRoot, "merge-guard", "warn", d.kind, d.details);
      }
      // #10618 — ÔNUS DA PROVA INVERTIDO (`resolveMergeTargets`): o lock do
      // diaria-studio entra SEMPRE, salvo quando o comando inteiro casa a
      // whitelist estrita de um único merge de repo de fora permitido. Fora da
      // whitelist e da forma simples do studio, nenhuma concessão conta e
      // todo lock que o comando possa tocar é conferido. Lock e concessões são
      // POR REPO; a identidade (quem é coordenadora) segue global.
      let resolution;
      if (detectionError === null) {
        try {
          resolution = resolveMergeTargets(command, payload.cwd);
        } catch (e) {
          detectionError = e instanceof Error ? e.message : String(e);
          if (repoRoot !== null) {
            appendHookRunLog(repoRoot, "merge-guard", "warn", "merge_target_resolution_error", { error: detectionError });
          }
        }
      }
      if (resolution === undefined) resolution = strictAllReposResolution();
      const targetRepos = resolution.targets;
      const complex = resolution.mode === "strict";
      const singleRepo = resolution.grantRepo;
      // #11501: merge provado de um repo fora de issue_repos — a mensagem nomeia o lock conferido.
      const unlisted =
        typeof resolution.unlistedRepo === "string" ? { repo: resolution.unlistedRepo, pr: resolution.pr } : null;
      // #13287: critério que pôs o comando no modo estrito (vai na mensagem e no run-log).
      const strictReason =
        complex && typeof resolution.strictReason === "string" ? resolution.strictReason : null;
      if (repoRoot !== null) {
        appendHookRunLog(repoRoot, "merge-guard", complex ? "warn" : "info", "merge_target_repo", {
          mode: resolution.mode,
          targets: targetRepos,
          grantRepo: resolution.grantRepo,
          ...(strictReason !== null ? { strictReason } : {}),
        });
      }
      if (repoRoot === null) {
        // Nenhum candidato é o checkout do diaria-studio: não dá pra ler o
        // registro das rodadas. Mesmo tratamento de varredura degradada.
        write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason:
                `${buildApiExpansionHint(command)}${BLOCK_REASON} (#10618) Não foi possível localizar o checkout do diaria-studio (data/sessions/) ` +
                "a partir do cwd nem do diretório do hook — varredura de sessões indeterminada, bloqueado na dúvida." +
                buildRepoHint(targetRepos, complex, unlisted, strictReason),
            },
          }),
        );
        return;
      }
      // #6303 Finding B: usa a varredura completa (ids + degraded), não só o
      // Set — `shouldBlockGhPrMerge` precisa do sinal de degradação pra
      // decidir a leniência "solo".
      // #6621: `crossMachine: true` — a decisão de bloqueio precisa do
      // conjunto GLOBAL de coordenadoras (todas as máquinas), não só desta.
      // Ver docstring de `readActiveCoordinatorScan` acima.
      const scan = readActiveCoordinatorScan(repoRoot, Date.now(), { crossMachine: true });
      // #10618: o filtro por repo roda DENTRO do leitor, antes de escolher —
      // uma concessão viva de outro repo nunca esconde a do repo certo.
      // Comando com mais de um repo: concessão nenhuma vale (cada uma é de um repo só).
      // `let`: sem concessão no arquivo, o D1 pode tê-la (#13242, abaixo).
      let grant = singleRepo ? readLiveMergeGrantFor(repoRoot, payload.session_id, Date.now(), singleRepo) : null;
      // #10618: na whitelist/forma simples o PR já foi lido (inclusive da URL
      // canônica); fora delas nenhuma concessão conta e vale o extrator antigo.
      let targetPr;
      if (resolution.grantRepo !== null) targetPr = resolution.pr;
      else if (detectionError === null) {
        try {
          targetPr = extractGhPrMergeTargetPr(command);
        } catch {
          targetPr = undefined; // só alimenta o diagnóstico de concessão — nenhuma vale no estrito
        }
      }
      // #7171: só interessa quando NÃO há concessão viva (senão o bloqueio
      // nem seria "not-authorized") — diagnostica se a ausência é "nunca
      // teve" ou "teve e consumiu antes de mergear".
      const consumedGrant =
        grant === null && singleRepo ? readConsumedGrantFor(repoRoot, payload.session_id, Date.now(), singleRepo) : null;
      // #7303: auto-autorização só conta se, AGORA (não no instante em que
      // foi gravada), TODA coordenadora ativa continuar INALCANÇÁVEL
      // (#7546 — antes era "só `continuo`", ver
      // `onlyUnreachableCoordinatorsActive`) — defesa em profundidade contra
      // uma coordenadora que CONVERSA ter entrado no ar depois da
      // auto-autorização e antes deste merge.
      // `!scan.degraded` é exigido explicitamente aqui (achado do fleet
      // review da PR #7353): sem isto, uma varredura DEGRADADA (uma entrada
      // `overnight`/`develop` que falhou ao ler/parsear, ver `readActiveCoordinatorScan`)
      // podia deixar `scan.kinds` só com `continuo` por SUBCONTAGEM, e
      // `onlyUnreachableCoordinatorsActive` concluía "todas inalcançáveis"
      // por engano.
      // Downstream, `classifyMergeBlockCause` já bloqueia de qualquer forma
      // via `ctx.scanDegraded` (a exceção exige coordenadora com lock próprio,
      // nunca ctx.hasSelfAuthorization) — então isto nunca foi um bypass real de
      // merge. Mas `hasSelfAuthorization` ficar `true` num estado que a
      // varredura não confirma é uma inconsistência interna que um refactor
      // futuro (ex: reordenar os checks de `classifyMergeBlockCause`)
      // poderia transformar em bypass de verdade — fechado aqui na origem,
      // não só confiando no check posterior.
      const selfAuth = singleRepo
        ? readLiveSelfAuthorizationFor(repoRoot, payload.session_id, Date.now(), singleRepo)
        : null;
      const selfAuthStillValid =
        selfAuth !== null && !scan.degraded && onlyUnreachableCoordinatorsActive(scan);
      // #12842: o merge lock e a marca de consumo da concessão também vivem
      // no D1, que exclui ENTRE máquinas (o arquivo de data/sessions/ não,
      // #6182). Os dois lados entram: o holder do D1 soma ao do arquivo
      // (`combineWithD1LockHolders`, POR REPO, antes de colapsar os repos —
      // regras no docblock dela). D1 que não respondeu fica de fora daquele
      // repo, com rastro no run-log e aviso visível (`systemMessage`): falha
      // do D1 nunca bloqueia merge (nem libera um que o arquivo bloquearia),
      // mas também não passa em silêncio.
      const d1 = d1LocksClientForHook(repoRoot);
      const d1Notices = [];
      // #14977: 1ª falha PERMANENTE desta chamada (ou D1 configurado mas
      // indisponível) — vira a issue de alarme da máquina, uma vez por chamada.
      let d1PermanentAlarm = null;
      const notePermanent = (what, r) => {
        if (r.permanent && d1PermanentAlarm === null) d1PermanentAlarm = { what, error: r.error };
      };
      if (d1.reason) {
        appendHookRunLog(repoRoot, "merge-guard", "warn", "d1_locks_unavailable", { reason: d1.reason });
        d1PermanentAlarm = { what: D1_CLIENT_UNAVAILABLE_WHAT, error: d1.reason };
        d1Notices.push(`d1-locks (#12842): D1 configurado mas indisponível (${d1.reason}) — valeu só o lock LOCAL.`);
      }
      // Uma posição por repo, sempre: leitura que falhou vira `[]` (sem
      // resposta) naquela posição, nunca some da lista.
      const d1HoldersByRepo = targetRepos.map(() => []);
      let d1GrantConsumed = false;
      let grantFromD1 = false;
      if (d1.client) {
        // #13242: sem concessão no arquivo, procura a do D1 (gravada pelo
        // grant-merge da coordenadora de outra máquina). Em paralelo com os
        // locks; a marca de consumo dela vem numa 2ª leitura, só se existir.
        const [lockReads, fileMarkerRead, d1GrantRead] = await Promise.all([
          Promise.all(targetRepos.map((r) => d1ReadLockHolder(d1.client, mergeLockD1Name(r)))),
          grant !== null ? d1ReadLockHolder(d1.client, mergeGrantConsumedD1Name(grant)) : Promise.resolve(null),
          grant === null && singleRepo ? d1ReadMergeGrant(d1.client, payload.session_id, singleRepo) : Promise.resolve(null),
        ]);
        let markerRead = fileMarkerRead;
        if (d1GrantRead !== null && !d1GrantRead.ok) {
          appendHookRunLog(repoRoot, "merge-guard", d1GrantRead.permanent ? "error" : "warn", "d1_grant_read_failed", {
            error: d1GrantRead.error,
            permanent: d1GrantRead.permanent,
          });
          d1Notices.push(d1HookFailureNotice("concessão de merge", d1GrantRead.error, d1GrantRead.permanent));
          notePermanent("merge-guard: concessão de merge", d1GrantRead);
        } else if (d1GrantRead?.ok && d1GrantRead.value) {
          // #13577: concedente fora da varredura (registro ausente ou parado
          // no sync desta máquina) — a presença dela no D1 a atesta. Leitura
          // que falha não atesta nada: a concessão do D1 fica de fora. Em
          // paralelo com a marca de consumo (as duas só dependem da linha
          // lida), para o hook não somar mais uma ida ao D1 ao tempo total.
          let d1Presence = null;
          const needsPresence = !scan.ids.has(d1GrantRead.value.grantedBy);
          const [presenceRead, d1GrantMarkerRead] = await Promise.all([
            needsPresence ? d1ReadCoordinatorPresence(d1.client, d1GrantRead.value.grantedBy) : Promise.resolve(null),
            d1ReadLockHolder(d1.client, mergeGrantConsumedD1Name(d1GrantRead.value)),
          ]);
          if (presenceRead !== null) {
            if (presenceRead.ok) d1Presence = presenceRead.value;
            else {
              appendHookRunLog(
                repoRoot,
                "merge-guard",
                presenceRead.permanent ? "error" : "warn",
                "d1_presence_read_failed",
                { error: presenceRead.error, permanent: presenceRead.permanent },
              );
              d1Notices.push(
                d1HookFailureNotice("presença da concedente", presenceRead.error, presenceRead.permanent),
              );
              notePermanent("merge-guard: presença da concedente", presenceRead);
            }
          }
          // #13603: o motivo da recusa vai ao run-log, no vocabulário do TS.
          const rejectReason = d1MergeGrantRejectReason(
            d1GrantRead.value,
            payload.session_id,
            scan,
            readMergeGrantConsumptions(repoRoot),
            Date.now(),
            d1Presence,
          );
          const accepted = rejectReason === null ? d1GrantRead.value : null;
          const grantorVia = scan.ids.has(d1GrantRead.value.grantedBy) ? "scan" : d1Presence ? "d1-presence" : "none";
          const presenceNotice =
            accepted !== null && grantorVia === "d1-presence"
              ? d1PresenceGrantNotice(d1GrantRead.value.grantedBy, d1Presence)
              : null;
          appendHookRunLog(repoRoot, "merge-guard", "info", "d1_grant_found", {
            grantedBy: d1GrantRead.value.grantedBy,
            grantedAt: d1GrantRead.value.grantedAt,
            accepted: accepted !== null,
            ...(rejectReason !== null ? { rejectReason } : {}),
            grantorVia,
            ...(grantorVia === "d1-presence" ? { presenceMachineTag: d1Presence?.machineTag ?? null } : {}),
            ...(presenceNotice !== null ? { notice: presenceNotice } : {}),
          });
          if (presenceNotice !== null) {
            // #13596: a presença é autodeclarada (quem tem a credencial do D1
            // a grava para qualquer id). Aceitar por ela nunca passa calado:
            // o texto completo vai ao stderr e ao run-log. #13603: no
            // `systemMessage` (visível a cada merge), texto neutro, e nenhum
            // quando a presença é de outra máquina, o caminho normal.
            process.stderr.write(`${presenceNotice}\n`);
            const systemNotice = d1PresenceGrantSystemNotice(d1GrantRead.value.grantedBy, d1Presence);
            if (systemNotice !== null) d1Notices.push(systemNotice);
          }
          if (accepted !== null) {
            grant = accepted;
            grantFromD1 = true;
            // `accepted` é a própria linha lida: a marca já veio no Promise.all acima.
            markerRead = d1GrantMarkerRead;
          }
        }
        lockReads.forEach((r, i) => {
          if (r.ok) {
            d1HoldersByRepo[i] = [r.value];
            return;
          }
          appendHookRunLog(repoRoot, "merge-guard", r.permanent ? "error" : "warn", "d1_lock_read_failed", {
            repo: targetRepos[i],
            error: r.error,
            permanent: r.permanent,
          });
          d1Notices.push(d1HookFailureNotice(`merge lock de ${targetRepos[i]}`, r.error, r.permanent));
          notePermanent(`merge-guard: merge lock de ${targetRepos[i]}`, r);
        });
        if (markerRead !== null && markerRead.ok) d1GrantConsumed = typeof markerRead.value === "string";
        else if (markerRead !== null) {
          appendHookRunLog(repoRoot, "merge-guard", markerRead.permanent ? "error" : "warn", "d1_grant_marker_read_failed", {
            error: markerRead.error,
            permanent: markerRead.permanent,
          });
          d1Notices.push(d1HookFailureNotice("marca de consumo da concessão", markerRead.error, markerRead.permanent));
          notePermanent("merge-guard: marca de consumo da concessão", markerRead);
          // #13242: a concessão que só o D1 conhece não vale sem a conferência
          // do consumo (a do arquivo segue o fail-open de sempre): esta porta
          // é nova, e na dúvida fica fechada.
          if (grantFromD1) grant = null;
        }
      }
      if (d1Notices.length > 0) process.stderr.write(`${d1Notices.join("\n")}\n`);
      if (d1PermanentAlarm !== null) {
        const alarm = d1HookPermanentAlarm(repoRoot, d1PermanentAlarm.what, d1PermanentAlarm.error);
        appendHookRunLog(repoRoot, "merge-guard", alarm.status === "failed" ? "warn" : "info", "d1_hook_permanent_alarm", {
          what: d1PermanentAlarm.what,
          ...alarm,
        });
      }
      // Concessão já consumida segundo o D1 (consumo gravado por outra
      // máquina cujo registro ainda não sincronizou): não vale mais.
      const liveGrant = d1GrantConsumed ? null : grant;
      const ctx = {
        // #6296: os dois sinais que o guard passou a compor — a janela
        // concedida por uma coordenadora, e quem segura o merge lock agora.
        // #6303 Finding S: `grantPr`/`targetPr` escopam a concessão ao PR
        // real sendo mergeado, em vez de bypassar o guard incondicionalmente.
        hasLiveGrant: liveGrant !== null,
        grantPr: liveGrant?.pr,
        // #7303: mesmo tratamento aditivo — auto-autorização é uma 3ª porta
        // de identidade, sujeita à MESMA composição com o merge lock.
        hasSelfAuthorization: selfAuthStillValid,
        selfAuthPr: selfAuthStillValid ? selfAuth?.pr : undefined,
        targetPr,
        // #10618: o lock de CADA repo envolvido; o mais restritivo decide.
        // #12842: o D1 entra por cima do arquivo, repo a repo
        // (`combineWithD1LockHolders`), e só então os repos colapsam.
        mergeLockHolder: combineMergeLockHoldersWithD1(
          targetRepos.map((r) => readMergeLockHolder(repoRoot, Date.now(), r)),
          d1HoldersByRepo,
          payload.session_id,
        ),
        // #6303 Finding B: varredura degradada não pode alimentar a
        // leniência "sou a única coordenadora, posso sem lock".
        scanDegraded: scan.degraded,
        // #12547: causa conhecida da degradação (ex.: junction de `data/`
        // pendente), pra mensagem de bloqueio nomear causa e ação.
        scanDegradedReason: scan.degradedReason,
        // #7702: as duas metades da leniência "rodada sem autoridade de
        // merge não bloqueia sessão interativa". Calculadas aqui (I/O) e
        // consumidas por `classifyMergeBlockCause`, que segue pura.
        roundsLackMergeAuthority: everyActiveRoundLacksMergeAuthority(scan),
        callerIsLiveInteractive: readLiveInteractiveRegistrationFor(repoRoot, payload.session_id),
        // #7223 review (achado #7171 parte 2) — ver docblock de
        // `resolveGrantWasConsumed`: só conta quando o PR da concessão
        // consumida bate com o PR sendo mergeado agora.
        grantWasConsumed: resolveGrantWasConsumed(d1GrantConsumed ? grant : consumedGrant, targetPr),
        // #7712: `payload.cwd` — nunca o cwd do processo deste hook (ver
        // docblock de `isCallerInLinkedWorktree` pro porquê).
        callerInLinkedWorktree: isCallerInLinkedWorktree(payload.cwd),
        // #11449: destino do `cd` sugerido quando o veto é por worktree.
        mainCheckoutRoot: repoRoot,
      };
      // #10618: os comandos citados no motivo miram o lock do diaria-studio por
      // padrão — PR de outro repo precisa do --repo.
      const blockReasonFor = (cause) => {
        const found = invocationsForMessage(command);
        const graphqlOnly = found.length > 0 && found.every((inv) => inv.via === "api-graphql");
        // #13287: o critério que bloqueou vem primeiro.
        const head = graphqlOnly ? "" : describeBlockCause(cause, { ...ctx, complex });
        return (
          (head ? `${head} ` : "") +
          buildBlockReason({ ...ctx, blockCause: cause, command }) +
          (graphqlOnly ? "" : buildRepoHint(targetRepos, complex, unlisted, strictReason))
        );
      };
      // #17052: o consumo da concessão (PostToolUse) só roda no `Bash`; liberar
      // por outra ferramenta de shell deixaria a concessão de uso único viva.
      if (payload.other_shell_tool && liveGrant !== null) {
        // #17150: a causa que o Bash daria vai junto, na mesma recusa. O `try`
        // é próprio: exceção aqui cairia no catch fail-open e liberaria o merge.
        let reason = OTHER_SHELL_GRANT_REASON;
        let blockCause = null;
        try {
          blockCause = classifyMergeBlockCause(scan.ids, payload.session_id, ctx);
          if (blockCause !== null) reason = `${blockReasonFor(blockCause)}\n${OTHER_SHELL_GRANT_REASON}`;
        } catch {
          // fica só o motivo da ferramenta
        }
        appendHookRunLog(repoRoot, "merge-guard", "warn", "merge_guard_grant_other_shell", {
          tool: payload.other_shell_tool,
          sessionId: payload.session_id,
          blockCause,
        });
        write(
          JSON.stringify({
            ...(d1Notices.length > 0 ? { systemMessage: d1Notices.join("\n") } : {}),
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }),
        );
        return;
      }
      // #6497: classifica a causa UMA vez e reusa — `shouldBlockGhPrMerge`
      // decide SE bloqueia (mesmo cálculo), `buildBlockReason` usa o motivo
      // pra emitir o hint de merge lock só quando ele é de fato a causa real.
      const blockCause = classifyMergeBlockCause(scan.ids, payload.session_id, ctx);
      appendHookRunLog(repoRoot, "merge-guard", blockCause === null ? "info" : "warn", "merge_guard_decision", {
        blockCause,
        sessionId: payload.session_id,
        cwd: payload.cwd,
        sessionFoundInCoordinators: scan.ids.has(payload.session_id),
        // #13301: a identidade veio de cópia `.json.conflictN` (real ausente).
        ...(scan.viaConflictCopy?.has(payload.session_id) ? { sessionFoundViaConflictCopy: true } : {}),
        isCoordinator: scan.ids.has(payload.session_id) && ctx.callerInLinkedWorktree !== true,
        callerInLinkedWorktree: ctx.callerInLinkedWorktree,
        scanDegraded: scan.degraded,
        ...(scan.degradedReason ? { scanDegradedReason: scan.degradedReason } : {}),
        mergeLockHolder: ctx.mergeLockHolder,
      });
      // #12842: falha do D1 aparece ao usuário, permita ou bloqueie.
      const d1SystemMessage = d1Notices.length > 0 ? { systemMessage: d1Notices.join("\n") } : {};
      if (blockCause !== null) {
        write(
          JSON.stringify({
            ...d1SystemMessage,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: blockReasonFor(blockCause),
            },
          }),
        );
      }
      // Sem bloqueio: não emitir decisão — cai no fluxo normal de permissão.
      // Só o aviso do D1, quando houver (`systemMessage` não decide nada).
      else if (d1Notices.length > 0) write(JSON.stringify(d1SystemMessage));
    } catch (err) {
      // Fail-open, sempre: um hook quebrado não pode travar `gh pr merge`
      // legítimo de uma sessão coordenadora ou interativa comum. Avisa (#17625).
      warnHookFailure("block-gh-pr-merge-subagent", err, { write });
    }
}
