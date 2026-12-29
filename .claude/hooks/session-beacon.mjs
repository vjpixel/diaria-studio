// PreToolUse hook — mantém um "beacon" de atividade por sessão em
// `data/sessions/`, escrito AUTOMATICAMENTE a cada chamada de ferramenta
// (#6168 Parte B).
//
// Wired em .claude/settings.json sob hooks.PreToolUse, matcher
// "Bash|Edit|Write|NotebookEdit|AskUserQuestion|mcp__.*" (#7194: ampliado de
// "Bash|Edit|Write|NotebookEdit" — o matcher original não cobria `mcp__*` nem
// `AskUserQuestion`, então uma sessão presa numa chamada MCP longa ou num
// gate esperando o editor não emitia heartbeat nenhum e ficava indistinguível
// de morta; `test/claude-settings-hooks-exec-form.test.ts` já trava a FORMA
// dos hooks, `test/session-beacon-matcher.test.ts` trava este MATCHER).
//
// ─────────────────────────────────────────────────────────────────────────
// POR QUE ISTO É UM HOOK, E NÃO UM PASSO DE SKILL
// ─────────────────────────────────────────────────────────────────────────
//
// O argumento central de desenho da #6168 é uma observação sobre o próprio
// repo: **o que depende de skill lembrar, não acontece.** Três mecanismos
// corretos, testados e inertes provaram isso:
//
//   - #5156 item 6 — `heartbeat --active-worktrees N` nunca foi chamado por
//     skill nenhuma. O read-path existe e é testado; o campo fica `undefined`
//     pra sempre, há meses.
//   - #6160 — `register` nunca recebia `--pid` de overnight/develop, então o
//     branch "processo vivo protege o registro" do GC era inalcançável
//     justamente pros 2 kinds que mais rodam. Fechado por HOOK
//     (`inject-session-id.mjs`), não por skill.
//   - #5156 item 11 — `plan.session_id` tem rollout pendente; nenhuma skill
//     grava.
//
// Por isso o beacon roda no `PreToolUse`, que o harness executa em TODA
// chamada de ferramenta de TODA sessão — registrada ou não, skill ou
// conversa comum. Nenhuma skill precisa cooperar, e é essa propriedade que
// fecha o buraco 3 da issue (sessão interativa invisível ao registro —
// incidente #5751, em que o `300` segurava #5738 em `claimed_issues`
// enquanto uma sessão interativa a implementava e mergeava em paralelo).
//
// ─────────────────────────────────────────────────────────────────────────
// A OBJEÇÃO QUE QUASE DERRUBOU ISTO, E COMO ELA FOI RESPONDIDA
// ─────────────────────────────────────────────────────────────────────────
//
// Uma sessão peer, ao ser convidada a se registrar, RECUSOU de propósito, com
// um argumento correto: "esta sessão não emite heartbeat depois que a conversa
// termina" — registrar deixaria uma claim órfã, trocando risco de colisão por
// risco de bloqueio permanente, "que é pior porque não se resolve sozinho".
//
// Metade da objeção morre com o próprio hook: o heartbeat é automático
// ENQUANTO a sessão está viva, sem ninguém lembrar de nada. A outra metade é
// real — quando a conversa acaba, as chamadas param e o registro sobrevive —
// e foi respondida em `scripts/lib/session-registry.ts` com janelas próprias
// pro kind `interactive`: `INTERACTIVE_SOFT_STALE_MS` (15 min, contra 90) e
// `GC_INTERACTIVE_MAX_AGE_MS` (2h, contra 7 dias). Sem essas duas constantes,
// este hook PIORARIA o problema que existe pra resolver.
//
// ─────────────────────────────────────────────────────────────────────────
// BLAST RADIUS (decisões explícitas, não efeitos colaterais)
// ─────────────────────────────────────────────────────────────────────────
//
// Registrar sessões interativas muda o significado de "existe sessão ativa"
// pra três consumidores. Cada um foi tratado, e `test/session-beacon-*.test.ts`
// trava os três:
//
//   1. `scripts/cleanup-merged-worktrees.ts` → `shouldSkipForSharedSession`
//      pulava a varredura se QUALQUER sessão estivesse ativa. Com interativas
//      registrando, passaria a pular SEMPRE. Corrigido lá: filtra por kind
//      coordenador.
//   2. `.claude/hooks/block-gh-pr-merge-subagent.mjs` → `COORDINATOR_KINDS`
//      NÃO recebe o kind novo. Interativa não é coordenadora e não vira uma
//      por relabel; o caminho legítimo dela pro merge é a concessão de janela
//      (#6296), nunca o kind.
//   3. `isIssueClaimedByOther` → claim de interativa BLOQUEIA overnight/
//      develop. É premissa deliberada: é literalmente o caso do #5751.
//
// ─────────────────────────────────────────────────────────────────────────
// CUSTO E FAIL-OPEN
// ─────────────────────────────────────────────────────────────────────────
//
// Roda em toda chamada de ferramenta, então não pode custar caro: nada é
// esperado de subprocesso (a branch sai de ler `.git/HEAD`; a raiz do checkout
// principal sai de ler `.git`), e um throttle de `MIN_WRITE_INTERVAL_MS` evita reescrever
// o arquivo quando nada mudou — `data/sessions/` vive sob o link `data/`
// (Google Drive), e escrita de alta frequência ali é exatamente o que gera cópia
// de conflito (`-safeBackup-NNNN` no OneDrive, #5427/#6130).
//
// Desde o #17681 a leitura e a escrita em `data/sessions/` acontecem num filho
// destacado, que ninguém espera. O registro continua no mesmo arquivo e formato.
//
// Fail-open TOTAL, sem exceção: este hook não altera nem bloqueia nada (a única
// saída é um `systemMessage` de aviso) e engole toda exceção. Um beacon quebrado pode custar
// visibilidade; nunca pode custar uma chamada de ferramenta do editor.
//
// Self-contained (nenhum import de `scripts/*.ts`): mesma razão documentada em
// `pr-create-review.mjs` e `block-gh-pr-merge-subagent.mjs` — um import
// estático de `.ts` quebra o hook inteiro, em silêncio, num Node sem
// type-stripping nativo. **Precisão sobre o que é testado (#6303 Finding M —
// a afirmação anterior aqui, "as constantes duplicadas aqui são travadas
// contra a fonte", era imprecisa: `test/session-beacon-hook.test.ts` só
// comparava a função/constante DESTE arquivo contra um literal, nunca
// importava a versão irmã de `session-registry.ts` lado a lado — dois pinos
// independentes, cada um certo por coincidência):** o cross-check DE
// VERDADE — `TOUCHED_PATHS_CAP`, `normalizePath`/`normalizeBeaconPath`,
// `collapsePaths`/`collapseTouchedPaths` importados dos DOIS módulos e
// comparados — mora em `test/session-beacon-blast-radius.test.ts` (describe
// "#6303 Findings L/M/J"). `test/session-beacon-hook.test.ts` continua
// testando o COMPORTAMENTO das funções deste arquivo isoladamente (útil por
// si só), mas não prova mais paridade cruzada nenhuma — nem o título dos
// testes lá afirma isso.

import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostname, tmpdir } from "node:os";
import { breakStaleLock, tryAcquireOwnedLock } from "./lib/registry-lock.mjs";
import { appendHookRunLog, drainHookRunLogSpool, hookDataSyncMode, spawnDetachedNode, spawnInSlot } from "./lib/hook-run-log.mjs";
import { isEndedSessionRecord, isRecordEndedBy, latestEndMs, readEndedEvents } from "./lib/session-ended.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

/** Kind das sessões registradas por este hook. Nunca coordenador — ver blast radius 2. */
export const BEACON_KIND = "interactive";

/**
 * Duplicado de `COORDINATOR_SESSION_KINDS` (`scripts/lib/session-registry.ts`)
 * — hook self-contained, mesma razão documentada em `pr-create-review.mjs`/
 * `block-gh-pr-merge-subagent.mjs`. `test/session-beacon-blast-radius.test.ts`
 * trava que os dois conjuntos não divergem.
 *
 * Usado por `findExistingSessionFile` (#6326 fleet review item 3) pra
 * preferir um registro COORDENADOR sobre um `interactive` pro MESMO
 * sessionId, em vez de decidir por ordem alfabética — ver docstring de
 * `findExistingSessionFile`.
 */
export const COORDINATOR_KIND_PREFIXES = ["overnight", "develop", "continuo"];

/** Duplicado de `TOUCHED_PATHS_CAP` em session-registry.ts (hook self-contained). */
export const TOUCHED_PATHS_CAP = 200;

/**
 * Não reescreve o registro se o último write foi há menos que isto E nada
 * mudou (nenhum caminho novo, mesma branch, mesmo verbo). Ver "CUSTO" acima.
 */
export const MIN_WRITE_INTERVAL_MS = 5000;

/** Diferença de relógio tolerada num `lastHeartbeat` adiantado (#17681). */
const MAX_CLOCK_SKEW_MS = 60 * 1000;

/** Sanitiza o hostname pra nome de arquivo seguro. Nunca lança. */
export function machineTag() {
  try {
    return (hostname() || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  } catch {
    return "unknown";
  }
}

/**
 * Resolve a raiz do checkout PRINCIPAL **sem spawnar processo** — os hooks
 * irmãos usam `git rev-parse --git-common-dir`, que é correto mas custa um
 * subprocesso; aqui isso rodaria a cada chamada de ferramenta.
 *
 * Regras, todas por leitura de arquivo:
 *   - `<dir>/.git` é DIRETÓRIO  → `<dir>` já é o checkout principal.
 *   - `<dir>/.git` é ARQUIVO    → conteúdo `gitdir: <main>/.git/worktrees/<nome>`;
 *     subir 3 níveis a partir dali devolve `<main>`.
 * Devolve `null` quando não dá pra determinar — o caller então não faz nada
 * (fail-open).
 */
export function resolveMainRepoRootNoSpawn(startDir, fs = { existsSync, readFileSync, statIsDirectory }) {
  try {
    const gitPath = join(startDir, ".git");
    if (!fs.existsSync(gitPath)) return null;
    if (fs.statIsDirectory(gitPath)) return startDir;
    const raw = fs.readFileSync(gitPath, "utf8");
    const match = /gitdir:\s*(.+)/.exec(raw);
    if (!match) return null;
    const gitDir = resolvePath(startDir, match[1].trim());
    // .../<main>/.git/worktrees/<nome>  →  sobe worktrees/<nome> e o .git
    const worktreesDir = dirname(gitDir);
    if (dirname(worktreesDir).endsWith(".git") || /[\\/]\.git$/.test(dirname(worktreesDir))) {
      return dirname(dirname(worktreesDir));
    }
    return null;
  } catch {
    return null;
  }
}

/** Helper injetável — `statSync(...).isDirectory()` via import ESM real (`node:fs`). */
function statIsDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    try {
      // Fallback: readdirSync lança ENOTDIR em arquivo, o que responde a mesma pergunta.
      readdirSync(path);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * `true` quando `startDir` é um worktree VINCULADO (`.git` é ARQUIVO com
 * `gitdir:`), `false` quando é o checkout principal (`.git` é DIRETÓRIO) ou
 * quando não dá pra determinar (#6303 review cruzado, P2).
 *
 * Usado pra não registrar subagente: todo implementador despachado via
 * `Agent` roda com `isolation: "worktree"`, então o próprio arquivo deste
 * hook mora num worktree vinculado. Ver o racional completo no entrypoint.
 *
 * Fail-open pro lado de REGISTRAR (`false` na dúvida): se não deu pra ler o
 * `.git`, o comportamento volta a ser o de antes deste guard. Errar aqui
 * custa um registro a mais, não um registro a menos — e um registro a menos
 * seria justamente cegar o `conflicts` da sessão real.
 */

/**
 * Deriva a lista (path, branch, worktreeName) de TODOS os worktrees
 * conhecidos pelo repo — equivalente a `git worktree list --porcelain`, mas
 * sem spawnar processo (mesma disciplina do resto do hook): lê
 * `.git/worktrees/<nome>/HEAD` (branch) e `.git/worktrees/<nome>/gitdir`
 * (path absoluto do worktree — o arquivo contém `<worktree>/.git`, basta
 * remover o sufixo).
 *
 * **Correção do #7722 item 2 — a versão anterior (#7810) nunca produzia
 * saída no caminho real de uso.** Ela só populava `out` quando `startDir` em
 * SI já era um worktree vinculado (checava `.git` do `startDir` ser ARQUIVO
 * antes de fazer `push`) — mas o beacon NUNCA roda a partir de um worktree
 * vinculado: `isLinkedWorktree` faz o entrypoint retornar antes disso (todo
 * subagente com `isolation: "worktree"` não emite beacon, ver blast radius
 * acima). O único `startDir` que chega até aqui é o checkout PRINCIPAL —
 * coordenador ou sessão interativa — que é exatamente o caso `.git` é
 * DIRETÓRIO. A versão anterior devolvia sempre `null` nesse caso: a função
 * ficava morta em produção apesar de exportada e coberta só por asserts de
 * string (nunca executada contra um worktree real).
 *
 * Independe de qual worktree a chamada Bash ATUAL fez `cd` — o ponto central
 * desta issue é que a sessão não tem cwd estável (`cd` por chamada), então
 * em vez de adivinhar "em qual worktree a chamada de agora está", listamos
 * TODOS os worktrees ativos do repo, sempre. `resolveMainRepoRootNoSpawn`
 * já resolve pro mesmo `mainRoot` seja `startDir` o checkout principal ou um
 * worktree vinculado — esta função funciona a partir de qualquer um dos
 * dois, não só do checkout principal.
 *
 * `path` pode vir `null` se `gitdir` estiver ausente/ilegível — degrada para
 * só `(worktreeName, branch)`, nunca lança. Entradas com HEAD detached (sem
 * `ref: refs/heads/...`) são omitidas — mesma regra de `readCurrentBranch`.
 *
 * `null` (fail-open) quando não há `.git/worktrees/` (repo sem worktree
 * nenhum) ou qualquer falha de leitura.
 */
export function resolveWorktreeBranches(startDir) {
  try {
    // `resolveMainRepoRootNoSpawn` já devolve o próprio `startDir` quando
    // `<startDir>/.git` é DIRETÓRIO (checkout principal) — não precisa de
    // fallback adicional aqui.
    const mainRoot = resolveMainRepoRootNoSpawn(startDir);
    if (!mainRoot) return null;
    const wtDir = join(mainRoot, ".git", "worktrees");
    if (!existsSync(wtDir)) return null;
    const entries = readdirSync(wtDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    const out = [];
    for (const e of entries) {
      const wtName = e.name;
      const wtMetaDir = join(wtDir, wtName);
      const headPath = join(wtMetaDir, "HEAD");
      if (!existsSync(headPath)) continue;
      const head = readFileSync(headPath, "utf8").trim();
      const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (!m) continue; // detached HEAD no worktree — sem branch, pula
      let path = null;
      try {
        const gitdirPath = join(wtMetaDir, "gitdir");
        if (existsSync(gitdirPath)) {
          path = normalizePath(readFileSync(gitdirPath, "utf8").trim()).replace(/\/\.git$/, "");
        }
      } catch {
        path = null; // path é bônus — branch/worktreeName seguem úteis sem ele
      }
      out.push({ worktreeName: wtName, branch: m[1], path });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/**
 * Sobe de `startDir` procurando o primeiro ancestral com `.git` (arquivo OU
 * diretório) — sem spawnar processo (mesma disciplina do resto deste
 * arquivo). `null` se nada for achado até `maxDepth` níveis ou em qualquer
 * falha de I/O (fail-soft: o chamador cai de volta pro comportamento
 * anterior a este helper existir).
 *
 * #7712 achado colateral: existe especificamente pra resolver `cwdRoot` a
 * partir de `payload.cwd` — o cwd REAL da chamada que disparou o hook —, em
 * vez de `import.meta.url` (a localização do PRÓPRIO arquivo do hook).
 * Medição direta (10/09/2026, mesmo método da 4ª medição do #7712 pra
 * `inject-session-id.mjs`): instrumentar a cópia deste hook dentro de um
 * worktree de subagente (`isolation: "worktree"`) e disparar uma chamada
 * Bash real não produziu NENHUM efeito — o hook que de fato roda é sempre a
 * cópia do checkout PRINCIPAL (`${CLAUDE_PROJECT_DIR}` fixo na raiz
 * original da sessão em `.claude/settings.json`). Isso confirma que
 * `hookDir`/`cwdRoot` derivados de `import.meta.url` resolvem SEMPRE pro
 * checkout principal — nunca pro worktree do subagente — e por isso
 * `isLinkedWorktree(cwdRoot)` nunca reconhecia um subagente de worktree como
 * tal: o guard "#6303 review cruzado — NÃO registrar subagente" (ver mais
 * abaixo) tinha o discriminador sempre falso pra esse caso.
 *
 * `payload.cwd` não é garantido ser a raiz exata do worktree/checkout (a
 * sessão pode ter feito `cd` pra um subdiretório) — daí a subida, em vez de
 * assumir `.git` direto em `payload.cwd` como `resolveMainRepoRootNoSpawn`
 * faz. `maxDepth=8` é folgado pra qualquer profundidade real do repo
 * (`scripts/lib/shared/...` já é o caso mais fundo hoje, 3 níveis).
 */
export function findGitRootNoSpawn(startDir, maxDepth = 8) {
  try {
    if (typeof startDir !== "string" || startDir.trim() === "") return null;
    let dir = startDir;
    for (let i = 0; i < maxDepth; i++) {
      if (existsSync(join(dir, ".git"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null; // raiz do filesystem, sem achar .git
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

export function isLinkedWorktree(startDir) {
  try {
    const gitPath = join(startDir, ".git");
    if (!existsSync(gitPath)) return false;
    return !statIsDirectory(gitPath);
  } catch {
    return false;
  }
}

/**
 * Lê a branch corrente a partir de `.git/HEAD` (do worktree, quando for um).
 * `null` em detached HEAD ou qualquer falha — nunca lança, nunca spawna.
 */
export function readCurrentBranch(startDir) {
  try {
    const gitPath = join(startDir, ".git");
    if (!existsSync(gitPath)) return null;
    let gitDir = gitPath;
    if (!statIsDirectory(gitPath)) {
      const match = /gitdir:\s*(.+)/.exec(readFileSync(gitPath, "utf8"));
      if (!match) return null;
      gitDir = resolvePath(startDir, match[1].trim());
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return ref ? ref[1] : null; // detached HEAD → null, de propósito
  } catch {
    return null;
  }
}

/** Normaliza caminho pra comparação cross-máquina. Espelha `normalizeBeaconPath`. */
export function normalizePath(path) {
  return String(path)
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/**
 * Extrai o(s) caminho(s) que a chamada de ferramenta vai tocar, relativos à
 * raiz. Só Edit/Write/NotebookEdit têm `file_path` — para `Bash` retorna
 * vazio de propósito: parsear caminho de linha de comando é frágil, e o sinal
 * que interessa do Bash é o VERBO (ver `sniffVerb`), não os arquivos.
 *
 * #6303 Finding U: `path.relative()` entre DRIVES diferentes no Windows
 * (`C:\foo` vs `D:\bar\x.txt`) não devolve uma string começando com `..` — o
 * guard `rel.startsWith("..")` sozinho não pega esse caso, e uma string sem
 * sentido (o path ABSOLUTO do outro drive, sem transformação nenhuma —
 * `path.relative` não sabe cruzar drives) entraria em `touched_paths`. Hoje
 * é latente (o repo, worktrees, scratchpad e o link `data/` vivem todos
 * no mesmo drive nesta máquina) e o pior efeito é POLUIÇÃO do campo, nunca
 * falso-negativo — mas o segundo guard (`isAbsolute(rel)`, o sinal confiável
 * de "não há caminho relativo real entre os dois") é barato e fecha a
 * lacuna por completo.
 */
export function extractTouchedPaths(toolName, toolInput, repoRoot) {
  const filePath = toolInput?.file_path ?? toolInput?.notebook_path;
  if (!filePath) return [];
  if (!["Edit", "Write", "NotebookEdit"].includes(toolName)) return [];
  try {
    const rel = relative(repoRoot, resolvePath(String(filePath)));
    // Fora do repo (scratchpad, /tmp, ou outro DRIVE no Windows — #6303
    // Finding U) não interessa a nenhum peer.
    if (rel.startsWith("..") || rel === "" || isAbsolute(rel)) return [];
    return [normalizePath(rel)];
  } catch {
    return [];
  }
}

/**
 * Verbo curto a partir de um comando Bash. Deliberadamente uma lista pequena
 * de verbos que MUDAM estado compartilhado — não é um parser de shell, e não
 * precisa ser: o valor está em distinguir "commitou e abriu PR" de "editou e
 * foi dormir" (evidência 2 da #6168), não em classificar todo comando.
 */
export function sniffVerb(command) {
  if (typeof command !== "string") return null;
  if (/\bgit\s+commit\b/.test(command)) return "commit";
  if (/\bgit\s+(checkout|switch)\b/.test(command)) return "checkout";
  if (/\bgit\s+push\b/.test(command)) return "push";
  if (/\bgh\s+pr\s+create\b/.test(command)) return "pr-create";
  if (/\bgh\s+pr\s+merge\b/.test(command)) return "pr-merge";
  if (/\bgit\s+worktree\s+add\b/.test(command)) return "worktree-open";
  return null;
}

/**
 * Aplica o teto colapsando pra prefixo de diretório em vez de truncar.
 * Espelha `collapseTouchedPaths` de session-registry.ts.
 */
export function collapsePaths(paths, cap = TOUCHED_PATHS_CAP) {
  let current = [...new Set(paths.map(normalizePath))].filter((p) => p !== "");
  if (current.length <= cap) return current.sort();
  const maxDepth = Math.max(...current.map((p) => p.split("/").length));
  for (let depth = maxDepth - 1; depth >= 1; depth--) {
    current = [
      ...new Set(
        current.map((p) => {
          const parts = p.split("/");
          return parts.length > depth ? parts.slice(0, depth).join("/") : p;
        }),
      ),
    ];
    if (current.length <= cap) break;
  }
  return current.sort().slice(0, cap);
}

/**
 * Função PURA — dado o registro anterior (ou `null`) e o que aconteceu agora,
 * devolve o registro novo, ou `null` quando nada mudou o bastante pra
 * justificar um write (throttle).
 *
 * `git commit` ZERA `dirty_paths`: é o que faz o campo significar "trabalho
 * não commitado" em vez de "arquivos que a sessão já tocou alguma vez" —
 * exatamente a distinção que a evidência 2 da issue pedia (um tick terminou
 * deixando 4 arquivos sem commit em `master` num checkout compartilhado e
 * reportou "concluído"; qualquer sessão que rodasse `git add -A` no intervalo
 * publicaria trabalho de outra frente na PR errada).
 */
export function buildBeaconRecord(previous, event) {
  const { kind, machineTag: tag, sessionId, branch, newPaths, verb, nowIso, pid, worktreeBranches } = event;
  const nowMs = Date.parse(nowIso);
  // #17681: caminhos reenviados de antes de um commit contam como tocados, não
  // como não-commitados.
  const touchedNow = [...newPaths, ...(event.committedPaths ?? [])];
  // Relógio de quem grava (a gravação destacada pode rodar bem depois de `nowIso`).
  const wallMs = event.wallMs ?? nowMs;
  const prevMs = Date.parse(previous?.lastHeartbeat ?? "");
  // `lastHeartbeat` além disto está no futuro: não segura nem o freio nem o relógio.
  const plausible = Number.isFinite(prevMs) && prevMs - wallMs <= MAX_CLOCK_SKEW_MS;

  const prevTouched = previous?.touched_paths ?? [];
  const prevDirty = previous?.dirty_paths ?? [];
  const added = touchedNow.filter((p) => !prevTouched.includes(p));

  const branchChanged = Boolean(branch) && previous?.branch !== branch;
  const verbChanged = Boolean(verb) && previous?.last_action?.verb !== verb;
  // Editar de novo um arquivo já commitado é novidade; diretório colapsado cobre os filhos.
  const redirtied = newPaths.map(normalizePath).some((p) => !prevDirty.some((d) => p === d || p.startsWith(`${d}/`)));
  // #17719: `commitAt` é o instante de um commit cujo lançamento não subiu. À
  // frente de quem montou ou de quem grava, o relógio recuou e ele não vale.
  const commitMs = Date.parse(event.commitAt ?? "");
  const hasCommit = commitMs <= nowMs && commitMs <= wallMs;
  const nothingNew = added.length === 0 && !redirtied && !branchChanged && !verbChanged && !hasCommit;

  if (previous && nothingNew && plausible && nowMs - prevMs < MIN_WRITE_INTERVAL_MS) {
    return null; // throttle: nada novo e o último write foi agora há pouco
  }

  // #17681: a gravação é destacada e pode chegar depois de uma mais nova. Nesse
  // caso só soma caminhos: não volta o relógio, não zera o não-commitado e não
  // sobrepõe branch nem última ação.
  const outOfOrder = plausible && prevMs > nowMs;

  // O commit pendente limpa o não-commitado só se ninguém gravou depois dele.
  const lateCommit = hasCommit && !(prevMs > commitMs);

  const record = {
    ...(previous ?? {}),
    kind: previous?.kind ?? kind,
    machineTag: previous?.machineTag ?? tag,
    sessionId,
    startedAt: previous?.startedAt ?? nowIso,
    lastHeartbeat: outOfOrder ? previous.lastHeartbeat : nowIso,
    claimed_issues: previous?.claimed_issues ?? [],
    touched_paths: collapsePaths([...prevTouched, ...touchedNow]),
    // `git commit` zera o não-commitado; qualquer outra coisa acumula.
    dirty_paths:
      verb === "commit" && !outOfOrder ? [] : collapsePaths([...(lateCommit ? [] : prevDirty), ...newPaths]),
  };
  if (branch && !(outOfOrder && previous.branch)) record.branch = branch;
  // #7722 item 2 — campo NOVO `known_worktrees` (nunca `worktrees`, de
  // propósito — self-review da PR achou que reaproveitar `worktrees`
  // quebraria o contrato ESTREITO que `activeSessionWorktreePaths`,
  // scripts/lib/shared-session-guard.ts, já documenta pra esse campo:
  // "path exato ABERTO POR ESTA SESSÃO", usado por `branch-cleanup.ts` como
  // proteção incondicional mesmo sob `--confirm-shared`. `known_worktrees`
  // é outra coisa — a foto GLOBAL de todos os worktrees do repo, a mesma
  // pra qualquer sessão que a escreva — e teria alargado silenciosamente
  // aquele conjunto pra "todo worktree que existe", derrotando o próprio
  // propósito de `--confirm-shared`).
  //
  // Sempre reatribuído (nunca só quando truthy) — `resolveWorktreeBranches`
  // devolvendo `null` (repo sem worktree, ou todos removidos desde o
  // último heartbeat) precisa VIRAR lista vazia aqui, não preservar a
  // lista antiga do `previous`; senão o registro publicaria worktrees
  // fantasmas depois do último ser removido.
  record.known_worktrees = (worktreeBranches ?? [])
    .filter((w) => w.path)
    .map((w) => ({ path: w.path, branch: w.branch }));
  if (verb && !(outOfOrder && previous.last_action)) record.last_action = { verb, at: nowIso };
  if (previous?.pid === undefined && pid !== undefined) record.pid = pid;
  return record;
}

/**
 * Localiza o arquivo de registro DESTA sessão em `data/sessions/`, qualquer
 * que seja o kind. Uma sessão coordenadora (`overnight`/`develop`/`continuo`)
 * já tem registro próprio, escrito pela skill dela — o beacon deve ENRIQUECER
 * esse registro, nunca criar um `interactive-*` paralelo pro mesmo
 * `sessionId` (isso a faria aparecer duas vezes em `list-active` e contar
 * duplicado em todo consumidor).
 *
 * **#6326 fleet review item 3 — desempate por KIND, não por ordem
 * alfabética.** A versão anterior fazia só `.sort()[0]` sobre todo match do
 * sufixo. Isso é correto SÓ por acidente: alfabeticamente
 * `continuo` < `develop` < `interactive` < `overnight`. Então, quando os dois
 * arquivos presentes eram `{develop|continuo}-*` + `interactive-*`, o
 * coordenador vinha primeiro (certo, por sorte de ordenação) — mas quando
 * eram `interactive-*` + `overnight-*` (o par exato medido ao vivo no
 * `300` pela #6326), `interactive` vinha ANTES de `overnight` e o beacon
 * escolhia o arquivo ERRADO **permanentemente**: escrevia heartbeat no
 * `interactive-*` só recém-promovido-e-removido por `registerSession`,
 * recriando-o, e o `overnight-*` coordenador ficava sem heartbeat do beacon
 * dali em diante. Agora: se QUALQUER match for de kind coordenador
 * (`COORDINATOR_KIND_PREFIXES`), prefere ele explicitamente sobre
 * `interactive` — nunca depende de ordenação lexicográfica de novo.
 *
 * **#6934 — `continuo-review` (novo `SessionKind`, NÃO coordenador) é um
 * prefixo verdadeiro de `continuo` (`"continuo-review-tag-id".startsWith(
 * "continuo-")` é `true`).** Sem a exclusão abaixo, um eventual arquivo
 * `continuo-review-*` seria classificado como coordenador por acidente de
 * substring — mesma classe de bug corrigida em `parseSessionFileName`
 * (`scripts/lib/session-registry.ts`), que este hook duplica por ser
 * self-contained. Hoje nenhum caminho de produção cria
 * `continuo-review-*.json` (`continuo-pr-review.sh` só chama
 * `merge-lock-acquire`/`-release`, que não tocam `data/sessions/`) — a
 * exclusão é preventiva, não correção de um caso já observado.
 *
 * A exclusão é no filtro de `matches`, não só no de `coordinatorMatches`
 * (achado ao vivo ao escrever a cobertura de regressão desta classe, review
 * fleet PR #7051 finding 5): excluir `continuo-review` só de
 * `coordinatorMatches` deixava o arquivo sobrevivendo no fallback
 * alfabético `matches.sort()[0]` — e "continuo-review" < "interactive"
 * lexicograficamente, então ele venceria um `interactive-*` genuíno na
 * ausência de qualquer coordenador de verdade, o MESMO bug de ordenação
 * lexicográfica que o #6326 já corrigiu pro caso overnight/interactive,
 * só que reintroduzido por este kind novo. `continuo-review` nunca é
 * escrito por `registerSession` (só merge-lock) — não faz parte do espaço
 * de identidade que esta função resolve, então fica fora de `matches` por
 * completo, não só fora do desempate de coordenador.
 *
 * **#8954 — reconcilia um coordenador REBAIXADO por cópia de conflito do
 * sync, em vez de deixar este beacon criar `interactive-*` no lugar
 * dele.** Cenário medido ao vivo (rodada overnight 260928c): o arquivo
 * canônico `overnight-{tag}-{sessionId}.json` da coordenadora vira cópia de
 * conflito `overnight-{tag}-{sessionId}-{tag}-safeBackup-NNNN.json` (o
 * cliente OneDrive bifurca a escrita); `matches` acima fica vazio (o nome do
 * backup não TERMINA em `-{sessionId}.json`, termina em
 * `-safeBackup-NNNN.json`), e sem este passo o caminho antigo criava
 * `interactive-{tag}-{sessionId}.json` do zero — rebaixando a identidade da
 * coordenadora pro resto da rodada e fazendo o guard do #5716 negar o
 * `gh pr merge` dela própria ("esta chamada não pertence à sessão
 * coordenadora registrada").
 *
 * Antes de desistir (matches vazio), procura entre as cópias `-safeBackup-`
 * por uma cujo CONTEÚDO (nunca o nome do arquivo — mesma disciplina de
 * `groupBackupsByRealStem`/`OrphanBackupGroup` em `scripts/lib/session-registry.ts`,
 * #7002/#7003: o `-{tag}` que o OneDrive intercalava no nome não é garantia de
 * formato) tenha `sessionId` batendo E `kind` coordenador
 * (`COORDINATOR_KIND_PREFIXES`). Encontrando, RESTAURA fisicamente
 * (`renameSync`) a cópia mais recente (maior `lastHeartbeat`/`startedAt`)
 * pro nome canônico `{kind}-{machineTag do registro}-{sessionId}.json` — só
 * quando esse canônico ainda não existe (corrida: outra chamada pode ter
 * restaurado ou recriado entre o `readdirSync` e aqui). As demais cópias do
 * grupo ficam intocadas — a poda delas continua sendo responsabilidade do GC
 * mecânico (`session-registry.ts gc`), não deste hook.
 *
 * **Nunca reconcilia um backup com `endedAt` preenchido.** `endSession`
 * (`scripts/lib/session-registry.ts`, #7002) carimba `endedAt` em toda cópia
 * `-safeBackup-` do grupo ao encerrar — é o que distingue "encerrada limpo"
 * de "o real sumiu com a sessão viva" (as duas produzem a mesma forma em
 * disco: backup sem real). Reconciliar um backup encerrado ressuscitaria uma
 * coordenadora que já terminou, com `claimed_issues`/autoridade de merge de
 * volta — risco real porque a Fase 2 do overnight pode rodar chamadas de
 * ferramenta depois do `end` (#6758), disparando o beacon exatamente sobre
 * esse backup.
 *
 * Fail-soft ponta a ponta: qualquer erro de parse/I/O aqui cai no
 * comportamento de sempre (não reconcilia, `matches.length === 0`
 * prevalece) — nunca lança dentro do beacon.
 */
function reconcileOrphanCoordinatorBackup(sessionsDir, sessionId, names, fs) {
  try {
    const suffix = `-${sessionId}-`;
    const candidates = names.filter(
      (n) => n.endsWith(".json") && !n.startsWith(".") && n.includes("-safeBackup-") && n.includes(suffix),
    );
    if (candidates.length === 0) return null;
    let best = null;
    let bestMs = -Infinity;
    for (const name of candidates) {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(join(sessionsDir, name), "utf8"));
      } catch {
        continue; // backup ilegível — não é prova de identidade, ignora só ele
      }
      if (!record || record.sessionId !== sessionId) continue;
      if (!COORDINATOR_KIND_PREFIXES.includes(record.kind)) continue;
      // #7002 (scripts/lib/session-registry.ts, endSession): `endedAt` é o
      // carimbo que distingue "encerrada limpo" (backup órfão de uma sessão
      // que terminou normal) de "real sumiu com a sessão viva" — as duas
      // formas em disco são idênticas sem ele. Um backup com `endedAt`
      // preenchido é prova de que ALGUÉM já rodou `endSession` pra esta
      // sessão; restaurá-lo pro canônico ressuscitaria uma coordenadora que
      // já terminou (achado do coordenador desta rodada, #8954: Fase 2 do
      // overnight pode rodar chamadas de ferramenta DEPOIS do `end`, e é
      // exatamente aí que o beacon dispararia esta reconciliação sobre um
      // backup que não deveria voltar).
      // #16786: cópia sem carimbo, mas de sessão com `end` no log de ciclo de vida.
      const events = readEndedEvents(dirname(dirname(sessionsDir)), fs);
      if (isRecordEndedBy(record, latestEndMs([record], events))) continue;
      const ms = Date.parse(record.lastHeartbeat ?? record.startedAt ?? "");
      const rank = Number.isFinite(ms) ? ms : -Infinity;
      if (rank > bestMs) {
        bestMs = rank;
        best = { name, record };
      }
    }
    if (!best) return null;
    const canonicalTag = typeof best.record.machineTag === "string" && best.record.machineTag ? best.record.machineTag : machineTag();
    const canonicalName = `${best.record.kind}-${canonicalTag}-${sessionId}.json`;
    if (fs.existsSync(join(sessionsDir, canonicalName))) return canonicalName; // já reconciliado por outra chamada
    fs.renameSync(join(sessionsDir, best.name), join(sessionsDir, canonicalName));
    return canonicalName;
  } catch {
    return null;
  }
}

/**
 * #16786 — `true` quando o arquivo coordenador `name` é de sessão que já chamou
 * `end`: carimbo nele ou numa cópia de conflito, ou evento de ciclo de vida, e o
 * registro não nasceu depois. Arquivo ilegível/ausente conta como não encerrado.
 */
export function isEndedCoordinatorFile(sessionsDir, name, names, fs = { readdirSync, readFileSync, statSync }) {
  if (!COORDINATOR_KIND_PREFIXES.some((k) => name.startsWith(`${k}-`)) || name.startsWith("continuo-review-")) return false;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(join(sessionsDir, name), "utf8"));
  } catch {
    return false;
  }
  return Boolean(record) && isEndedSessionRecord(sessionsDir, record, names, fs);
}

export function findExistingSessionFile(sessionsDir, sessionId, fs = { existsSync, readdirSync, readFileSync, renameSync, statSync }) {
  try {
    if (!fs.existsSync(sessionsDir)) return null;
    const suffix = `-${sessionId}.json`;
    const names = fs.readdirSync(sessionsDir);
    const matches = names.filter(
      (n) =>
        n.endsWith(suffix) &&
        !n.startsWith(".") &&
        !n.includes("-safeBackup-") &&
        !n.startsWith("continuo-review-") &&
        // #16786: coordenador encerrado que voltou pelo sync não recebe heartbeat.
        !isEndedCoordinatorFile(sessionsDir, n, names, fs),
    );
    if (matches.length === 0) {
      const reconciled = reconcileOrphanCoordinatorBackup(sessionsDir, sessionId, names, fs);
      return reconciled;
    }
    const coordinatorMatches = matches.filter((n) => COORDINATOR_KIND_PREFIXES.some((k) => n.startsWith(`${k}-`))).sort();
    if (coordinatorMatches.length > 0) return coordinatorMatches[0];
    return matches.sort()[0];
  } catch {
    return null;
  }
}

/**
 * Resolve, IMEDIATAMENTE ANTES do write (#6326 fleet review item 3), o path
 * onde o beacon vai gravar — reduz (nunca elimina) a janela de corrida entre
 * a resolução original de `path` (feita mais cedo nesta mesma invocação) e o
 * `writeJsonAtomic`: se `registerSession` promoveu e removeu o arquivo
 * resolvido nesse meio-tempo (a skill rodando `register` concorrente à
 * própria chamada de ferramenta que disparou este beacon), escrever cego no
 * `resolvedPath` recriaria exatamente o `interactive-*` que acabou de ser
 * removido.
 *
 * Se `resolvedPath` ainda existe, usa ele (caminho comum, sem custo extra —
 * só um `existsSync`). Se sumiu, re-resolve via `findExistingSessionFile`
 * (que agora já prefere kind coordenador, ver acima) — achando um registro
 * novo (o promovido), escreve nele; não achando nada, cai de volta no
 * `resolvedPath` original SE ele for `interactive` (comportamento anterior,
 * cria o registro do zero) — **mas NUNCA se `resolvedPath` for de kind
 * COORDENADOR** (ver #7962 abaixo).
 *
 * **#7962 — `resolvedPath` coordenador que sumiu não pode ser recriado
 * vazio.** Quando `existing` (calculado no início da invocação, ver
 * entrypoint) achou um registro `overnight-*`/`develop-*`/`continuo-*`,
 * `resolvedPath` É esse arquivo. Se ele sumir do disco entre essa resolução
 * e este ponto — a MESMA perda de âncora sob escrita concorrente que
 * `claimIssueAutoRegistering` (#7002/#7003, `scripts/lib/session-registry.ts`)
 * existe pra reparar — e a re-resolução acima não achar nada, cair de volta
 * no `resolvedPath` original faria `writeJsonAtomicWithCas` gravar ali com
 * `current = null`: `buildBeaconRecord(null, event)` produz
 * `claimed_issues: []` e RECRIA a âncora coordenadora do zero, silenciosamente
 * — sem passar pela reconstrução a partir de cópias de conflito que só o
 * lado `session-registry.ts` sabe fazer. Pior que perder o arquivo: DEIXA UM
 * ARQUIVO REAL zerado no lugar, então a próxima `claim-issue` encontra
 * "sessão existe" e nunca sequer tenta reconstruir — é exatamente o
 * `claims recuperadas: 0` medido ao vivo na #7962 (o beacon, não
 * `session-registry.ts`, é quem grava o zero; a reconstrução do lado TS só
 * herda o que já chegou vazio).
 *
 * A correção: quando `resolvedPath` é de kind coordenador e nada reapareceu,
 * cair no MESMO destino do caminho "nunca achei nada" de sempre — o path
 * `interactive` default — em vez de reescrever o coordenador. Isso deixa a
 * âncora coordenadora genuinamente ausente (honesto, reflete a realidade) até
 * que `claimIssueAutoRegistering`/`grantMergeWindow` a reconstruam de verdade
 * a partir das cópias de conflito na próxima escrita real (claim/grant) —
 * nunca um heartbeat sozinho decide isso.
 *
 * **Risco residual, deliberadamente não eliminado:** não há lock
 * cross-processo aqui (mesma limitação documentada pro merge lock em
 * `scripts/lib/session-registry.ts`, #6182) — entre este `existsSync` e o
 * `writeJsonAtomic` que o chama, o arquivo re-resolvido ainda pode, em
 * teoria, ser promovido/removido de novo por outra chamada concorrente. Isto
 * estreita a janela de corrida de "toda a duração de uma chamada de
 * ferramenta" pra "os poucos microssegundos entre um `existsSync` e um
 * write atômico" — não a fecha por completo. Nunca lança (mesma disciplina
 * fail-open do hook inteiro — qualquer erro aqui cai no catch externo do
 * entrypoint).
 */
export function resolveWritePathAtWriteTime(sessionsDir, sessionId, resolvedPath, fs = { existsSync, readdirSync, readFileSync, renameSync, statSync }) {
  if (fs.existsSync(resolvedPath)) return resolvedPath;
  const reresolved = findExistingSessionFile(sessionsDir, sessionId, fs);
  if (reresolved) return join(sessionsDir, reresolved);
  // #7962: `resolvedPath` pode ser um arquivo de kind COORDENADOR que existia
  // no início desta invocação e sumiu antes deste write. Cair de volta nele
  // recriaria a âncora coordenadora do zero (`claimed_issues: []`) — nunca
  // fazer isso. Mesmo destino do caminho "nunca achei nada": o `interactive`
  // default para este `sessionId`.
  const resolvedName = basename(resolvedPath);
  const isCoordinatorPath = COORDINATOR_KIND_PREFIXES.some((k) => resolvedName.startsWith(`${k}-`));
  if (isCoordinatorPath) {
    return join(sessionsDir, `${BEACON_KIND}-${machineTag()}-${sessionId}.json`);
  }
  return resolvedPath;
}

/** Write atômico (write-then-rename), mesmo padrão de `writeFileAtomic` — ver #6130 item 4. */
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  renameSync(tmp, path);
}

/**
 * #6952: write atômico COM CAS (compare-and-swap) — o beacon é um dos
 * escritores do registro de sessão (o outro é `scripts/lib/session-registry.ts`,
 * que desde este PR usa `writeJsonSafeWithCas` sobre a MESMA lock file).
 *
 * O problema: o beacon lê o registro no início do hook, faz trabalho no meio
 * (resolver a branch, colapsar paths, re-resolver o path de escrita com um
 * `readdirSync`) e só então escreve — mesclando num `...previous` congelado
 * LÁ NO INÍCIO. A janela é estreita (é tudo I/O de disco, sem spawn), mas o
 * beacon dispara em TODA chamada de ferramenta de uma sessão ativa, e é
 * justamente a sessão ativa que concede o grant. Se outro processo gravou nessa janela
 * (a skill rodando `grant-merge`/`claim-issue`/`heartbeat`, ou o hook
 * `consume-merge-grant-on-merge.mjs`), o beacon apaga aquilo em silêncio —
 * o lost update do #6952, em que o `merge_grant` recém-concedido some antes
 * de a beneficiária consumi-lo.
 *
 * Mecanismo, espelhando `withFileLock`/`writeJsonSafeWithCas` do lado TS:
 *   1. Adquire `{path}.lock` por criação exclusiva (`wx` = O_CREAT|O_EXCL,
 *      atômico): só um processo por vez entra. É a MESMA lock file que
 *      `session-registry.ts` usa, então os dois escritores se serializam
 *      entre si, não só cada um consigo mesmo.
 *   2. Dentro do lock: relê o disco AGORA e reconstrói o record a partir
 *      desse `current` fresco — nunca do `previous` congelado. Escreve.
 *      Relê e confirma que o que ficou no disco é o nosso.
 *   3. Verificação falhou (só possível no caminho advisory cross-máquina do
 *      sync, #6182, em que duas máquinas veem inodes distintos e podem
 *      criar o `.lock` ao mesmo tempo): solta, relê e retenta.
 *
 * `buildRecord` é FUNÇÃO justamente pra que cada tentativa re-derive de um
 * `current` fresco. Um objeto congelado passado 50 vezes repetiria o bug.
 *
 * `buildRecord` devolvendo `null` é o throttle do `buildBeaconRecord` ("nada
 * novo desde o último heartbeat") — sucesso sem escrita, não erro. Repare que
 * o throttle é reavaliado DENTRO do lock contra o estado fresco: se outro
 * escritor acabou de gravar, o beacon corretamente decide não escrever, em
 * vez de sobrescrever com um heartbeat redundante.
 *
 * Fail-open, como todo o resto do beacon: se as tentativas se esgotarem isto
 * lança, e o `catch` do entrypoint engole — um beacon perdido nunca bloqueia
 * a chamada de ferramenta que o disparou. É a assimetria certa: perder um
 * heartbeat custa um registro alguns segundos mais velho; perder um
 * `merge_grant` custa um deadlock de merge com diagnóstico invertido.
 */
// Lock órfão (#6952): processo morto segurando o `.lock` (SIGKILL, OOM)
// deixaria todo escritor seguinte travado. #9203: `breakStaleLock` vem de
// ./lib/registry-lock.mjs — mesma política de `scripts/lib/session-registry.ts`
// (dono vivo nunca é quebrado por idade).

/**
 * #6952 (achado do review): o ORÇAMENTO DE BLOQUEIO do beacon é deliberadamente
 * menor que o do lado TS.
 *
 * Este hook roda em TODA chamada de ferramenta e a promessa dele é "nunca
 * bloqueia". Com o teto do `session-registry.ts` (10s × 50 tentativas), uma
 * contenção patológica seguraria uma tool call por ~500s: o hook cumpriria a
 * letra do CAS e quebraria a razão de existir dele — além de violar o "stall
 * silencioso > 60s é inaceitável" do CLAUDE.md.
 *
 * 2s × 3 = ~6s de pior caso, mais, no Windows, até ~330ms além do deadline
 * em cada tentativa CAS (a sequência de delete-pending do #9280 não olha o
 * deadline). A assimetria com o lado TS é escolha, não
 * descuido: lá, perder a escrita custa um grant/claim e vale esperar; aqui,
 * custa um heartbeat alguns segundos mais velho e não vale segurar o editor.
 */
const BEACON_LOCK_TIMEOUT_MS = 2_000;
const BEACON_CAS_ATTEMPTS = 3;

function acquireBeaconLock(lockPath, timeoutMs = BEACON_LOCK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // #9203: grava o dono {pid, host, ts, token}; erro não-EEXIST propaga,
    // exceto o delete-pending do Windows (#9280), retentado lá dentro.
    if (tryAcquireOwnedLock(lockPath)) return;
    if (Date.now() >= deadline) {
      throw new Error(`[session-beacon] lock timeout after ${timeoutMs}ms: ${lockPath}`);
    }
    // Espera 50ms DORMINDO, não em busy wait (#6952/#6969, #7031).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

function releaseBeaconLock(lockPath) {
  try { unlinkSync(lockPath); } catch { /* já removido — fail-soft */ }
}

function readJsonOrNull(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // ilegível/parcial — trata como ausente, nunca lança
  }
}

function writeJsonAtomicWithCas(path, buildRecord, verify, attempts = BEACON_CAS_ATTEMPTS) {
  const lockPath = `${path}.lock`;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    let acquired = false;
    try {
      // Antes de esperar de novo, checa se o lock é de um processo que morreu
      // segurando-o (política em ./lib/registry-lock.mjs, #9203).
      breakStaleLock(lockPath);
      acquireBeaconLock(lockPath);
      acquired = true;
      const value = buildRecord(readJsonOrNull(path));
      // Throttle reavaliado contra o estado fresco — "nada a escrever" é
      // sucesso, não falha (não consome tentativa, não vira erro).
      if (value === null) return;
      writeJsonAtomic(path, value);
      if (!verify(readJsonOrNull(path))) {
        throw new Error("CAS verify failed: another writer overwrote our write");
      }
      return;
    } catch (e) {
      lastErr = e;
    } finally {
      // SEMPRE libera — inclusive no caminho de sucesso. Não liberar aqui
      // deixaria o `.lock` no disco pra sempre e travaria todo escritor
      // seguinte (o do beacon E o de session-registry.ts) até o timeout.
      if (acquired) releaseBeaconLock(lockPath);
    }
  }
  // #9280: `code`/`cause` da última falha sobem junto — o catch externo
  // classifica por `e.code` (EPERM/EACCES), não pela mensagem.
  throw Object.assign(
    new Error(
      `writeJsonAtomicWithCas: ${attempts} tentativas de CAS falharam em ${path} ` +
        `— outro processo continua escrevendo o registro; última falha: ${lastErr?.message ?? String(lastErr)}`,
      { cause: lastErr },
    ),
    { code: lastErr?.code },
  );
}

/**
 * #9280: o catch externo do beacon é fail-open total, então um EPERM/EACCES
 * persistente ao gravar o registro (no `.lock`, ou no `renameSync` do write
 * atômico) sumia sem rastro. Registra UMA vez por sessão em stderr +
 * `data/run-log.jsonl`; outros erros seguem silenciosos.
 *
 * "Uma vez por sessão" é um marcador em ARQUIVO, não em memória: cada
 * chamada de ferramenta é um processo `node` novo, e com o erro persistente
 * o throttle de 5s não segura (`lastHeartbeat` nunca é gravado). O marcador
 * vive no tmpdir do sistema, nunca em `data/` (sincronizado pelo Google Drive). EEXIST =
 * já registrado; qualquer falha ao criar o marcador = não loga (melhor perder
 * o rastro que inundar o run-log). Exportado pra teste; devolve `true` se
 * registrou.
 */
export function logBeaconLockErrorOnce(repoRoot, sessionId, err, deps = {}) {
  const code = err?.code;
  if (code !== "EPERM" && code !== "EACCES") return false;
  const safeId = String(sessionId ?? "").replace(/[^A-Za-z0-9_.-]/g, "_") || "sem-sessao";
  try {
    closeSync(openSync(join(deps.markerDir ?? tmpdir(), `diaria-beacon-lockerr-${safeId}`), "wx"));
  } catch {
    return false;
  }
  // syscall/path do erro de fs na origem: o wrapper do CAS e o de
  // delete-pending esgotado embrulham o erro real em `cause`.
  let origin = err;
  for (let i = 0; i < 4 && origin && !origin.syscall && origin.cause; i++) origin = origin.cause;
  const details = { code };
  if (typeof origin?.syscall === "string") details.syscall = origin.syscall;
  if (typeof origin?.path === "string") details.path = origin.path;
  try { process.stderr.write(`[session-beacon] heartbeat não gravado: ${code} ao gravar o registro (#9280)\n`); } catch { /* ignore */ }
  appendHookRunLog(repoRoot, "session-beacon", "warn", "beacon_registry_write_error", details, deps);
  return true;
}

// #17681: daqui para baixo, o processo do hook só lê o que é local (stdin, o
// `.git` do checkout e o tmpdir) e não abre nada em `data/`, que é link para o
// Google Drive. Quem lê e grava o registro é um filho destacado deste mesmo
// arquivo. No tmpdir, por sessão e checkout: o estado do hook
// (`diaria-beacon-stamp`) e a confirmação do filho (`diaria-beacon-confirm`).

/** `argv[2]` que põe este arquivo no modo de gravação. */
export const BEACON_WRITE_FLAG = "--write";

/** Lançamento sem confirmação há mais que isto gera aviso, repetido no máximo nesse intervalo. */
export const UNCONFIRMED_WARN_MS = 10 * 60 * 1000;
/** Prazo para a 2ª tentativa sem confirmação contar: o filho dela pode estar gravando (#17719). */
export const CONFIRM_GRACE_MS = 30 * 1000;

const TMP_SWEEP_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TMP_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

function safeSessionId(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9_.-]/g, "_") || "sem-sessao";
}

/** Teto de bytes de caminhos por lançamento: o Windows limita a linha de comando. */
export const MAX_SENT_PATH_BYTES = 16_000;

/** Estado e confirmação são por sessão E checkout: caminho de um repo nunca vai pro registro de outro. */
function beaconStateKey(sessionId, mainRoot) {
  const root = createHash("sha1").update(String(mainRoot ?? "")).digest("hex").slice(0, 12);
  return `${safeSessionId(sessionId)}-${root}`;
}

function readStateFile(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
}

/**
 * `true` quando `dir` está dentro de `<repoRoot>/data`, pelo caminho do link ou
 * pelo alvo dele. Só compara texto e lê o próprio link: nada é aberto em `data/`.
 */
export function isUnderDataLink(dir, repoRoot, { readlink = readlinkSync, platform = process.platform } = {}) {
  try {
    if (typeof dir !== "string" || dir.trim() === "") return false;
    const norm = (p) => {
      const s = resolvePath(p).replaceAll("\\", "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
      return platform === "win32" ? s.toLowerCase() : s;
    };
    const at = norm(dir);
    const within = (root) => {
      const r = norm(root);
      return at === r || at.startsWith(`${r}/`);
    };
    const link = join(repoRoot, "data");
    if (within(link)) return true;
    // Dentro do repo e fora de `data/`, o alvo não importa: nem o link é lido.
    if (within(repoRoot)) return false;
    try {
      return within(resolvePath(repoRoot, String(readlink(link)).replace(/^\\\\\?\\/, "")));
    } catch {
      return false; // `data` ausente ou diretório comum
    }
  } catch {
    return false;
  }
}

/** Chamado pelo filho depois de gravar: `ms` é o instante do lançamento dele. Nunca lança. */
export function confirmBeacon(sessionId, mainRoot, ms, tmpRoot = tmpdir()) {
  try {
    const file = join(tmpRoot, "diaria-beacon-confirm", beaconStateKey(sessionId, mainRoot));
    const stored = readStateFile(file).ms;
    // Confirmação no futuro (relógio recuou) não segura a nova (#17719).
    if (!(stored >= ms) || stored - Date.now() > MAX_CLOCK_SKEW_MS) writeJsonAtomic(file, { ms });
  } catch {
    // sem confirmação o hook reenvia os caminhos e, persistindo, avisa
  }
}

/** Apaga estado de sessão com mais de 7 dias, no máximo uma vez por dia. Roda no filho. */
export function sweepBeaconTmp(tmpRoot = tmpdir(), nowMs = Date.now()) {
  const flag = join(tmpRoot, "diaria-beacon-sweep");
  try {
    if (nowMs - statSync(flag).mtimeMs < TMP_SWEEP_INTERVAL_MS) return;
  } catch {
    // primeira vez
  }
  const dropIfOld = (file) => {
    try {
      if (nowMs - statSync(file).mtimeMs > TMP_SWEEP_AGE_MS) unlinkSync(file);
    } catch {
      // já recolhido
    }
  };
  try {
    writeFileSync(flag, "");
    for (const name of readdirSync(tmpRoot)) {
      if (/^diaria-beacon-(skipped|lockerr|writeerr)-/.test(name)) dropIfOld(join(tmpRoot, name));
    }
    for (const sub of ["diaria-beacon-stamp", "diaria-beacon-confirm"]) {
      const dir = join(tmpRoot, sub);
      if (existsSync(dir)) for (const name of readdirSync(dir)) dropIfOld(join(dir, name));
    }
  } catch {
    // limpeza é acessória
  }
}

/**
 * Lança o filho que grava o beacon, se houver o que gravar. Só toca o tmpdir.
 * Caminho não confirmado vai junto no próximo lançamento; o anterior a um commit
 * vai como `committedPaths`, para não voltar a `dirty_paths`. O freio é o mesmo
 * `MIN_WRITE_INTERVAL_MS` do registro, para não custar um processo por chamada
 * de ferramenta (#14599).
 */
export function dispatchBeacon(
  job,
  { tmpRoot = tmpdir(), nowMs = Date.now(), launch = spawnDetachedNode, write = (s) => process.stdout.write(s) } = {},
) {
  const key = beaconStateKey(job.sessionId, job.mainRoot);
  const stateFile = join(tmpRoot, "diaria-beacon-stamp", key);
  const state = readStateFile(stateFile);
  // #17719: instante à frente do relógio (ele recuou) não vale.
  const future = (ms) => ms - nowMs > MAX_CLOCK_SKEW_MS;
  let confirmed = readStateFile(join(tmpRoot, "diaria-beacon-confirm", key)).ms ?? -Infinity;
  if (future(confirmed)) confirmed = -Infinity;
  // `ms: null` = ainda não enviado (não coube): confirmação nenhuma o descarta.
  const pending = (Array.isArray(state.pending) ? state.pending : [])
    .filter(Boolean)
    .map((e) => (future(e.ms) ? { ...e, ms: null } : e))
    .filter((e) => e.ms === null || e.ms > confirmed);
  // Commit cujo lançamento não subiu; sai quando confirmado um que o levou.
  let commit = state.commit ?? null;
  // Sem tolerância: com o relógio recuado, o que entrou depois do commit teria
  // carimbo menor que o dele. Sem a marca, o arquivo segue como não commitado.
  if (commit && (commit.at > nowMs || commit.ms > nowMs)) commit = null;
  if (commit && commit.ms !== null && commit.ms <= confirmed) commit = null;
  const messages = [];

  // `since`/`again`: 1ª e 2ª tentativas sem confirmação.
  let { since = null, again = null, warnedAt = null } = state;
  if (!(state.tried > confirmed) || future(since)) since = again = warnedAt = null;
  else if (since === null || confirmed >= since) {
    since = state.tried;
    again = warnedAt = null;
  }
  const warnDue = warnedAt === null || future(warnedAt) || nowMs - warnedAt >= UNCONFIRMED_WARN_MS;
  if (again !== null && nowMs - again > CONFIRM_GRACE_MS && warnDue && nowMs - since > UNCONFIRMED_WARN_MS) {
    warnedAt = nowMs;
    messages.push("há heartbeats sem confirmação de gravação há mais de 10 min");
  }

  const age = nowMs - state.ms;
  const recent =
    job.newPaths.length === 0 && !job.verb && !(commit && commit.ms === null) &&
    state.branch === job.branch && age >= 0 && age < MIN_WRITE_INTERVAL_MS;

  let next = { ...state, since, again, warnedAt, pending, commit };
  if (!recent) {
    for (const p of job.newPaths) {
      const at = pending.findIndex((e) => e.p === p);
      if (at !== -1) pending.splice(at, 1);
      pending.push({ p, ms: null });
    }
    if (job.verb === "commit") for (const e of pending) e.committed = true;
    pending.splice(0, pending.length - TOUCHED_PATHS_CAP);
    // Do mais antigo ao mais novo até o teto de bytes; sempre ao menos um.
    let bytes = 0;
    let fits = 0;
    for (const e of pending) {
      bytes += Buffer.byteLength(JSON.stringify(e.p)) + 1;
      if (fits > 0 && bytes > MAX_SENT_PATH_BYTES) break;
      fits++;
    }
    const batch = pending.slice(0, fits);
    for (const e of batch) e.ms ??= nowMs;
    const sent = {
      ...job,
      dispatchMs: nowMs,
      commitAt: commit ? new Date(commit.at).toISOString() : undefined,
      newPaths: batch.filter((e) => !e.committed).map((e) => e.p),
      committedPaths: batch.filter((e) => e.committed).map((e) => e.p),
    };
    const failed = spawnInSlot(
      (marker) => [fileURLToPath(import.meta.url), BEACON_WRITE_FLAG, JSON.stringify(sent), marker],
      { dir: join(tmpRoot, "diaria-beacon-inflight"), nowMs, launch },
    );
    next = { ...next, tried: nowMs, since: since ?? nowMs, again: since === null ? null : (again ?? nowMs) };
    if (failed !== null) {
      if (job.verb === "commit") next.commit = { ms: null, at: nowMs };
    } else if (commit) next.commit = { ...commit, ms: commit.ms ?? nowMs };
    // Só o lançamento que subiu arma o freio: o que falhou é retentado já.
    if (failed === null) next = { ...next, ms: nowMs, branch: job.branch };
    // Uma vez por sessão: o teto dura enquanto o Drive estiver travado.
    else if (claimOncePerSession("diaria-beacon-skipped", job.sessionId, tmpRoot)) {
      messages.push(
        failed === "cap"
          ? "heartbeat não gravado, gravações anteriores ainda presas em data/"
          : "heartbeat não gravado, o processo de gravação não subiu",
      );
    }
  }
  // Marca descartada é gravada já: senão voltaria quando o relógio a alcançasse.
  if (!recent || warnedAt !== state.warnedAt || (state.commit && !commit)) {
    try {
      writeJsonAtomic(stateFile, next);
    } catch {
      // sem estado, a próxima chamada lança de novo
    }
  }
  if (messages.length > 0) {
    write(JSON.stringify({ systemMessage: `session-beacon: ${messages.join("; ")} (#17681).` }));
  }
}

/**
 * Tudo o que o beacon sabe SEM tocar `data/`, colhido no processo do hook (o
 * instante, a branch e o pid são os de antes de a ferramenta rodar). `null` =
 * nada a gravar.
 */
export function buildBeaconJob(payload, hookDir) {
  const sessionId = payload.session_id;
  if (!sessionId) return null; // sem identidade não há beacon possível

  // #7712 achado colateral: `payload.cwd` (o cwd REAL da chamada que
  // disparou o hook) é a fonte correta — `hookDir`/`import.meta.url`
  // resolvem sempre pro checkout PRINCIPAL, mesmo quando quem disparou
  // é um subagente `isolation: "worktree"` (ver docstring de
  // `findGitRootNoSpawn`). Fail-soft: sem `payload.cwd` utilizável, ou
  // se a subida não achar `.git`, cai no comportamento pré-#7712.
  const hookRoot = join(hookDir, "..", "..");
  // #17681: subir a partir de um cwd dentro de `data/` abriria o Drive a cada nível.
  const cwdRoot = (isUnderDataLink(payload.cwd, hookRoot) ? null : findGitRootNoSpawn(payload.cwd)) ?? hookRoot;

  // #6303 review cruzado (P2): NÃO registrar subagente.
  //
  // A premissa está asserida no guard irmão
  // (`block-gh-pr-merge-subagent.mjs`) e ele DEPENDE dela: subagente
  // despachado via `Agent` roda com `session_id` PRÓPRIO, diferente do
  // coordenador. Sem este guard, o beacon criaria um registro
  // `interactive-*` para CADA subagente.
  //
  // A conta, medida e não estimada: `seed/sources.csv` tem 53 fontes, e
  // o Stage 1 de UMA edição despacha um `source-researcher` por fonte,
  // mais os `discovery-searcher`, mais 3 `writer-destaque`, mais os
  // sociais. São centenas de arquivos por dia num diretório que é
  // sincronizado, já documentado como propenso a cópia de conflito
  // (`-safeBackup-NNNN` no OneDrive, #5427/#6130) — e o GC que os reaparia
  // (`Diaria-Session-Registry-Gc`, #6130) está "DECLARADA — ainda NÃO
  // armada" em `docs/scheduled-tasks-registry.md`. O lixo não teria
  // quem recolhesse.
  //
  // Discriminador, sem custo: subagente implementador roda com
  // `isolation: "worktree"`, então o PRÓPRIO arquivo deste hook está
  // dentro de um worktree vinculado (`.git` é ARQUIVO com `gitdir:`, não
  // diretório). Coordenador e sessão interativa rodam no checkout
  // principal (`.git` é diretório). É a mesma leitura que
  // `resolveMainRepoRootNoSpawn` já faz — nenhum subprocesso a mais.
  //
  // Consequência aceita e declarada: uma sessão INTERATIVA que rode a
  // partir de um worktree também não emite beacon. É o lado seguro do
  // trade-off (deixar de registrar alguém é degradação de visibilidade;
  // registrar centenas de subagentes efêmeros é lixo ativo num diretório
  // sincronizado sem GC armado), e o `conflicts` dessa sessão continua
  // funcionando — ela só não aparece como peer para as outras.
  if (isLinkedWorktree(cwdRoot)) return null;

  return {
    sessionId,
    cwdRoot,
    mainRoot: resolveMainRepoRootNoSpawn(cwdRoot) ?? cwdRoot,
    branch: readCurrentBranch(cwdRoot),
    newPaths: extractTouchedPaths(payload.tool_name, payload.tool_input, cwdRoot),
    verb: sniffVerb(payload.tool_input?.command),
    nowIso: new Date().toISOString(),
    // process.ppid — mesmo racional do #6160 (premissa: harness spawna
    // este hook como filho direto da sessão, então ppid seria o pid
    // dela). #6294 mediu essa premissa como FALSA pelo menos uma vez ao
    // vivo (ver docblock de inject-session-id.mjs e de decideSessionGc
    // em scripts/lib/session-registry.ts) — `pid` continua gravado
    // (não há fonte melhor disponível daqui), mas `decideSessionGc` não
    // trata mais "pid morto" como sinal de remoção por causa disso.
    pid: process.ppid,
  };
}

/**
 * Lê e grava o registro da sessão em `data/sessions/`. Nunca lança; `true`
 * quando não sobrou nada por gravar.
 */
export function writeBeacon(job, { background = false } = {}) {
  const { sessionId, cwdRoot, mainRoot, branch, newPaths, committedPaths, commitAt, verb, nowIso, pid } = job;
  try {
    const sessionsDir = join(mainRoot, "data", "sessions");
    // `data/` é link pro Google Drive e NÃO existe num clone fresco nem num
    // worktree — sem ela não há registro compartilhado pra alimentar.
    // Sem a entrada `data` não há o que gravar; entrada com alvo ausente (Drive
    // desmontado) é falha, para os caminhos continuarem pendentes (#17681).
    const dataDir = join(mainRoot, "data");
    try {
      lstatSync(dataDir);
    } catch (e) {
      if (e?.code === "ENOENT") return true;
      throw e;
    }
    if (!existsSync(dataDir)) return false;

    const tag = machineTag();
    const existing = findExistingSessionFile(sessionsDir, sessionId);
    const path = existing
      ? join(sessionsDir, existing)
      : join(sessionsDir, `${BEACON_KIND}-${tag}-${sessionId}.json`);

    let previous = null;
    try {
      if (existsSync(path)) previous = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      previous = null; // ilegível/parcial — trata como novo, nunca lança
    }
    // #16786: registro `interactive` de sessão encerrada que voltou pelo sync
    // é ignorado pelos leitores; renovar o heartbeat dele deixaria esta sessão
    // invisível. Recomeça do zero (`startedAt` novo, sem reservas antigas).
    const endedInteractive = (r) => {
      if (r?.kind !== BEACON_KIND) return false;
      try {
        return isEndedSessionRecord(sessionsDir, r, readdirSync(sessionsDir));
      } catch {
        return false;
      }
    };
    const previousEnded = endedInteractive(previous);
    if (previousEnded) previous = null;

    const event = {
      kind: BEACON_KIND,
      machineTag: tag,
      sessionId,
      branch,
      newPaths,
      committedPaths,
      commitAt,
      verb,
      nowIso,
      wallMs: Date.now(),
      pid,
      // #7722 item 2: lista completa de worktrees ativos + branch, em vez
      // do singular `branch` (que só reflete o checkout onde ESTE hook
      // mora — o checkout principal, pra coordenador/interativa — nunca a
      // do worktree que uma chamada de Bash específica `cd`ou). Ver
      // docstring de `resolveWorktreeBranches`.
      worktreeBranches: resolveWorktreeBranches(cwdRoot),
    };
    // Throttle no estado STALE (mesmo do antes): pula o CAS inteiro quando
    // nada mudou desde o último heartbeat.
    const record = buildBeaconRecord(previous, event);
    if (record) {
      // #6326 fleet review item 3: re-resolve o path de escrita agora,
      // reduzindo (não eliminando — ver docstring de
      // `resolveWritePathAtWriteTime`) a janela de corrida com
      // `registerSession` promovendo este MESMO sessionId entre a
      // resolução original de `path` (acima) e este write.
      const writePath = resolveWritePathAtWriteTime(sessionsDir, sessionId, path);
      // #6952: CAS — `buildRecord` re-deriva de `current` fresco dentro do
      // lock (pode re-throttlear se o arquivo foi reescrito por outro
      // escritor entre nossa leitura e o lock; caso "nada a escrever" é
      // sucesso fail-open, não erro). `verify` confirma que nosso
      // heartbeat chegou ao disco.
      let written = null;
      writeJsonAtomicWithCas(
        writePath,
        (current) => {
          const stale = endedInteractive(current);
          // #16786: carimbo que apareceu entre a resolução e este write é um
          // `end` em curso, não escrever.
          if (current?.endedAt && !(stale && previousEnded)) return null;
          written = buildBeaconRecord(stale ? null : current, event);
          return written;
        },
        (onDisk) => onDisk?.lastHeartbeat === written.lastHeartbeat,
      );
    }
    return true;
  } catch (e) {
    // Fail-open total — ver "CUSTO E FAIL-OPEN" no topo. EPERM/EACCES deixa
    // rastro uma vez por sessão (#9280). Os demais erros avisam (#17625); no
    // filho destacado não há quem leia o aviso, então vão ao run-log, também
    // uma vez por sessão.
    // O filho grava o run-log ele mesmo (`direct`), sem lançar outro processo.
    if (e?.code === "EPERM" || e?.code === "EACCES") logBeaconLockErrorOnce(mainRoot, sessionId, e, { direct: background });
    else if (background) logBeaconWriteErrorOnce(mainRoot, sessionId, e, { direct: true });
    else warnHookFailure("session-beacon", e, { effect: "o heartbeat da sessão não foi gravado" });
    return false;
  }
}

/** Marcador de "uma vez por sessão", no tmpdir (mesmo do #9280). */
function claimOncePerSession(prefix, sessionId, markerDir = tmpdir()) {
  const safeId = String(sessionId ?? "").replace(/[^A-Za-z0-9_.-]/g, "_") || "sem-sessao";
  try {
    closeSync(openSync(join(markerDir, `${prefix}-${safeId}`), "wx"));
    return true;
  } catch {
    return false;
  }
}

/** Falha do filho destacado que não é EPERM/EACCES. Só `name`/`code`: a mensagem pode citar conteúdo. */
export function logBeaconWriteErrorOnce(repoRoot, sessionId, err, deps = {}) {
  if (!claimOncePerSession("diaria-beacon-writeerr", sessionId, deps.markerDir)) return false;
  const details = { error: String(err?.name ?? "Error"), code: err?.code ?? null };
  appendHookRunLog(repoRoot, "session-beacon", "warn", "beacon_write_error", details, deps);
  return true;
}

// #2019-style CLI guard — só roda o corpo quando este arquivo é o entrypoint
// (nunca ao ser importado por test/session-beacon-hook.test.ts).
const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9214: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  if (process.argv[2] === BEACON_WRITE_FLAG) {
    try {
      const job = JSON.parse(process.argv[3]);
      if (writeBeacon(job, { background: true })) {
        confirmBeacon(job.sessionId, job.mainRoot, job.dispatchMs);
        // #17719: este filho gravou, então recolhe o run-log que ficou no tmpdir.
        if (!hookDataSyncMode()) drainHookRunLogSpool();
      }
      sweepBeaconTmp();
    } catch {
      // ninguém lê a saída deste processo
    } finally {
      try { if (process.argv[4]) unlinkSync(process.argv[4]); } catch { /* já recolhido */ }
    }
  } else {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => {
      try {
        const payload = JSON.parse(data || "{}");
        const job = buildBeaconJob(payload, dirname(fileURLToPath(import.meta.url)));
        if (!job) return;
        // Na suíte, grava aqui mesmo: os testes leem o registro logo depois.
        if (hookDataSyncMode()) {
          writeBeacon(job);
          return;
        }
        // Nunca altera nem bloqueia a chamada; só o aviso de gravação pulada sai.
        dispatchBeacon(job);
      } catch (e) {
        warnHookFailure("session-beacon", e, { effect: "o heartbeat da sessão não foi gravado" });
      }
    });
  }
}
