// PreToolUse hook — recusa `gh pr create` quando o CONTEÚDO DA BRANCH (diff
// contra `origin/master`/`master`, não só o comando em si) carrega um
// artefato de runtime versionado (`_tmp_*`, `data/**`, dumps/backups/caches)
// ou PII de assinante (regex de e-mail em linha ADICIONADA fora de
// fixture/teste declarado) — #6753.
//
// Incidente de origem: branch `continuo/fix-6678-brevo-diaria-origin`
// (commit `f107aa08`) misturou um fix legítimo (#6678) com scope creep +
// ~20 arquivos de dump em `scripts/_tmp_eng*/` contendo e-mail e
// `subscriber_id` reais de assinante. Dois commits de "limpeza" seguintes
// falharam: `.gitignore` não afeta arquivo já TRACKED, e `git rm --cached`
// deixou 1 arquivo pra trás (`scripts/_tmp_engagement_backup3/
// b29f6620_p1.json`, 100 registros de assinante) — que só foi achado ~14h
// depois pelo `daily-review` (#6691), já em `master`. Nenhum guard mecânico
// existia no caminho de abertura de PR pra pegar isso ANTES do merge; o
// review por PR do contínuo é auto-assinado (#6732), então esse gate também
// não protegia. Causa-raiz completa (a regra de `.gitignore` do #6541 estava
// SINTATICAMENTE morta por um comentário inline — `.gitignore` não suporta
// `# comentário` no fim da linha) e purga confirmada do histórico remoto:
// ver #6753 (comentário de fechamento) e PR #6707.
//
// Por que olhar o DIFF DA BRANCH inteira, não só o `git diff` sem stage ou o
// que este comando `Bash` adicionaria: o `.gitignore` protege só contra
// `git add` de arquivo NOVO — nunca contra um arquivo já TRACKED (que foi
// exatamente o modo de falha real). O guard aqui compara o HEAD da branch
// contra o merge-base com `origin/master`/`master` — cobre TUDO que a PR vai
// levar pra master, não só o commit mais recente, então mesmo se um commit
// de "limpeza" tivesse rodado só um `git rm --cached` incompleto (como
// aconteceu de verdade), o arquivo que sobrou ainda aparece como `A`
// (added) nesse diff acumulado.
//
// Dois sinais, cada um objetivo e barato (item 1/2 da proposta da issue —
// item 3, "fora do escopo declarado da issue", ficou de fora de propósito,
// porque exige julgamento de escopo que este guard não tenta fazer):
//
//   1. **Artefato de runtime tracked** (`isRuntimeArtifactPath`) — qualquer
//      arquivo NOVO (status `A`) ou renomeado PARA (status `R…`) um path que
//      bate um padrão de diretório/arquivo de runtime (`_tmp_*`, `data/**`,
//      `*-backup*/`, `*dump*`, `.cache/`, `*.tmp`). Estes NUNCA deveriam
//      estar versionados (mesmo invariante do CLAUDE.md — `data/` é
//      link pro Google Drive com `.gitignore` blanket).
//   2. **PII de e-mail em linha ADICIONADA** (`EMAIL_RE`). Em teste/fixture
//      (`isFixturePath`) só passa o que está em `scripts/lib/email-allowlist.mjs`
//      (#16383). Escaneia só as linhas
//      `+` do diff acumulado (não o arquivo inteiro), porque a maioria dos
//      arquivos do repo já tem e-mails legítimos e ESTÁVEIS em partes não
//      tocadas por esta PR (config do projeto, endereço interno em
//      comentário, domínio sintético de teste) — só o que esta BRANCH
//      efetivamente introduz de novo importa. Testado ao vivo contra o repo
//      real (260829): `platform.config.json`/`scripts/lib/clarice-db.ts`
//      têm dezenas de e-mails legítimos pré-existentes; escanear o arquivo
//      inteiro bloquearia qualquer PR futura que tocasse 1 linha desses
//      arquivos. Escanear só `+` evita esse falso positivo em massa E ainda
//      pega o caso real (o dump era 100% linhas novas — arquivo inteiro
//      recém-criado na branch).
//
// #16425: os dois sinais vivem em `scripts/lib/pii-diff-check.mjs`, também
// usado pelo pre-push; aqui fica o que é próprio do `gh pr create`.
//
// Fail-soft/fail-open em qualquer falha de infraestrutura (git indisponível,
// não é um repo, sem `origin/master` nem `master` resolvível, comando não
// reconhecido como `gh pr create`) — mesma filosofia dos hooks irmãos
// (`block-gh-pr-merge-subagent.mjs`, `block-branch-checkout-main.mjs`): um
// guard que não consegue AVALIAR o risco não pode travar `gh pr create`
// legítimo por um soluço de infra. A defesa em profundidade continua
// existindo (`daily-review`, review por PR) — este guard reduz a janela de
// exposição, não a substitui.
//
// Sem imports de `scripts/*.ts` — mesma razão documentada nos hooks irmãos:
// um import estático de `.ts` quebra o hook inteiro, silenciosamente, num
// Node sem type-stripping nativo. As funções puras são reexportadas daqui.
//
// Schema do hook `PreToolUse`: mesmo contrato dos hooks irmãos — JSON no
// stdin com `session_id`/`tool_name`/`tool_input`, saída
// `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision:
// "deny", permissionDecisionReason: "..." } }` em stdout com exit 0 para
// bloquear; nenhuma saída para permitir (equivalente a "defer").

import { spawnSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { normalizeMsysPath } from "./lib/msys-path.mjs";
import { ghPrSegments, repoFromCwdOrigin, withoutMessageHeredocs } from "./lib/gh-target-repo.mjs";
import { runsGhPrCreate } from "./lib/gh-pr-create-command.mjs";
import {
  addStructuralExemptions,
  buildBaseEmailsByFile,
  findDangerousDiffContent,
  parseAddedLinesByFile,
  parseNameStatus,
} from "../../scripts/lib/pii-diff-check.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

export * from "../../scripts/lib/pii-diff-check.mjs";

/**
 * Remove o CONTEÚDO de spans entre aspas (simples ou duplas), preservando
 * tudo fora deles. Duplicado de `block-branch-checkout-main.mjs`/
 * `block-gh-pr-merge-subagent.mjs` — mesma razão self-contained.
 */
export { stripQuotedSpans };

/**
 * `true` quando `command` contém `gh pr create` como comando REAL — início
 * de string ou depois de um separador de comando (`&&`/`;`/`|`/newline),
 * depois de remover o conteúdo de aspas (nunca casa uma citação de
 * "gh pr create" dentro de um `--body`/string). Versão simplificada
 * (booleana, não 3-state) de `isGhPrCreateCommand` em `pr-create-review.mjs`
 * — este guard é PreToolUse (decide ANTES da execução) e prefere fail-open
 * (não bloquear) quando o comando não é reconhecido com confiança, então o
 * 3º estado "unknown" colapsa em `false` aqui.
 *
 * **Exceção deliberada à regra "aspas nunca contam" (fleet review pós-PR
 * #6776, finding 1):** um `gh pr create` embrulhado em `bash -c "..."`/
 * `sh -c "..."`/`zsh -c "..."` é uma invocação REAL, não uma citação — mas
 * `stripQuotedSpans` remove o conteúdo de QUALQUER string entre aspas,
 * inclusive o argumento de `-c`, então a checagem principal (sobre o
 * comando stripado) nunca veria esse `gh pr create`. `containsShellWrappedGhPrCreate`
 * checa o comando BRUTO (não stripado) só quando há sinal de um
 * interpretador `-c`/`--command`, evitando reabrir a brecha original (uma
 * citação solta tipo `echo "rodar gh pr create depois"` continua sem
 * interpretador `-c`, então não é afetada).
 */
export function containsShellWrappedGhPrCreate(command) {
  if (typeof command !== "string") return false;
  return (
    /\b(?:bash|sh|zsh)\s+(?:-\w*c\w*\s|--command[= ])/i.test(command) &&
    /\bgh\s+pr\s+create\b/i.test(command)
  );
}

/**
 * Desde o #13550 a leitura pela posição de comando vem de `runsGhPrCreate`
 * (`lib/gh-pr-create-command.mjs`): atribuição de ambiente, `env`/`command`/
 * `time`/`nohup`, `&`, subshell e flag global do gh na frente do `gh pr
 * create` deixaram de tirar o comando deste guard (e dos que importam esta
 * função: typecheck, import de test runner, snapshot do orchestrator).
 */
export function isGhPrCreateCommand(command) {
  if (typeof command !== "string") return false;
  return runsGhPrCreate(command);
}

/** Monta a mensagem de recusa (nunca imprime o e-mail em si — só path +
 * contagem, #6753: evitar que a própria mensagem de bloqueio vire mais um
 * lugar onde a PII aparece em texto). */
export function buildDenyMessage(findings) {
  const lines = [
    "gh pr create bloqueado pelo guard mecânico de higiene de commit (#6753): a branch contém conteúdo perigoso que não deveria ir pra master.",
  ];
  for (const f of findings) {
    lines.push(`  - [${f.kind}] ${f.path} — ${f.detail}`);
  }
  lines.push(
    "Remova o(s) arquivo(s)/linha(s) acima da branch (git rm --cached + commit, ou reescreva o histórico da branch) antes de abrir a PR. " +
      "Se for falso positivo, confirme manualmente e peça pro editor revisar — este guard nunca deve ser contornado sem revisão humana.",
  );
  return lines.join("\n");
}

/** Resolve o alvo de comparação: a branch default do repo (`origin/HEAD`,
 * ex. `origin/main` no vjpixel/diaria-design, #10618), depois `origin/master`,
 * `origin/main`, `master`, `main`. `null` se nenhum resolver — o chamador
 * recusa (fail-closed): sem base não dá pra saber o que a PR leva. */
export function resolveBaseRef(cwd) {
  const head = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  const candidates = [head ? head.trim() : "", "origin/master", "origin/main", "master", "main"].filter(Boolean);
  for (const ref of candidates) {
    // windowsHide (#7959): sem isso, este `spawnSync("git", ...)` aloca
    // console próprio no Windows a cada `gh pr create` interceptado.
    const result = spawnSync("git", ["rev-parse", "--verify", ref], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return ref;
  }
  return null;
}

/** #16431: aviso de que o guard falhou (stderr + `systemMessage`); não bloqueia. */
export function reportGuardFailure(err) {
  const message =
    `AVISO: o guard de PII/artefato de runtime (#6753) falhou e NÃO auditou a branch: ${err?.message ?? err}. ` +
    "Confira o diff à mão antes de publicar.";
  process.stderr.write(`${message}\n`);
  process.stdout.write(JSON.stringify({ systemMessage: message }));
}

function denyWith(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
}

/**
 * #10618 — o repo que o `gh pr create` mira bate com o checkout que este
 * guard vai auditar? Devolve a mensagem de recusa, ou `null` quando está tudo
 * certo (nenhum repo explícito, ou explícito igual ao `origin` do checkout).
 */
export function repoMismatchReason(command, cwd, originOf = repoFromCwdOrigin) {
  const segments = ghPrSegments(command, ["create"]);
  if (segments.some((sg) => sg.source === "unparseable")) {
    return (
      "gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): o repo alvo (`-R`/`--repo`/URL/`GH_REPO`) " +
      "está ilegível ou contraditório — não dá pra saber qual checkout auditar. Use `owner/name` literal ou rode " +
      "de dentro do checkout do repo alvo, sem `-R`."
    );
  }
  const explicit = [...new Set(segments.filter((sg) => sg.repo).map((sg) => sg.repo))];
  if (explicit.length === 0) return null;
  const origin = originOf(cwd);
  if (explicit.length === 1 && origin === explicit[0]) return null;
  return (
    `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): a PR mira ${explicit.join(", ")}, mas o ` +
    `checkout auditado ("${cwd}") é de ${origin ?? "repo indeterminado"} — o guard diffaria a branch errada. Rode o ` +
    "`gh pr create` de dentro do checkout do repo alvo (`cd <checkout> && gh pr create ...`)."
  );
}

function runGit(args, cwd) {
  // windowsHide (#7959): mesma razão do spawnSync acima.
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? "";
}

/**
 * Diretório de um `cd` explícito no PRÓPRIO comando interceptado (#7241).
 *
 * `cd <dir> && gh pr create …` é a forma como uma sessão que trabalha em
 * worktree tipicamente abre a PR — e `gh` age sobre o repositório do
 * diretório em que roda, ou seja, sobre `<dir>`. Esse é o sinal SEMÂNTICO
 * exato de qual repo o guard precisa inspecionar, e o único que não depende
 * de o harness ter atualizado o cwd da sessão antes do `PreToolUse` disparar
 * (a doc é explícita que `cwd` "follows Claude ... after Claude runs `cd`",
 * mas o `PreToolUse` corre ANTES da execução do comando, então um `cd` inline
 * no mesmo comando ainda não se refletiu no `cwd` do payload).
 *
 * Pega o ÚLTIMO `cd` que aparece antes do `gh pr create` (cobre
 * `cd a && cd b && gh pr create`); `cd` depois do `gh` é ignorado. Path
 * relativo é resolvido contra `base`. Devolve `null` quando não há `cd`, o
 * que é o caso comum e não tem nada de errado.
 */
/** `/c/...` do Git Bash para caminho do Node (#14216); vive em `./lib/msys-path.mjs` desde o #14321. */
export { normalizeMsysPath };

export function cdTargetFromCommand(command, base, platform = process.platform) {
  if (typeof command !== "string" || command === "") return null;
  // #14449: corpo de heredoc de mensagem é dado — uma menção a `gh pr create`
  // ou uma linha `cd x` lá dentro não é o `gh`/`cd` real do comando.
  command = withoutMessageHeredocs(command);
  const ghAt = command.search(/\bgh\s+pr\s+create\b/i);
  const scope = ghAt >= 0 ? command.slice(0, ghAt) : command;
  const re = /(?:^|&&|\|\||;|\n)\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  let alvo = null;
  for (let m = re.exec(scope); m !== null; m = re.exec(scope)) {
    alvo = m[1] ?? m[2] ?? m[3] ?? null;
  }
  if (alvo === null || alvo === "" || alvo === "-") return null;
  try {
    return resolvePath(typeof base === "string" && base !== "" ? base : process.cwd(), normalizeMsysPath(alvo, platform));
  } catch {
    return null;
  }
}

/**
 * Candidatos a raiz do repositório, em ordem de preferência (#7241).
 *
 * **O bug.** Até o #7241 o hook usava UM valor só — `join(hookDir, "..", "..")`.
 * Como `.claude/settings.json` registra todo hook por
 * `${CLAUDE_PROJECT_DIR}/.claude/hooks/*.mjs`, e a doc do Claude Code é
 * explícita que **`${CLAUDE_PROJECT_DIR}` "stays put" — segue apontando pra
 * raiz onde a SESSÃO começou, mesmo depois de entrar num worktree** —, esse
 * valor resolve pro checkout de origem, não pro diretório em que o
 * `gh pr create` de fato roda. Quem acompanha o worktree, pela mesma doc, é o
 * campo `cwd` do payload ("`cwd` follows Claude").
 *
 * As duas direções de falha, e a segunda é a grave:
 *   1. falso positivo — recusa PR limpa porque o checkout de origem está com
 *      outra branch suja (achado ao vivo 03/09/2026: PR de `#7234` recusada
 *      citando arquivos de `develop/fix-7101-7103-hub-prose-pass`, de outra
 *      sessão);
 *   2. falso NEGATIVO — branch de worktree com PII real PASSA, porque o guard
 *      olhou outra branch. O guard responde "limpo" sobre algo que nunca
 *      inspecionou. Mesma classe do #6090 ("guard defasado concorda com
 *      sujeito defasado"): não erra o julgamento, erra o SUJEITO.
 *
 * **Correção a uma versão anterior desta docstring (review da PR #7256).**
 * Ela afirmava que `hookDir` "NUNCA acompanha o worktree", como se valesse
 * para todo cenário. O reviewer apontou, com razão, que
 * `pr-create-review.mjs` documenta o oposto para subagente com
 * `isolation: "worktree"` ("derivar de `import.meta.url` … resolveria pra
 * dentro do worktree"). A doc oficial resolve a contradição a favor do
 * comportamento descrito acima para o caso DOCUMENTADO (sessão que entra em
 * worktree / roda `cd`), e deixa o caso de subagente isolado explicitamente
 * **não documentado**. Por isso `hookDir` não foi REMOVIDO: continua como
 * último candidato, cobrindo justamente o cenário em que ele é o certo.
 *
 * Ordem, do mais específico ao mais genérico:
 *   1. `cd` explícito do próprio comando — onde o `gh` vai de fato rodar;
 *   2. `payloadCwd` — o `cwd` do `PreToolUse`, que a doc garante acompanhar
 *      o worktree e os `cd` já executados;
 *   3. `process.cwd()` — o hook é spawnado no cwd corrente da sessão;
 *   4. `hookDir/../..` — comportamento histórico, e o caminho certo no caso
 *      de subagente isolado que a doc não cobre.
 *
 * Pura e exportada pra ser testável sem git: devolve os candidatos na ordem,
 * já deduplicados (normalizando `\` → `/` pra não repetir o mesmo path no
 * Windows) e sem entradas vazias.
 */
export function resolveRepoRootCandidates(payloadCwd, hookDir, command) {
  const seen = new Set();
  const out = [];
  const cdAlvo = cdTargetFromCommand(command, payloadCwd);
  for (const candidate of [cdAlvo, payloadCwd, process.cwd(), join(hookDir, "..", "..")]) {
    if (typeof candidate !== "string" || candidate.trim() === "") continue;
    const norm = candidate.replaceAll("\\", "/").replace(/\/+$/, "");
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(candidate);
  }
  return out;
}

/**
 * Primeiro candidato que é de fato um repo git — devolve o toplevel resolvido
 * por `git rev-parse --show-toplevel` (num worktree isso devolve o path do
 * WORKTREE, que é exatamente o que se quer). `null` se nenhum resolver, e aí
 * o chamador faz fail-open como já fazia pros demais erros de git.
 */
export function resolveGitRoot(candidates, gitRunner = runGit) {
  for (const candidate of candidates) {
    const top = gitRunner(["rev-parse", "--show-toplevel"], candidate);
    if (top === null) continue;
    const trimmed = top.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

// #2019-style CLI guard — só roda o corpo do hook quando este arquivo é o
// entrypoint (nunca ao ser importado por test/block-pr-create-pii-runtime-artifacts.test.ts).
/**
 * Primeiro filtro do hook: só Bash com `gh pr create`. Exportado para o
 * despachante único (#14045), que só spawna este hook quando ele se aplica;
 * o CLI abaixo usa a mesma função, então o filtro dos dois é um só.
 */
export function appliesTo(payload) {
  if (payload.tool_name && payload.tool_name !== "Bash") return false;
  return isGhPrCreateCommand(payload.tool_input?.command);
}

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
  process.stdin.on("end", () => {
    try {
      const payload = JSON.parse(data || "{}");
      if (!appliesTo(payload)) return;
      const command = payload.tool_input?.command;

      const hookDir = dirname(fileURLToPath(import.meta.url));
      // #7241 — o diretório de onde o `gh pr create` SAIU, não o path do hook.
      // Ver `resolveRepoRootCandidates` pro porquê (o valor antigo era cego a
      // worktree e fazia o guard julgar a branch errada).
      const cwd = resolveGitRoot(resolveRepoRootCandidates(payload.cwd, hookDir, command));
      if (cwd === null) {
        // fail-open, mas avisado (#16431): sem saída, "não olhei" passava por limpo.
        reportGuardFailure(new Error("nenhum candidato é repo git (git rev-parse falhou)"));
        return;
      }
      // #10618: este guard vale pra PR de QUALQUER repo (inclusive o
      // vjpixel/diaria-design) — é guard de segurança (PII/artefato de
      // runtime), não regra editorial do diaria-studio. Não pular por repo.
      // Mas ele só sabe auditar o checkout em `cwd`: um `-R`/URL/GH_REPO que
      // aponte pra OUTRO repo (ou ilegível) faria o guard diffar a branch
      // errada — recusa com instrução em vez de passar sem ter olhado.
      const mismatch = repoMismatchReason(command, cwd);
      if (mismatch) {
        denyWith(mismatch);
        return;
      }

      const baseRef = resolveBaseRef(cwd);
      // #10618: fail-CLOSED — antes era `return` (fail-open), e o diaria-design
      // (branch default `main`) passava sem auditoria nenhuma.
      if (!baseRef) {
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): não achei a branch base em "${cwd}" ` +
            "(origin/HEAD, origin/master, origin/main, master, main) — sem base não dá pra auditar o que a PR leva. " +
            "Rode `git fetch origin` (ou `git remote set-head origin -a`) e tente de novo.",
        );
        return;
      }

      const mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd);
      const base = mergeBase === null ? "" : mergeBase.trim();
      if (!base) {
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): sem merge-base entre ${baseRef} e HEAD ` +
            `em "${cwd}" — não dá pra auditar o que a PR leva. Confira a branch e rode \`git fetch origin\`.`,
        );
        return;
      }

      const nameStatusRaw = runGit(["diff", "--name-status", base, "HEAD"], cwd);
      const diffRaw = nameStatusRaw === null ? null : runGit(["diff", base, "HEAD"], cwd);
      if (nameStatusRaw === null || diffRaw === null) {
        // #10618: fail-CLOSED — sem o diff não dá pra saber o que a PR leva.
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): \`git diff ${base}..HEAD\` falhou em ` +
            `"${cwd}" — não dá pra auditar o que a PR leva. Confira o checkout e tente de novo.`,
        );
        return;
      }

      const nameStatusEntries = parseNameStatus(nameStatusRaw);
      const addedLinesByFile = parseAddedLinesByFile(diffRaw);
      // #7822 — isenta linha `+` cujo e-mail já estava na BASE do MESMO
      // arquivo. `readBaseEmailSet` via `runGit` devolve `null` em qualquer
      // falha de leitura (git indisponível, path sem base) e
      // `buildBaseEmailsByFile` propaga isso como "path fora do Map" —
      // fail-CLOSED aqui é intencional, ao contrário do resto deste hook:
      // ver a docstring de `buildBaseEmailsByFile`/`readBaseEmailSet`.
      const baseEmailsByFile = buildBaseEmailsByFile(
        nameStatusEntries,
        addedLinesByFile.keys(),
        base,
        cwd,
        runGit,
      );
      // #9414 — remetentes públicos em `newsletter_auto_capture.senders`.
      addStructuralExemptions(baseEmailsByFile, addedLinesByFile.keys(), "HEAD", cwd, runGit);
      const findings = findDangerousDiffContent(nameStatusEntries, addedLinesByFile, baseEmailsByFile);

      if (findings.length > 0) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: buildDenyMessage(findings),
            },
          }),
        );
      }
      // Sem findings: não emitir nada — cai no fluxo normal de permissão.
    } catch (err) {
      // Fail-open, sempre: um hook quebrado não pode travar `gh pr create`
      // legítimo de uma sessão coordenadora ou interativa comum. Mas nunca em
      // silêncio (#16431): a PR segue sem auditoria e quem abre precisa saber.
      warnHookFailure("block-pr-create-pii-runtime-artifacts", err, { effect: "a branch NÃO foi auditada" });
    }
  });
}
