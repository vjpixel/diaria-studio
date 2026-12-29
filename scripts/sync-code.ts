#!/usr/bin/env node
/**
 * sync-code.ts (#2686)
 *
 * CLI wrapper para `scripts/lib/git-sync.ts`.
 *
 * Sincroniza o checkout local com origin/master antes de iniciar uma edição
 * diar.ia.br. Invocado pelo Passo 0 de `.claude/skills/diaria-edicao/SKILL.md`.
 *
 * Sempre sai com código 0 (fail-soft) — falhas de sync são warn, nunca
 * bloqueiam a edição. O status é impresso em JSON para o orchestrator logar.
 *
 * #16251: no Neo, depois do sync, roda `npm install` se o `package-lock.json`
 * não bate com o `node_modules` (`scripts/lib/sync-code-install.ts`). O
 * resultado vai no campo `dependencies` do JSON; falha vira aviso.
 *
 * Uso:
 *   npx tsx scripts/sync-code.ts [--edition-dir <dir>] [--install-deps]
 *
 * #16658: `--install-deps` estende a instalação do #16251 a qualquer máquina
 * (usada pelo Passo 0 de `/diaria-desbloqueia`).
 *
 * #8690: com `--edition-dir`, grava `_internal/05-sync-code.json` (ver
 * `scripts/lib/sync-code-marker.ts`) — o invariant `sync-code-ran` do Stage 5
 * acusa quando o Passo -3 de /diaria-5-publicacao não rodou.
 *
 * Saída (stdout):
 *   JSON com campos outcome, message, branch_before, warnings, proceed,
 *   up_to_date, commits_behind (#6090).
 *
 * #6090: quando `commits_behind > 0`, imprime um BANNER visível no stderr —
 * a edição continua (fail-soft), mas o defasamento deixa de ser uma linha
 * invisível no meio do JSON e vira sinalização explícita pro orchestrator/
 * editor (incidente 260825: pipeline inteiro rodou com código antigo sob 3×
 * "sucesso" porque o warning era prosa ignorable).
 *
 * #9925: o banner passou a sair também quando a defasagem NÃO pôde ser
 * confirmada (fetch falhou/expirou, lock, medição -1) — veredito único em
 * `code_freshness` no JSON (`fresh`/`stale`/`unknown`, ver
 * `scripts/lib/sync-code-freshness.ts`), que o Passo 0 de /diaria-edicao
 * repassa ao editor. Continua fail-soft (exit 0).
 *
 * #8719 (24/09/2026, decisão do editor): `scripts/lib/git-sync.ts` nunca mais
 * faz `git stash pop` automático — quando um stash é criado, ele fica
 * SEMPRE preservado (`result.preserved_stash`), nunca reaplicado sozinho, e
 * o que não foi stashado (não colidia, #9925) segue no working tree (#9988). O banner "STASH PRESERVADO" mais
 * abaixo (guardado por `result.preserved_stash`) cobre esse aviso pra
 * qualquer outcome que preserve stash. (O banner específico de "conflito de
 * stash pop deixado no disco", #6668, existia só enquanto este módulo ainda
 * tentava pop automático — removido junto com esse mecanismo.)
 *
 * #8719: quando `result.stale_autostash_count >= STALE_AUTOSTASH_ALARM_THRESHOLD`,
 * imprime um banner de PILEUP — sinaliza que autostashes deste módulo
 * (`GIT_SYNC_STASH_MESSAGE`) se acumularam em `git stash list` ao longo de
 * várias rodadas, não só nesta. A issue #8719 flagrou 6 acumulados
 * silenciosamente; cada ocorrência individual já tinha seu próprio banner
 * (#7740, ver `preserved_stash` abaixo), mas nada agregava a contagem — este
 * é o alarme de contagem que a docstring de `GIT_SYNC_STASH_MESSAGE` em
 * `scripts/lib/git-sync.ts` já antecipava. Este script só torna o pileup
 * VISÍVEL (fail-soft, exit 0 sempre) — não decide o que fazer com os
 * stashes acumulados nem investiga a causa raiz; ambos ficam fora de
 * escopo por decisão explícita da própria issue #8719.
 *
 * #9887: o banner agora diz se o pileup está ATIVO (esta rodada criou/preservou
 * um autostash, ou há um recente) ou é RESÍDUO HISTÓRICO (nenhum novo há
 * `AUTOSTASH_PILEUP_IDLE_DAYS`+ dias) — campo `autostash_pileup` no JSON. A
 * mesma pilha parada de 15 virou issue 2× (#9690, #9887) pedindo investigação
 * de código quando o que faltava era a limpeza manual.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { defaultSpawn, describeFfRefusal, syncCode, type GitSyncResult } from "./lib/git-sync.ts";
import { installDependenciesIfStale } from "./lib/sync-code-install.ts";
import {
  assessAutostashPileup,
  formatAutostashPileupBanner,
  listAutostashDates,
  type AutostashPileupAssessment,
} from "./lib/autostash-report.ts";
import { writeSyncCodeMarker } from "./lib/sync-code-marker.ts";
import { assessCodeFreshness, formatCodeFreshnessBanner } from "./lib/sync-code-freshness.ts";

/**
 * #8719: a partir de quantos autostashes acumulados (`GIT_SYNC_STASH_MESSAGE`
 * em `git stash list`) o pileup vira alarme visível. 3, não 1-2 — 1 ou 2
 * stashes preservados podem ser transitórios (uma sessão ainda não voltou pra
 * resolver o pop conflitante de agora há pouco); 3+ é o sinal de que ninguém
 * está limpando, o padrão que a issue #8719 mediu ao vivo (6 acumulados).
 */
const STALE_AUTOSTASH_ALARM_THRESHOLD = 3;

export interface SyncCodeCliDeps {
  sync?: () => GitSyncResult;
  install?: typeof installDependenciesIfStale;
  argv?: string[];
}

/** Exportada para o teste da ligação (#16418) rodar sem git nem npm. */
export function main(deps: SyncCodeCliDeps = {}): void {
  const sync = deps.sync ?? syncCode;
  const install = deps.install ?? installDependenciesIfStale;
  const argv = deps.argv ?? process.argv;

  const result = sync();

  // #9887: só com o alarme armado, distingue pileup CRESCENDO (esta rodada
  // criou/preservou um autostash, ou há um recente) de RESÍDUO HISTÓRICO (pilha
  // parada desde antes dos fixes #8991/#9107, só falta limpeza manual). 1 spawn
  // extra (`git stash list --format`), fora do lock do sync — leitura pura.
  const autostashPileup: AutostashPileupAssessment | null =
    result.stale_autostash_count >= STALE_AUTOSTASH_ALARM_THRESHOLD
      ? assessAutostashPileup(listAutostashDates(defaultSpawn), {
          now: new Date(),
          createdThisRun: result.preserved_stash !== null,
        })
      : null;

  // #9925: veredito único "a edição vai rodar com o código atual?" — vai no JSON
  // (`code_freshness`) e decide o banner de código defasado/não verificado.
  const codeFreshness = assessCodeFreshness(result);

  // #16251: fora dos outcomes em que nada foi sincronizado por este processo
  // (worktree recusado, ou outro sync em curso, que fará a própria conferência).
  const dependencies =
    result.outcome === "worktree_refused" || result.outcome === "sync_in_progress"
      ? null
      : install(resolve(dirname(fileURLToPath(import.meta.url)), ".."), {
          elapsedMs: process.uptime() * 1000,
          anyMachine: argv.includes("--install-deps"),
        });
  // #16658: com `--install-deps` quem chama é a /diaria-desbloqueia, não uma edição.
  const goesOn = argv.includes("--install-deps") ? "A rodada segue" : "A edição segue";
  // #17555: com anomalia no node_modules, o aviso não manda instalar.
  const installHint = dependencies?.anomaly
    ? "resolva isso antes de instalar."
    : "rode 'npm install --no-save' no checkout principal.";
  if (dependencies?.status === "failed") {
    result.warnings.push(
      `[sync-code] WARN (#16251): dependências não instaladas — ${dependencies.detail}. ` +
        `${goesOn}; ${installHint}`,
    );
  }
  // #17434: fora do Neo ninguém instala; sem o aviso, o código novo roda com o pacote antigo.
  if (dependencies?.stale) {
    result.warnings.push(
      `[sync-code] WARN (#17434): dependências defasadas — ${dependencies.detail}. ` +
        `${goesOn}; ${installHint}`,
    );
  }
  // #16418: o lock só é consultado com o `node_modules` defasado; processo morto
  // no meio da instalação o deixa preso até `LOCK_STALE_MS`, e o skip era calado.
  if (dependencies?.blockedByLock) {
    result.warnings.push(
      `[sync-code] WARN (#16418): dependências não instaladas — ${dependencies.detail}. ` +
        `${goesOn}. Se não houver 'npm install' rodando, o lock sobrou de uma instalação interrompida: ` +
        `apague o diretório de lock ${dependencies.lockPath} e rode o sync de novo.`,
    );
  }

  // #17555: `up_to_date` não tem outro aviso, e o link não pode ficar calado.
  if (dependencies?.status === "up_to_date" && dependencies.anomaly) {
    result.warnings.push(`[sync-code] WARN (#17555): ${dependencies.detail}. ${goesOn}.`);
  }

  // Sempre imprime JSON do resultado para o orchestrator logar
  console.log(
    JSON.stringify(
      { ...result, code_freshness: codeFreshness, ...(dependencies ? { dependencies } : {}), ...(autostashPileup ? { autostash_pileup: autostashPileup } : {}) },
      null,
      2,
    ),
  );

  // #8690: marker por edição (fail-soft — falha de escrita só avisa).
  const editionDirIdx = argv.indexOf("--edition-dir");
  const editionDir = editionDirIdx !== -1 ? argv[editionDirIdx + 1] : undefined;
  if (editionDir) {
    try {
      writeSyncCodeMarker(editionDir, {
        ran_at: new Date().toISOString(),
        outcome: result.outcome,
        commits_behind: result.commits_behind,
        up_to_date: result.up_to_date,
      });
    } catch (e) {
      process.stderr.write(`aviso (#8690): falha ao gravar marker de sync-code em ${editionDir}: ${(e as Error).message}\n`);
    }
  }

  // Warnings humanos no stderr (sem duplicar o JSON)
  if (result.warnings.length > 0) {
    for (const w of result.warnings) {
      process.stderr.write(w + "\n");
    }
  }

  // #6090: banner de código defasado — NÃO bloqueia (fail-soft preservado),
  // só para de ser invisível. #9925: também quando a defasagem NÃO pôde ser
  // confirmada (fetch falhou/expirou, lock, medição -1) — antes só saía com
  // `commits_behind > 0`, e o "não sei" passava calado.
  const freshnessBanner = formatCodeFreshnessBanner(codeFreshness, result);
  if (freshnessBanner) {
    process.stderr.write(freshnessBanner);
  }

  // #8719 (24/09/2026): o banner de "conflito de stash pop deixado no disco"
  // (#6668, outcome "stash_pop_conflict") foi removido — este script nunca
  // mais chama `git stash pop` automático, então esse outcome não existe mais
  // (ver scripts/lib/git-sync.ts). O banner "STASH PRESERVADO" logo abaixo
  // (`result.preserved_stash`) cobre o caso atual: qualquer stash que este
  // sync cria fica preservado e sinalizado, nunca despopado sozinho.

  // #6800: banner mais forte ainda — este outcome é um ESTADO ABSORVENTE, não
  // um warning transitório. Sem intervenção manual, TODA chamada futura de
  // sync-code.ts bate no mesmo muro (git stash recusa rodar com caminhos
  // unmerged) — o checkout fica defasado indefinidamente, silenciosamente,
  // até alguém notar (reproduzido ao vivo: 14 commits de atraso, #6800).
  if (result.outcome === "preexisting_unmerged_state") {
    process.stderr.write(
      `\n🧟 ESTADO ABSORVENTE — sync vai continuar falhando pra sempre sem intervenção manual.\n` +
        `   Caminho(s) já em UU/AA/etc no índice (sobra de um stash pop conflitante de uma\n` +
        `   rodada ANTERIOR, não desta — ou um merge/rebase manual em curso nesta checkout\n` +
        `   compartilhada) — git checkout/git stash recusam rodar nesse estado, então NENHUMA\n` +
        `   chamada futura deste script se recupera sozinha.\n` +
        `   Resolva: git status --porcelain | grep -E '^(DD|AU|UD|UA|DU|AA|UU)' pra listar,\n` +
        `   depois git checkout HEAD -- <arquivo> (descarta o lado local, fica com upstream)\n` +
        `   ou resolva os marcadores manualmente + git add <arquivo>.\n` +
        `   Confira git stash list e git status antes de qualquer ação destrutiva — pode haver\n` +
        `   conteúdo genuinamente não-mergeado (merge/rebase em progresso) preservado ali.\n\n`,
    );
  }

  // #7740: banner — um stash deste sync ficou preservado sem ser despopado
  // automaticamente. Cobre os outcomes que os banners #6800 acima NÃO cobrem
  // (#8719: `synced_stash_preserved`, `ff_failed` com stash criado,
  // `stash_partial_failure_unrecovered`) — o vazamento que a #7740 descreve
  // era exatamente este: o stash ficava pra trás sem nenhum sinal legível
  // apontando de volta pra ele. O stash em si já é identificável
  // em `git stash list` pela mensagem (ver `GIT_SYNC_STASH_MESSAGE`, gravada no
  // próprio stash desde este fix) — o banner só garante que o operador VEJA
  // isso agora, não precise descobrir via análise forense depois (como a #7740
  // precisou fazer pros 248 acumulados).
  if (result.preserved_stash) {
    process.stderr.write(
      `\n📦 STASH PRESERVADO (não recuperado) — outcome '${result.outcome}'.\n` +
        `   ref: ${result.preserved_stash.ref ?? "(não capturado)"} | mensagem identificável: ` +
        `'${result.preserved_stash.message}'.\n` +
        `   Localizar: git stash list | grep -F '${result.preserved_stash.message}'\n` +
        // #7740: com `ref` capturado, `git stash show -p <sha>` funciona direto.
        // SEM ele, NÃO sugerir `git stash show -p '<mensagem>'`: git resolve
        // revisão, não mensagem, e o comando falha com "is not a valid
        // reference" (verificado ao vivo no review da PR #7791 — a 1ª versão
        // deste banner afirmava o contrário e estava errada). O caminho que
        // funciona é achar o índice pela mensagem e usar o `stash@{N}`.
        `   Resolver: ${
          result.preserved_stash.ref
            ? `git stash show -p ${result.preserved_stash.ref}`
            : `ache o índice com o 'git stash list' acima e rode git stash show -p 'stash@{N}'`
        } ; git status ; git diff — NÃO 'git stash drop' até revisar.\n\n`,
    );
  }

  // #9276: config da edição editada localmente — sync pulado pra não stashá-la.
  if (result.outcome === "protected_config_dirty") {
    process.stderr.write(
      `\n🛑 SYNC PULADO — config local editada (${result.dirty_config?.join(", ") ?? "config"}).\n` +
        `   O ff-only recusou e stashar tiraria a config de que esta edição depende (#9276).\n` +
        `   Config e HEAD intocados; o código segue defasado de origin/master.\n` +
        // #9690: o motivo da recusa decide a ação — a config pode nem ser a colisão.
        (result.ff_refusal ? `   Motivo da recusa (#9690): ${describeFfRefusal(result.ff_refusal)}.\n` : "") +
        `   Commite/abra PR da config (ou descarte-a) — ou resolva o arquivo que colide — e rode o sync de novo.\n\n`,
    );
  }

  // #7336: banner — sync foi recusado por rodar dentro de um worktree de
  // agente. Ainda fail-soft (exit 0 abaixo, inalterado) — o chamador que
  // invocou este script de dentro de um worktree provavelmente tem um bug de
  // cwd (ex: outra sessão usando o worktree isolado de um agente como cwd),
  // não este script.
  if (result.outcome === "worktree_refused") {
    process.stderr.write(
      `\n🚧 SYNC RECUSADO — rodando dentro de um worktree de agente (.claude/worktrees/**), não o\n` +
        `   checkout principal. Nenhum comando git foi executado (#7336) — sync de código só faz\n` +
        `   sentido no checkout compartilhado. Se isto rodou por engano a partir do worktree de\n` +
        `   OUTRA sessão, é um bug de cwd em quem chamou este script, não deste.\n\n`,
    );
  }

  // #8719: banner de PILEUP — vários autostashes deste módulo acumulados em
  // `git stash list` ao longo de várias rodadas (não só esta). Fail-soft
  // (exit 0 abaixo, inalterado) — este script só torna o pileup visível, não
  // decide o que fazer com os stashes acumulados nem investiga a causa raiz
  // (fora de escopo por decisão explícita da própria issue #8719).
  // #9887: o texto (ativo × histórico) vem de `formatAutostashPileupBanner`.
  if (autostashPileup) {
    process.stderr.write(
      formatAutostashPileupBanner(result.stale_autostash_count, STALE_AUTOSTASH_ALARM_THRESHOLD, autostashPileup),
    );
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "sync-code.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  main();
  // Sempre exit 0 — fail-soft (#2686: falha de sync nunca bloqueia a edição)
  process.exit(0);
}
