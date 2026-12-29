#!/usr/bin/env node
/**
 * clarice-build-segment.ts (#2885) — grupos de envio NOMEADOS derivados do
 * store, fim do CSV hand-made como unidade de gestão.
 *
 * O store único (#2647) é a fonte única da verdade; um grupo de envio é um
 * PREDICADO sobre ele, re-derivado FRESCO a cada invocação — nunca um
 * snapshot congelado. Cobre grupos por OBJETIVO: retenção (`engajados`),
 * re-ativação (`reativacao`), e a RAMPA de 1º envio (`ramp-warm` — fila
 * engajado→1º envio→decaído, corte por `--budget`, pra crescer alcance).
 * Até o #4657 (05/08) a rampa vivia num script à parte, `clarice-build-waves-store.ts`
 * — aposentado no #4759 por não ter o guard cycle-wide `sent-or-queued.json`
 * (#3227, abaixo), que causou ~18k envios duplicados num ciclo antes de
 * existir. `ramp-warm` aqui **substitui** aquele script, não só complementa.
 *
 * Grupos nomeados (predicados versionados/testados em
 * `scripts/lib/clarice-segment.ts`, ao lado de `segmentFromStore` — ver
 * `NAMED_GROUPS`):
 *   - `engajados`   (retenção)  = send_eligible=1 AND sends_count>0 AND
 *                     priority_points>0, ordem priority_points DESC.
 *                     Exclui internos (#2809).
 *   - `reativacao`              = send_eligible=1 AND sends_count>0 AND
 *                     opens_count=0 AND hasMeasuredOpens (brevo_modified_at
 *                     != null — #4688, opens_count=0 sozinho não basta: sem
 *                     essa condição um contato NUNCA sincronizado também
 *                     aparenta opens_count=0), ordem last_sent_at DESC
 *                     (não-abridores mais recentes primeiro). Ver JSDoc de
 *                     `isReativacao` em clarice-segment.ts. Exclui internos
 *                     (#2809).
 *   - `ramp-warm`   (1º envio seguro) = send_eligible=1 AND sends_count=0 AND
 *                     (mv_bucket='verified' OR cohort MV-isento — #3826,
 *                     `isMvExemptCohort`), ordem `compareContactRecency`
 *                     (`created` real do contato, morno→frio; degrada pra
 *                     cohortSendRank só quando nenhum lado tem `created`
 *                     confiável — #5169/#5398). NÃO exclui internos (não
 *                     pedido pela #2885 — este grupo é sobre segurança de 1º
 *                     contato, não retenção/reativação).
 *
 * GUARD DE DEFASAGEM (#4205): `--group engajados` filtra por priority_points
 * — se o store foi tocado pelo sync do Brevo (opens_count/etc atualizado)
 * DEPOIS do último `recomputeDerived`, esse grupo sairia menor sem avisar
 * (quem abriu recentemente fica invisível até o próximo rebuild). Antes de
 * montar 'engajados', `main()` chama `isDerivedStale` (clarice-db.ts) e
 * ABORTA com instrução se detectar a defasagem — defesa em profundidade sobre
 * o fix primário (`clarice-sync-brevo.ts` sempre chamar `recomputeDerived` ao
 * final, mesmo no `--incremental`). Não se aplica a 'reativacao'/'ramp-warm'
 * (nenhum dos dois filtra por priority_points).
 *
 * SEGURANÇA: só ESCREVE CSV+manifest LOCAIS — não envia nada. O envio segue
 * gated no import (`clarice-import-waves.ts --group {group}`, #2916 —
 * dry-run por padrão) + schedule (manual). `--dry-run` aqui só imprime o
 * plano sem escrever.
 *
 * #4347: `BREVO_CLARICE_API_KEY` é OPCIONAL em `--dry-run` (a checagem de
 * campanhas comprometidas — queued/sent — é pulada com aviso se ausente ou se
 * a consulta falhar) mas OBRIGATÓRIA pra escrita real (aborta sem ela).
 *
 * MODO FILA ÚNICA DO ENVIO DIÁRIO (#7406): substitui `--group ramp-warm` +
 * `--group engajados` (duas tasks agendadas, 19:00 e 20:15 — a 2ª nunca
 * deveria ter existido, #6945) por UMA fila só, ordenada por
 * `priority_points DESC` (`buildDailySendQueue`, clarice-segment.ts).
 * Decisão do editor (04/09/2026): "não faz mais sentido ter grupos
 * diferentes... a gente pode trabalhar tudo só a partir do score." O guard
 * de duplicidade (`CommittedGuardScope`) continua diferente por CONTATO
 * (queued só pra quem já recebeu, queued∪sent só pra quem nunca recebeu —
 * usar o guard errado zera quem já recebeu ou perde a proteção contra o lag
 * de sync do Brevo), mas isso é interno — não é uma escolha exposta.
 *
 *   npx tsx scripts/clarice-build-segment.ts --daily --cycle 2609-09 --budget 500 --send-date 2026-09-05 [--dry-run]
 *   --daily      sem argumento — liga o modo. Não aceita --cohort/--min-score/
 *                --score/--guard-scope/--since (a fila decide os três sozinha,
 *                por contato). --budget/--hold/--send-date/--dry-run/--force
 *                continuam valendo, mesmo efeito dos outros 2 modos.
 *
 * MODO WATERFALL MULTI-TIER (#4979): alternativa a `--group` pra composições
 * custom que nenhum NAMED_GROUP cobre (ex: "jurídico + vários cohorts score=0,
 * waterfall até um budget fixo" — a campanha própria que motivou a issue,
 * generalizando o one-off `clarice-build-wave-260812-especial.ts`, nunca
 * commitado). `--group`, `--tiers` e `--daily` são MUTUAMENTE EXCLUSIVOS —
 * exatamente um dos três é obrigatório por invocação. Os guards (dedup por
 * ciclo, recência automática, campanha comprometida, `--hold`) são os MESMOS
 * nos 3 modos — tiers/daily entram DEPOIS deles, nunca os bypassam.
 *
 *   npx tsx scripts/clarice-build-segment.ts --tiers plano.json --key d12-especial --cycle 2607-08 --budget 3000 --exact-budget --dry-run
 *   --tiers ARQUIVO.json  composição declarativa: `{ "tiers": [ {...}, ... ] }`,
 *                cada tier um `WaterfallTierSpec` (clarice-segment.ts):
 *                  name (obrigatório, único), juridico? (bool), cohort? (string,
 *                  igualdade exata), score? ("positive" | "zero" | número inteiro
 *                  exato de priority_points, #8113 — filtra por
 *                  priority_points), orderBy? ("priority_points_desc" [default]
 *                  | "created_desc"). Eixo omitido = qualquer valor casa.
 *                Cada tier consome o que sobrar do `--budget` COMPARTILHADO, na
 *                ORDEM declarada (waterfall) — tier 1 pega o que precisar
 *                primeiro, tier 2 pega do resto, etc.
 *   --key X      OBRIGATÓRIO com --tiers — slug de saída (equivalente ao nome
 *                do grupo nos NAMED_GROUPS: nomeia `{key}.csv`/
 *                `{key}-manifest.json`/entrada em sent-or-queued.json).
 *                Minúsculas/dígitos/hífen (ex: "d12-especial").
 *   --desc X     OPCIONAL com --tiers — `desc` do manifest. Default:
 *                "Waterfall multi-tier ({key})".
 *   --guard-scope committed|queued   OPCIONAL com --tiers (ver CommittedGuardScope
 *                em clarice-segment.ts) — default "committed" (queued ∪ sent,
 *                o escopo mais seguro pra composição que mistura re-envio e
 *                1º envio, mesmo escopo do one-off de referência).
 *   --exact-budget   OPCIONAL com --tiers — se `--budget` não fechar
 *                EXATO, aborta sem escrever nada (mesma disciplina do one-off:
 *                "se o universo pós-guards não fechar N exatamente, aborta").
 *                Sem a flag, `--budget` com --tiers tem semântica de TETO
 *                (mesma dos NAMED_GROUPS) — escreve o que der, mesmo que menos
 *                que o pedido.
 *   --cohort e --min-score/--score NÃO são suportados com --tiers — declare
 *                `cohort`/`score` DENTRO de cada tier do plano.
 *
 * MODO GRUPO NOMEADO (comportamento pré-#4979, inalterado):
 *   npx tsx scripts/clarice-build-segment.ts --group engajados --cycle 2606-07 [--budget N] [--min-score N] [--dry-run]
 *   --group X    um dos 4 grupos nomeados (ver NAMED_GROUPS em clarice-segment.ts).
 *   --cycle X    OBRIGATÓRIO (os dois modos) — {conteúdo}-{envio} (destino dos artefatos, ver clarice-paths.ts).
 *   --budget N   OPCIONAL (>0) — teto do grupo; pega o TOPO da ordem (pós-sort).
 *                Sem a flag, o grupo inteiro é escrito.
 *   --min-score N / --score N   OPCIONAL (#2973 — "score" é o termo do editor
 *                pro dia a dia, alias puro de `priority_points`; NÃO reintroduz
 *                o `score`/`OPEN_PROBABILITY` legado removido em #2647, que
 *                segue morto). Exclui contatos com `priority_points < N` ANTES
 *                do sort/budget do grupo. `--score` é apenas um atalho pro
 *                mesmo valor de `--min-score` (o editor pode usar qualquer um
 *                dos dois nomes); se ambos forem passados, `--min-score` vence.
 *                Sem a flag, nenhum corte por score é aplicado (comportamento
 *                inalterado).
 *   --dry-run    só conta/imprime o plano, nada escrito.
 *   --hold X[,Y] (#4542) RESERVA: exclui da seleção os contatos do segmento X
 *                (hoje só `juridico`), que o editor está segurando pra uma
 *                campanha própria. Opt-in por invocação — o envio especial
 *                desse mesmo segmento é montado SEM a flag. Nome inválido
 *                aborta (nunca ignora em silêncio) — e desde o review da PR
 *                #4564 a flag SEM VALOR (`--hold`, `--hold=`, `--hold` seguida
 *                de outra flag) ou REPETIDA também aborta, via `getStringArg`:
 *                antes viravam "nenhuma reserva pedida" e o script gravava o
 *                segmento inteiro com exit 0. O resumo reporta `hold` (quais
 *                segmentos foram passados — presente mesmo com 0 retidos, pro
 *                operador ver que a reserva estava ativa), `held_by_segment`
 *                (quebra por segmento) e
 *                `held_from_selection` (quantos a reserva tirou DESTA seleção —
 *                o número que responde "o que deixei de mandar hoje") ao lado
 *                de `held_in_universe` (quantos do segmento existem no
 *                universo, quase sempre muito maior e sem significado
 *                operacional sozinho), pra seleção menor nunca ser confundida
 *                com predicado errado.
 *   --since YYYY-MM-DD   OBRIGATÓRIO só pro grupo `novos` (#4347) — janela de
 *                "cadastrou desde". Ignorado pelos outros 3 grupos.
 *   --force      OPCIONAL. (a) Grupo `novos` (#4347, D13): desde #5922 item
 *                6, SEM a flag o excesso sobre `NOVOS_ROUND_SIZE_CAP` (500)
 *                é AUTO-FATIADO (topo da ordem canônica sobe; excedente fica
 *                pra próxima rodada com `deferred_by_cap` no summary) — a
 *                rodada NÃO aborta. Com a flag, envia TUDO (o editor olhou e
 *                decidiu disparar o volume inteiro de uma vez). (b) Grupos
 *                `ramp-warm`/`novos` (#5169): destrava a escrita quando a
 *                seleção viola a monotonicidade de recência real (um contato
 *                mais antigo entrou enquanto um mais novo, ainda elegível,
 *                ficou de fora) — ver `assertRecencySelectionMonotonic`,
 *                clarice-segment.ts. Sem a flag, a rodada aborta ANTES de
 *                escrever — inclusive na task diária automatizada
 *                `Diaria-Clarice-Envio`, que roda `--group ramp-warm` sem
 *                revisão humana (não é "operado manualmente pelo editor" pra
 *                este guard específico, apesar do que a seção do teto de
 *                `novos` ABAIXO documenta pros OUTROS 3 grupos — ver a
 *                ressalva adicionada lá, #5169).
 *   --data-root DIR   OPCIONAL, uso interno de teste (#4207, generaliza o
 *                `--segments-dir` pontual do #4176) — substitui `CLARICE_BASE`
 *                (raiz fixa `data/clarice-subscribers`) na resolução de
 *                `clariceSegmentsDir(cycle, baseDir)`, então o sent-or-queued.json/CSV
 *                são lidos/escritos sob `{data-root}/{cycle}/segments` em vez do
 *                disco real de produção. Sem a flag, comportamento de produção
 *                inalterado (baseDir default = `CLARICE_BASE`).
 *   --cohort X   OPCIONAL (#4622) — restringe o universo a uma safra mensal
 *                específica ANTES do predicado/ordem do grupo (mesma mecânica
 *                de `--cohort` em `clarice-build-waves-store.ts` desde #2817:
 *                resolvido via `resolveCohortArg` — rótulo pt-BR como
 *                "junho", forma canônica "YYYY-MM", ou slug direto da
 *                taxonomia como "leads-2024h2"). Reusável pelos 4
 *                `NAMED_GROUPS` (não só `reativacao`) — resolve o caso "N
 *                contatos frios de uma safra específica, ordenados no TOM do
 *                grupo escolhido" sem precisar de SQL ad-hoc fora do pipeline
 *                versionado. Sem a flag, roda sobre a base inteira
 *                (comportamento pré-#4622, sem mudança).
 *   --send-date YYYY-MM-DD   OPCIONAL (#7234) — data em que a onda de fato
 *                SAI (BRT). Só afeta o default automático do filtro de
 *                recência abaixo: com ela, a janela "já recebeu neste mês" é
 *                o mês-calendário do ENVIO; sem ela, o mês de envio do CICLO.
 *                Os orquestradores diários passam sempre; invocação manual
 *                avulsa pode omitir (mantém o comportamento histórico).
 *   --not-sent-within Nd / --not-sent-since YYYY-MM-DD   OPCIONAIS e
 *                mutuamente exclusivos (#4719) — excluem do universo quem tem
 *                `last_sent_at` dentro da janela pedida, ANTES do corte por
 *                `--budget` (senão o volume final sai menor que o pedido).
 *                Diferente do dedup por ciclo (`sent-or-queued.json` abaixo,
 *                que só enxerga quem foi SELECIONADO por um `--group` neste
 *                ciclo): este filtro responde "recebeu e-mail nosso de fato,
 *                não importa por qual via?" — cobre seeds do editor, listas
 *                montadas à mão, campanhas ad-hoc, tudo que o dedup por ciclo
 *                não vê mas que ainda assim atualiza `last_sent_at` via o
 *                sync da Brevo. Ver `scripts/lib/clarice-recency.ts` pro
 *                racional completo e o caso real (onda `d7-sex07`, 06/08,
 *                15 de 817 contatos vazaram e foram filtrados à mão).
 *                `EDITOR_SEED_EMAILS` continuam ISENTOS — a linha do editor só
 *                é injetada no CSV no momento do IMPORT
 *                (`ensureEditorCopyRow`, `clarice-import-waves.ts`), depois
 *                desta seleção, então nunca faz parte do universo que este
 *                filtro enxerga.
 *
 *                #4765: este filtro agora corre SEMPRE, nunca desligado por
 *                omissão da flag — mesmo padrão dos outros guards automáticos
 *                deste arquivo (sent-or-queued.json abaixo, committed/queued).
 *                Sem `--not-sent-within`/`--not-sent-since`, o default é o
 *                início do mês da DATA DE ENVIO quando `--send-date` é
 *                passado (`sendMonthStartIso`, #7234) e, só na ausência dela,
 *                o início do mês de ENVIO do ciclo (`cycleSendMonthStartIso`,
 *                clarice-paths.ts) — cobre exatamente a MESMA janela que
 *                `sent-or-queued.json` tenta cobrir, mas contra o dado real
 *                do store (`last_sent_at`), então pega quem escapou do dedup
 *                por ciclo por qualquer motivo (achado #4765: 52 de 1.963
 *                contatos escaparam numa onda porque a invocação anterior que
 *                os selecionou não deixou rastro em `sent-or-queued.json`).
 *                Passar a flag explicitamente continua SOBRESCREVENDO esse
 *                default (mais estreito ou mais largo, à escolha do
 *                operador) — nunca soma/intersecta com ele.
 *
 *                #14339: o cooldown de campanha AVULSA
 *                (`excludeAvulsaCooldown`, scripts/lib/shared/clarice-avulsa.ts)
 *                roda logo depois, independente da flag: quem recebeu uma
 *                avulsa registrada (Black Friday #438/#439), pelo sinal das
 *                listas dela (#14403), fica fora por `cooldownDays` contados
 *                da data dela, inclusive na virada do mês que o cutoff
 *                mensal deixa passar. Referência = a `--send-date` quando
 *                passada, senão a data BRT de hoje; nesse caso, se um
 *                cooldown começa ou termina amanhã, o log avisa que a onda
 *                montada na véspera erra por 1 dia e pede a `--send-date`.
 *
 * Outputs (em data/clarice-subscribers/{conteúdo}-{envio}/segments/):
 *   {group}.csv                     (colunas: email,NOME — compatível com clarice-import-waves)
 *   {group}-priority-snapshot.csv   (#4763 — colunas: email,priority_points,cohort,priority_optin;
 *                             snapshot do MOMENTO em que a onda foi montada — `priority_points`
 *                             só existe TRANSIENTE na query SQL (recomputado do zero a cada sync,
 *                             sem histórico), então sem este arquivo nenhuma análise retroativa
 *                             tipo "esta coorte abriu diferente daquela?" é possível. Arquivo
 *                             SEPARADO do CSV de transporte — a Brevo lê só `{group}.csv` no
 *                             import e não deve ganhar coluna que ela não espera. Não escrito
 *                             em --dry-run (mesma disciplina do resto do script).)
 *   {group}-manifest.json    ([{ key, file, desc, count }], mesmo shape de waves-manifest.json)
 *   daily-queue/{carimbo}_send-{data}.csv.gz   (#10479 — só `--daily`, um arquivo POR ONDA, nunca
 *                             sobrescrito: a fila ORDENADA inteira de elegíveis da invocação,
 *                             colunas rank,email,priority_points,created,included. Prova a ordem
 *                             do #9824 via `scripts/clarice-verify-daily-queue-order.ts`. Não
 *                             escrito em --dry-run.)
 *   sent-or-queued.json      (#3227 — ÚNICO por ciclo, não por grupo; ver guard abaixo. Não
 *                             escrito em --dry-run.)
 *
 * #2916: `clarice-import-waves.ts` (que só lia `waves/waves-manifest.json` da
 * rampa) foi generalizado com a flag `--group {group}` — quando informada, lê
 * `segments/{group}-manifest.json` (este script) em vez de `waves/`. Sem essa
 * flag no import, o output deste script fica órfão (ninguém consome) — SEMPRE
 * passar `--group` no import de um grupo nomeado:
 *   npx tsx scripts/clarice-import-waves.ts --cycle 2606-07 --group engajados --label "Retenção Jun/2026"            # dry-run
 *   npx tsx scripts/clarice-import-waves.ts --cycle 2606-07 --group engajados --label "Retenção Jun/2026" --execute  # cria + importa
 *
 * Guard anti-duplo-envio POR CICLO (#2883, generalizado em #3227): o
 * mecanismo original (`collectPriorCycleEmails`/`excludeAlreadySentEmails` em
 * `clarice-build-edition-sends.ts`) é acoplado à convenção de arquivo da
 * RAMPA (`d{NN}-{date}.csv` dentro de `{ciclo}/sends/`) e ao cursor posicional
 * do plano de blocos — não se aplica limpo aqui (diretório diferente,
 * convenção de nome diferente, sem plano de blocos). Este script tem o seu
 * PRÓPRIO guard, equivalente em espírito mas de mecanismo mais simples:
 * `sent-or-queued.json`, um arquivo ÚNICO por ciclo (não por grupo — ver
 * `sentOrQueuedFilePath`) em `{ciclo}/segments/`, que acumula os emails
 * SELECIONADOS por CADA invocação `--group` bem-sucedida (independente de já
 * ter sido importado no Brevo). Toda invocação, automaticamente (sem flag —
 * #3227, decisão do editor: "sem flag manual, mais seguro contra
 * esquecimento"):
 *   1. LÊ o arquivo (se existir) e exclui do universo quem já está lá, ANTES
 *      de `buildSegmentArtifact` (`loadSentOrQueuedEmails` + `excludeSentOrQueued`).
 *   2. Após escrita bem-sucedida (não-dry-run), ACRESCENTA os emails
 *      recém-selecionados (`appendSentOrQueuedEmails`).
 * CICLO-WIDE por design (não por-grupo): rodar `engajados` e depois
 * `ramp-warm` no mesmo ciclo também deduplica entre os dois — um contato
 * pode aparecer em ambos os predicados (ex: sai de `ramp-warm` após o 1º
 * envio) e a mesma pessoa não deveria ser re-selecionada só porque o GRUPO
 * mudou. `--dry-run` só LÊ (pra refletir no preview), nunca ESCREVE (mesma
 * convenção do resto do script: dry-run não muta estado).
 *
 * #4765 — POR QUE `sent-or-queued.json` sozinho não bastava (achado, não
 * fechado ao vivo): o guard acima é robusto CONTRA re-seleção dentro do
 * PRÓPRIO fluxo `--group`, mas `appendSentOrQueuedEmails` faz um
 * read-modify-write (lê o JSON inteiro, funde em memória, `writeFileSync` de
 * volta) SEM lock nem escrita atômica (diferente de
 * `appendGroupListsRegistry` em `clarice-import-waves.ts`, que já usa
 * `writeFileAtomic`, `scripts/lib/atomic-write.ts`). Duas invocações deste
 * script sobre o MESMO ciclo próximas no tempo (`data/` é uma junction
 * compartilhada por todas as sessões/worktrees na mesma máquina, ver
 * CLAUDE.md) sofrem um lost-update clássico: se a invocação B lê o arquivo
 * ANTES da invocação A escrever, o write de A (que já leu uma versão mais
 * antiga) sobrescreve o de B sem os emails que B tinha acabado de acrescentar
 * — e nenhuma das duas erra ou avisa, o arquivo só fica menor do que devia.
 * Hipótese plausível pro caso real (52 de 1.963 sem rastro), não confirmada
 * ao vivo — nada nos logs disponíveis prova concorrência no momento exato.
 * Corrigir isso (lock de arquivo, não só escrita atômica — atomicidade
 * sozinha evita arquivo CORROMPIDO, não a perda de update concorrente) é
 * escopo maior que este fix e não bloqueia o guard de recência automático
 * abaixo, que é a mitigação primária pedida pela issue: ele não depende de
 * `sent-or-queued.json` estar correto — lê `last_sent_at` direto do store,
 * que o sync da Brevo grava independente de qual mecanismo local rastreou a
 * seleção.
 */

import { allRows } from "./lib/sqlite-rows.ts";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import Papa from "papaparse";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { openClariceDb, DEFAULT_DB_PATH, isDerivedStale } from "./lib/clarice-db.ts";
import {
  NAMED_GROUPS,
  isNamedGroupKey,
  excludeCommittedToQueuedCampaigns,
  resolveCohortArg,
  buildWaterfallSelection,
  validateWaterfallTiers,
  assertRecencySelectionMonotonic,
  buildDailySendQueue,
  isDailyQueueEligible,
  type NamedGroupKey,
  type NamedGroupContext,
  type StoreRow,
  type CommittedGuardScope,
  type WaterfallTierSpec,
  type WaterfallTierStat,
  type RecencyMonotonicityViolation,
} from "./lib/clarice-segment.ts";
import { readNovosCutoff } from "./lib/clarice-novos-cutoff.ts";
import {
  clariceSegmentsDir,
  cycleSendMonthStartIso,
  ensureDir,
  requireCycleArg,
  sendMonthStartIso,
} from "./lib/clarice-paths.ts";
import { getArg, getStringArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { fetchCommittedCampaignListIds, fetchQueuedCampaignListIds, warnIfCampaignQuotaLow, refreshCampaignQuotaStateFromKv, exitAfterCampaignQuotaKvFlush } from "./lib/brevo-client.ts"; // #6458, #12862
import { parseHoldArg, applyHolds, type HoldSegmentName } from "./lib/clarice-hold.ts";
import {
  resolveNotSentCutoff,
  resolveRecencyCutoffWithDefault,
  excludeSentSince,
  type RecencyCutoffSource,
} from "./lib/clarice-recency.ts";
import { excludeAvulsaCooldown, brtDateOf, avulsaCooldownChangesNextDay } from "./lib/shared/clarice-avulsa.ts"; // #14339, #14403
import { firstName, hasCorruptedName } from "./lib/clarice-name.ts";
import {
  DAILY_QUEUE_SNAPSHOT_DIR,
  buildDailyQueueSnapshotGz,
  dailyQueueSnapshotFileName,
} from "./lib/clarice-daily-queue-snapshot.ts"; // #10479
import { maskForLog } from "./lib/shared/email-mask.ts";

loadProjectEnv();

export interface SegmentRow extends StoreRow {
  name: string | null;
}

export interface SegmentManifestEntry {
  key: string;
  file: string;
  desc: string;
  count: number;
}

/**
 * Grupos cuja ordem é governada por recência de cadastro (`ramp-warm`/
 * `novos` — 1º envio, `compareContactRecency` em cohorts.ts) — os únicos aos
 * quais `assertRecencySelectionMonotonic` (#5169) se aplica. `engajados`/
 * `reativacao` ordenam por engajamento (priority_points/last_sent_at), um
 * eixo diferente onde "mais novo" não é sequer o critério — checar
 * monotonicidade de recência ali produziria "violações" sem sentido.
 */
const RECENCY_ORDERED_GROUPS: ReadonlySet<NamedGroupKey> = new Set(["ramp-warm", "novos"]);

/**
 * Monta o CSV + manifest do grupo (puro: retorna os artefatos, não escreve).
 * `budget > 0` corta o TOPO da fila já filtrada+ordenada por `NAMED_GROUPS[group].segment`
 * (não uma fatia arbitrária — o corte acontece DEPOIS do sort).
 *
 * #5169: pros grupos de 1º envio (`ramp-warm`/`novos`), também computa
 * `recencyViolations` — `assertRecencySelectionMonotonic` sobre o MESMO
 * `ordered` que gerou `selected` (prefixo, `ordered.slice(0, budget)`) e o
 * restante (`ordered.slice(selected.length)`, sufixo — NÃO
 * `ordered.slice(budget)`: os dois só coincidem quando `budget > 0`; com
 * `budget` omitido/0 — o caso real do grupo `novos` sem `--budget`,
 * `clarice-novos-run.ts` — `selected` é o array INTEIRO e o restante correto
 * é `[]`, não `ordered.slice(0)`). Como os dois vêm de fatiar o mesmo array
 * já ordenado por `compareContactRecency`, isto é uma tautologia SOB
 * OPERAÇÃO CORRETA — nunca deveria disparar; existe como guard de
 * regressão (ex: se `def.segment` voltar a ordenar só por bucket de cohort
 * no futuro), não como filtro ativo aqui. `main()` decide se bloqueia a
 * escrita via `checkRecencyMonotonic` (mesmo padrão de `checkRoundSizeCap`).
 */
export function buildSegmentArtifact(
  rows: SegmentRow[],
  group: NamedGroupKey,
  budget: number,
  minScore = 0,
  ctx?: NamedGroupContext,
): { csv: string; manifestEntry: SegmentManifestEntry; selected: SegmentRow[]; recencyViolations: RecencyMonotonicityViolation[] } {
  const def = NAMED_GROUPS[group];
  const nameByEmail = new Map(rows.map((r) => [r.email, firstName(r.name)]));
  // #2973: "score" = alias do editor pra `priority_points` (NÃO o score/
  // OPEN_PROBABILITY legado morto em #2647). Corte ANTES do sort/budget do
  // predicado do grupo — quem não bate o piso nunca entra na ordenação.
  const scoped = minScore > 0 ? rows.filter((r) => (r.priority_points ?? 0) >= minScore) : rows;
  // `def.segment` filtra+ordena preservando a IDENTIDADE dos objetos de `rows`
  // (não clona) — o cast de volta pra SegmentRow[] é seguro porque cada
  // elemento retornado É um dos objetos de `rows` (que já são SegmentRow).
  // `ctx` (#4347): só o grupo `novos` precisa (sinceIso) — os outros 3 ignoram.
  const ordered = def.segment(scoped, ctx) as SegmentRow[];
  const selected = budget > 0 ? ordered.slice(0, budget) : ordered;
  const recencyViolations = RECENCY_ORDERED_GROUPS.has(group)
    ? assertRecencySelectionMonotonic(selected, ordered.slice(selected.length))
    : [];

  const csvRows = selected.map((r) => ({ email: r.email, NOME: nameByEmail.get(r.email) ?? "" }));
  const file = `${group}.csv`;
  const csv = Papa.unparse({ fields: ["email", "NOME"], data: csvRows });
  const manifestEntry: SegmentManifestEntry = { key: group, file, desc: def.label, count: selected.length };

  return { csv, manifestEntry, selected, recencyViolations };
}

/**
 * Snapshot de `priority_points` do MOMENTO em que a onda foi montada (#4763).
 * `priority_points` só existe TRANSIENTE na query SQL de `main()` — todo sync
 * diário recomputa a coluna do zero (last-write-wins, `recomputeDerived`,
 * clarice-db.ts), sem histórico. O valor de HOJE para um contato já inclui o
 * engajamento de HOJE, então usá-lo pra reconstruir "em que faixa essa pessoa
 * estava quando a onda saiu" é circular — sem este snapshot, "esta coorte
 * abriu diferente daquela?" é uma pergunta estruturalmente impossível de
 * responder depois (não só pra esta onda — pra TODA onda futura).
 *
 * Pura — recebe exatamente os `selected` que `main()` vai escrever no CSV de
 * transporte, então os dois arquivos sempre descrevem o MESMO conjunto de
 * contatos. Arquivo SEPARADO de `{group}.csv`: a Brevo lê só esse no import
 * (`clarice-import-waves.ts`) e não deve ganhar coluna que ela não espera.
 */
export function buildPrioritySnapshotCsv(selected: SegmentRow[]): string {
  const rows = selected.map((r) => ({
    email: r.email,
    priority_points: r.priority_points ?? 0,
    cohort: r.cohort ?? "",
    priority_optin: r.priority_optin ? 1 : 0,
  }));
  return Papa.unparse({
    fields: ["email", "priority_points", "cohort", "priority_optin"],
    data: rows,
  });
}

// ---------------------------------------------------------------------------
// Teto de tamanho da rodada (#4347, D13) — grupo `novos` apenas
// ---------------------------------------------------------------------------
//
// A skill `/diaria-clarice-novos` roda ~4×/semana SEM gate humano (D6) — o
// teto abaixo é o substituto direto do gate: trava contra `--since` errado,
// rebuild que zerou `sends_count`, ou backlog inesperado que faria a rodada
// disparar pra um volume muito maior que o esperado (~100/rodada). Só o
// grupo `novos` é sujeito a ESTE teto de tamanho — os outros 3 grupos
// nomeados (engajados/reativação/ramp-warm) são tipicamente operados
// manualmente pelo editor, que é o gate PRA ESTE risco específico (volume
// inesperado). RESSALVA (#5169): `ramp-warm` também roda desassistido, via
// `Diaria-Clarice-Envio` (task diária, `--group ramp-warm`, sem revisão
// humana) — não tem risco de volume inesperado (a task já limita por
// `proposeNextVolume`, `clarice-envio-policy.ts`), mas TEM o guard de
// monotonicidade de recência (`--force` §(b) acima), que se aplica
// exatamente porque `ramp-warm` NÃO tem editor presente pra ser o gate.

export const NOVOS_ROUND_SIZE_CAP = 500;

/**
/**
 * Pura/testável: veredito do teto D13. Desde #5922 item 6 o chamador principal
 * (`main()`, grupo `novos`) NÃO aborta mais quando `ok:false` sem `--force` —
 * auto-fatiou (topo do cap, resto pra próxima rodada). A função continua
 * existindo porque o contrato é útil pros demais callers/testes e pro caso
 * `--force` (que envia tudo); `ok:false` hoje significa "havia excesso e o
 * operador pediu --force... impossível" — force retorna ok:true. Mantida como
 * fonte da MENSAGEM canônica de excesso de teto.
 */
export function checkRoundSizeCap(
  selectedCount: number,
  cap: number,
  force: boolean,
): { ok: true } | { ok: false; message: string } {
  if (force || selectedCount <= cap) return { ok: true };
  return {
    ok: false,
    message:
      `❌ grupo 'novos' selecionou ${selectedCount} contato(s) — acima do teto de ${cap} (D13, #4347). ` +
      `Isso substitui o gate humano que a skill não tem (D6): provável --since errado, rebuild que zerou ` +
      `sends_count, ou backlog inesperado. Confira antes de prosseguir.`,
  };
}

// ---------------------------------------------------------------------------
// Guard de monotonicidade de recência (#5169) — grupos ramp-warm/novos
// ---------------------------------------------------------------------------

export interface RecencyMonotonicCheckResult {
  ok: boolean;
  /** `true` quando havia violação(ões) mas `--force` destravou mesmo assim — nunca `true` junto de `ok:false`. */
  forced: boolean;
  /** Quantidade de violações encontradas (0 quando não havia nenhuma). */
  violationCount: number;
  /** Presente quando `ok:false` (bloqueia) OU `forced:true` (aviso) — ausente quando `ok:true && !forced`. */
  message?: string;
}

/**
 * Pura/testável (mesmo padrão de `checkRoundSizeCap` acima): decide se
 * `recencyViolations` (`assertRecencySelectionMonotonic`, clarice-segment.ts)
 * bloqueia a escrita.
 *
 * Extraída como função própria (review da PR #5174) pra ser testável
 * isoladamente — o caminho end-to-end (`def.segment` → `ordered` →
 * `assertRecencySelectionMonotonic`) é, por design, uma tautologia sob
 * operação correta (nunca produz violação de verdade), então testar só
 * essa camada não travaria a DECISÃO (bloquear sem `--force`, destravar
 * com) contra uma regressão futura nesta função em si.
 *
 * Sem violações → `ok:true, forced:false`, sempre, independente de `force`.
 * Com violações e `force:false` → `ok:false` (bloqueia). Com violações e
 * `force:true` → `ok:true, forced:true` — destrava, mas `forced:true` é o
 * sinal pro caller LOGAR um aviso (não silenciar) e registrar
 * `violationCount` no summary (achado do review: `--force` não pode apagar
 * o rastro de uma violação real só porque o editor decidiu prosseguir —
 * mesmo raciocínio que já motiva `guard_scope` sempre presente no summary,
 * "este guard já falhou em silêncio uma vez").
 */
export function checkRecencyMonotonic(
  violations: RecencyMonotonicityViolation[],
  force: boolean,
): RecencyMonotonicCheckResult {
  if (violations.length === 0) return { ok: true, forced: false, violationCount: 0 };
  const [first] = violations;
  const message =
    `${violations.length} contato(s) mais antigo(s) entraram na onda enquanto contato(s) mais novo(s), ` +
    `ainda elegível(is), ficaram de fora. Exemplo: ${first.selectedEmail} ` +
    `(cohort ${first.selectedCohort ?? "?"}, cadastro ${first.selectedCreated ?? "desconhecido"}) entrou na ` +
    `frente de ${first.excludedEmail} (cohort ${first.excludedCohort ?? "?"}, cadastro ${first.excludedCreated ?? "desconhecido"}), ` +
    `que deveria ter entrado primeiro.`;
  if (force) return { ok: true, forced: true, violationCount: violations.length, message };
  return { ok: false, forced: false, violationCount: violations.length, message };
}

// ---------------------------------------------------------------------------
// Sinalização de nome corrompido (#5214 item 1) — WARN, nunca bloqueia
// ---------------------------------------------------------------------------

export interface CorruptedNameCheckResult {
  /** Quantos contatos DESTA seleção têm `name` com U+FFFD. 0 quando nenhum. */
  count: number;
  /** E-mails afetados NESTA onda (nunca a lista completa do store — só quem está sendo enviado agora). */
  emails: string[];
  /** Presente só quando `count > 0` — a mensagem pronta pra logar. */
  message?: string;
}

/** Acima disto, a mensagem de warning omite a lista de e-mails (só o count) — mesmo espírito de "baixo volume" da issue #5214. */
export const CORRUPTED_NAME_EMAIL_LIST_CAP = 10;

/**
 * Pura/testável (mesmo padrão de `checkRoundSizeCap`/`checkRecencyMonotonic`
 * acima) — mas diferente dos dois, NUNCA bloqueia: é sinalização, não guard.
 * Achado ao vivo em #5184 item 3: 22 contatos no store têm `name` com U+FFFD
 * (encoding upstream corrompido). #5200 já sanitiza o byte inválido antes do
 * CSV (perder o acento é preferível a perder o contato inteiro do envio),
 * mas o NOME que chega no e-mail continua degradado (ex: "Gonalo" em vez de
 * "Gonçalo") — corrigir a grafia é ação manual do editor (#5214 item 2, fora
 * do escopo desta função). Roda sobre `selected` (o universo que de fato vai
 * pro CSV desta onda), não o store inteiro — ver `scripts/check-corrupted-names.ts`
 * pra visibilidade store-wide.
 */
export function checkCorruptedNames(selected: SegmentRow[]): CorruptedNameCheckResult {
  const affected = selected.filter((r) => hasCorruptedName(r.name));
  if (affected.length === 0) return { count: 0, emails: [] };
  const emails = affected.map((r) => r.email);
  const listed =
    emails.length <= CORRUPTED_NAME_EMAIL_LIST_CAP
      ? emails.join(", ")
      : `${emails.length} e-mails (lista omitida — acima de ${CORRUPTED_NAME_EMAIL_LIST_CAP})`;
  const message =
    `⚠️  ${affected.length} contato(s) desta onda têm nome corrompido (U+FFFD — encoding upstream, #5214): ${listed}. ` +
    `O nome chega degradado no e-mail assim mesmo (ex: "Gonalo" em vez de "Gonçalo") — considere corrigir ` +
    `manualmente antes de enviar (contatar a pessoa ou consultar stripe_ids, #5214 item 2). Não bloqueia o envio.`;
  return { count: affected.length, emails, message };
}

// ---------------------------------------------------------------------------
// Guard anti-duplo-envio POR CICLO (#3227) — sent-or-queued.json
// ---------------------------------------------------------------------------
//
// Arquivo ÚNICO por ciclo (irmão dos `{group}.csv`/`{group}-manifest.json`,
// mesmo diretório `clariceSegmentsDir(cycle)`), CICLO-WIDE: qualquer grupo
// nomeado que já selecionou um email neste ciclo aparece aqui, não importa
// QUAL grupo — ver docstring do topo do arquivo pro raciocínio completo.

export interface SentOrQueuedHistoryEntry {
  // string (não NamedGroupKey) desde #4979: o modo `--tiers` grava aqui o
  // `--key` do plano de tiers (slug livre, não um dos 4 NAMED_GROUPS) — o
  // guard cycle-wide (ver docstring do topo do arquivo) é CICLO-WIDE por
  // design e precisa enxergar os dois modos igualmente. NamedGroupKey
  // continua sendo um subtipo válido de string, então nenhum call site do
  // modo --group precisa mudar.
  group: string;
  /** Quantidade de emails NOVOS adicionados por esta entrada (não cumulativo).
   *  #8038: NEGATIVO quando `group === "unblock-orphans"` — nesse caso é
   *  quantos emails foram REMOVIDOS (desbloqueados), não adicionados; ver
   *  `unblockOrphanedSentOrQueuedEmails`. Qualquer soma futura de `count`
   *  precisa considerar o sinal. */
  count: number;
  /** ISO timestamp da invocação que gravou esta entrada. */
  at: string;
}

export interface SentOrQueuedFile {
  cycle: string;
  /** Emails normalizados (trim + lowercase), únicos, ordem alfabética (determinístico). */
  emails: string[];
  /** Uma entrada por invocação bem-sucedida (não-dry-run) que gravou artefato. */
  history: SentOrQueuedHistoryEntry[];
}

/** Caminho do arquivo de tracking cycle-wide (`{ciclo}/segments/sent-or-queued.json`). */
export function sentOrQueuedFilePath(segmentsDir: string): string {
  return resolve(segmentsDir, "sent-or-queued.json");
}

/**
 * #14139: `sent-or-queued.json` PRESENTE mas ilegível, com JSON inválido ou
 * shape inesperado. Fail-closed: o guard anti-duplo-envio nunca vira "nada
 * rastreado" por causa de um arquivo estragado (truncado por gravação
 * interrompida, cópia em conflito do Drive) — tratar como vazio reselecionaria
 * quem já foi escolhido no ciclo, e reescrever a partir de `[]` apagaria o
 * histórico de vez.
 */
export class SentOrQueuedCorruptError extends Error {
  readonly file: string;
  constructor(file: string, detail: string) {
    super(
      `❌ sent-or-queued.json ilegível (#14139): ${file} — ${detail}. ` +
        "Abortando sem selecionar ninguém e sem reescrever o arquivo: tratá-lo como vazio reselecionaria " +
        "contatos já escolhidos neste ciclo (envio duplo). O que fazer: restaure o arquivo a partir de uma " +
        "versão anterior (histórico de versões do Google Drive, ou cópia de conflito íntegra no mesmo diretório) " +
        "e rode de novo. Não apague o arquivo — ausência significa 'nada rastreado' e libera a reseleção.",
    );
    this.name = "SentOrQueuedCorruptError";
    this.file = file;
  }
}

/**
 * Lê e valida `sent-or-queued.json` de `segmentsDir`. Arquivo AUSENTE → `null`
 * (1ª invocação do ciclo, legítimo). Arquivo PRESENTE mas ilegível, JSON
 * inválido, ou shape inesperado (não-objeto, `emails` não é array de strings,
 * `history` presente e não-array de objetos) → lança `SentOrQueuedCorruptError`
 * (#14139, fail-closed). `history` ausente vira `[]`. Só LEITURA.
 */
export function readSentOrQueuedFile(segmentsDir: string): SentOrQueuedFile | null {
  const file = sentOrQueuedFilePath(segmentsDir);
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    throw new SentOrQueuedCorruptError(file, `leitura falhou (${(e as Error).message})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new SentOrQueuedCorruptError(file, `JSON inválido (${(e as Error).message})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SentOrQueuedCorruptError(file, "conteúdo não é um objeto JSON");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.emails) || !obj.emails.every((e) => typeof e === "string")) {
    throw new SentOrQueuedCorruptError(file, "campo 'emails' ausente ou não é uma lista de strings");
  }
  let history: SentOrQueuedHistoryEntry[] = [];
  if (obj.history !== undefined) {
    if (
      !Array.isArray(obj.history) ||
      !obj.history.every((h) => h !== null && typeof h === "object" && !Array.isArray(h))
    ) {
      throw new SentOrQueuedCorruptError(file, "campo 'history' não é uma lista de objetos");
    }
    history = obj.history as SentOrQueuedHistoryEntry[];
  }
  return {
    cycle: typeof obj.cycle === "string" ? obj.cycle : "",
    emails: obj.emails as string[],
    history,
  };
}

/**
 * Lê `sent-or-queued.json` de `segmentsDir` e devolve o Set de emails já
 * rastreados (normalizados trim+lowercase, mesmo padrão de
 * `collectPriorCycleEmails`/`excludeAlreadySentEmails` em
 * `clarice-build-edition-sends.ts`). Arquivo ausente → Set vazio (nada
 * rastreado ainda). Arquivo presente e corrompido → LANÇA
 * `SentOrQueuedCorruptError` (#14139: antes caía num Set vazio em silêncio e o
 * build reselecionava quem já tinha sido escolhido). Só LEITURA — seguro
 * chamar mesmo em `--dry-run` (não cria o diretório nem o arquivo).
 */
export function loadSentOrQueuedEmails(segmentsDir: string): Set<string> {
  const data = readSentOrQueuedFile(segmentsDir);
  if (!data) return new Set();
  return new Set(data.emails.map((e) => e.trim().toLowerCase()));
}

/**
 * Filtra `rows` removendo quem já está em `sentOrQueued` (comparação
 * normalizada trim+lowercase). Preserva a ordem relativa dos remanescentes.
 * Pura — mesmo padrão de `excludeAlreadySentEmails`.
 */
export function excludeSentOrQueued<T extends { email: string }>(
  rows: T[],
  sentOrQueued: ReadonlySet<string>,
): T[] {
  if (sentOrQueued.size === 0) return rows;
  return rows.filter((r) => !sentOrQueued.has(r.email.trim().toLowerCase()));
}

/**
 * Acrescenta `newEmails` ao `sent-or-queued.json` de `segmentsDir` (união com
 * o que já existe — nunca remove), registra uma entrada de `history`, e
 * escreve de volta. Cria `segmentsDir` se faltar (mesmo padrão de
 * `ensureDir` usado pelo resto do script). Chamar SOMENTE após escrita
 * bem-sucedida (não-dry-run) — `main()` é responsável por não chamar esta
 * função em `--dry-run`.
 */
export function appendSentOrQueuedEmails(
  segmentsDir: string,
  cycle: string,
  group: string,
  newEmails: string[],
): void {
  ensureDir(segmentsDir);
  const file = sentOrQueuedFilePath(segmentsDir);
  // #14139: arquivo corrompido LANÇA antes de qualquer escrita — recomeçar de
  // `[]` apagava o histórico do ciclo e cegava o guard pelo resto do ciclo.
  const existing = readSentOrQueuedFile(segmentsDir);
  const existingEmails = existing?.emails ?? [];
  const history = existing?.history ?? [];
  const emailSet = new Set(existingEmails.map((e) => e.trim().toLowerCase()));
  const normalizedNew = newEmails.map((e) => e.trim().toLowerCase());
  for (const e of normalizedNew) emailSet.add(e);

  const merged: SentOrQueuedFile = {
    cycle,
    emails: [...emailSet].sort(),
    history: [...history, { group, count: normalizedNew.length, at: new Date().toISOString() }],
  };
  // #14139: tmp + rename — gravação interrompida não deixa JSON truncado.
  writeFileAtomic(file, JSON.stringify(merged, null, 2));
}

// ---------------------------------------------------------------------------
// #8038 — desbloqueio de seleções órfãs em sent-or-queued.json
//
// `sent-or-queued.json` acumula emails SELECIONADOS por qualquer `--group`
// bem-sucedido, "independente de já ter sido importado no Brevo" (ver
// docstring do #3227/#4765 acima). Achado ao vivo (ciclo 2608-09, #8038):
// isso vira exclusão PERMANENTE se a seleção original nunca virou uma onda
// de fato agendada/enviada (build abandonado, superseded pela fila unificada
// `daily` do #7406, ou o read-modify-write sem lock do #4765 perdendo o
// rastro) — o contato some de toda seleção futura sem nunca ter recebido.
//
// `findOrphanedSentOrQueuedEmails` é a detecção pura: um email rastreado em
// `sent-or-queued.json` que não aparece em NENHUM CSV de onda atualmente no
// diretório do ciclo (`daily.csv`/`novos.csv`/`engajados.csv`/`ramp-
// warm.csv`/`d{N}-*.csv` — todo artefato de seleção vivo) é candidato a
// órfão: se estivesse numa onda real (passada ou futura), apareceria em
// algum desses arquivos, porque são eles que alimentam o import pro Brevo.
// ---------------------------------------------------------------------------

/**
 * Pura: emails em `sentOrQueued` que não aparecem em `currentlyReferenced`
 * (união de todos os CSVs de onda vivos do ciclo). Candidatos a órfão —
 * seleção antiga cujo artefato original foi sobrescrito/nunca importado.
 * Comparação normalizada trim+lowercase, mesmo padrão de
 * `excludeSentOrQueued`.
 */
export function findOrphanedSentOrQueuedEmails(
  sentOrQueued: ReadonlySet<string>,
  currentlyReferenced: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const email of sentOrQueued) {
    if (!currentlyReferenced.has(email.trim().toLowerCase())) out.push(email);
  }
  return out.sort();
}

/**
 * Remove `orphanEmails` de `sent-or-queued.json` (o inverso de
 * `appendSentOrQueuedEmails`) — devolve a contagem REALMENTE removida
 * (`orphanEmails` que não estavam no arquivo não contam). Registra uma
 * entrada de `history` com `group: "unblock-orphans"` pra manter rastreável
 * quando/por que o desbloqueio aconteceu. Read-modify-write sem lock (mesmo
 * padrão — e mesmo risco de lost-update do #4765 — de
 * `appendSentOrQueuedEmails`; a gravação em si é atômica desde o #14139);
 * chamar fora de uma janela em que outro build do mesmo ciclo possa estar
 * rodando concorrentemente.
 */
export function unblockOrphanedSentOrQueuedEmails(
  segmentsDir: string,
  cycle: string,
  orphanEmails: string[],
  /** #9761: rótulo do `history` — `rollback-{onda}` separa rollback de import de limpeza de órfão. */
  label = "unblock-orphans",
): number {
  const file = sentOrQueuedFilePath(segmentsDir);
  // #14139: ausente → 0; corrompido LANÇA (antes devolvia 0 em silêncio, e o
  // chamador reportava "nada a liberar" sobre um guard estragado).
  const existing = readSentOrQueuedFile(segmentsDir);
  if (!existing) return 0;
  const existingEmails = existing.emails;
  const history = existing.history;
  const toRemove = new Set(orphanEmails.map((e) => e.trim().toLowerCase()));
  const kept = existingEmails.filter((e) => !toRemove.has(e.trim().toLowerCase()));
  const removedCount = existingEmails.length - kept.length;
  if (removedCount === 0) return 0;

  const merged: SentOrQueuedFile = {
    cycle,
    emails: kept.sort(),
    history: [...history, { group: label, count: -removedCount, at: new Date().toISOString() }],
  };
  writeFileAtomic(file, JSON.stringify(merged, null, 2)); // #14139
  return removedCount;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (refuseDryRunValue(argv, "clarice-build-segment")) { process.exitCode = 2; return; } // #17711
  const cycle = requireCycleArg(argv);
  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;

  // #4979/#7406: --group, --tiers e --daily são MUTUAMENTE EXCLUSIVOS —
  // exatamente um dos três modos por invocação. `groupArg` fica "" (getArg,
  // mesmo padrão de sempre) quando ausente; `tiersPathArg` fica undefined
  // (getStringArg); `dailyArg` é um boolean puro (hasFlag).
  //
  // #7406: `--daily` substitui a escolha entre `--group engajados`/
  // `--group ramp-warm` por UMA fila só, ordenada por score
  // (`buildDailySendQueue`, clarice-segment.ts) — decisão do editor
  // (04/09/2026): "não faz mais sentido ter grupos diferentes... a gente
  // pode trabalhar tudo só a partir do score." Não é uma 4ª opção de escolha
  // editorial — é o modo que `clarice-envio-run.ts` passa a chamar sozinho,
  // substituindo o par de tasks (19:00 ramp-warm + 20:15 engajados, #6945 —
  // a 2ª nunca deveria ter existido, ver #7406).
  const groupArg = getArg(argv, "group");
  const dailyArg = hasFlag(argv, "daily");
  let tiersPathArg: string | undefined;
  try {
    tiersPathArg = getStringArg(argv, "tiers", { example: "plano.json" });
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }
  const modesPassed = [Boolean(groupArg), Boolean(tiersPathArg), dailyArg].filter(Boolean).length;
  if (modesPassed > 1) {
    console.error("❌ --group, --tiers e --daily são mutuamente exclusivos — escolha um modo por invocação (#4979/#7406).");
    process.exit(1);
  }
  if (modesPassed === 0) {
    console.error(
      `❌ é obrigatório passar --group (um dos grupos nomeados: ${Object.keys(NAMED_GROUPS).join(", ")}) ` +
        `OU --tiers <arquivo.json> (composição multi-tier, #4979) OU --daily (fila única por score, #7406). ` +
        `Ex: --group engajados.`,
    );
    process.exit(1);
  }
  if (dailyArg && (getArg(argv, "cohort") || getArg(argv, "min-score") || getArg(argv, "score") || getArg(argv, "guard-scope") || getArg(argv, "since"))) {
    console.error(
      "❌ --cohort/--min-score/--score/--guard-scope/--since não são suportados com --daily — a fila única decide elegibilidade+ordem+guard por contato, não por flag (#7406).",
    );
    process.exit(1);
  }
  if (groupArg && !isNamedGroupKey(groupArg)) {
    console.error(
      `❌ --group inválido — um dos grupos nomeados: ${Object.keys(NAMED_GROUPS).join(", ")}. Ex: --group engajados.`,
    );
    process.exit(1);
  }
  // `group` é null no modo --tiers — todo uso abaixo trata os dois modos.
  const group: NamedGroupKey | null = groupArg ? (groupArg as NamedGroupKey) : null;

  // #4979: --cohort/--min-score/--score presumem UM predicado só — no modo
  // --tiers cada tier já declara seu próprio `cohort`/`score`, então misturar
  // os dois seria ambíguo (qual predicado vale?). Checagem de PRESENÇA aqui
  // (getArg nunca lança) — a validação de FORMA de --cohort roda mais abaixo,
  // igual antes, só que agora condicionada a `!tiersPathArg`.
  if (tiersPathArg && (getArg(argv, "cohort") || getArg(argv, "min-score") || getArg(argv, "score"))) {
    console.error(
      "❌ --cohort/--min-score/--score não são suportados com --tiers — declare 'cohort'/'score' DENTRO de cada tier do plano.",
    );
    process.exit(1);
  }

  // #4979: plano de tiers — lido, parseado e validado cedo (falha antes de
  // qualquer query no store), mesmo padrão de --cohort/--hold abaixo.
  let tierSpecs: WaterfallTierSpec[] = [];
  let tiersKey: string | null = null;
  let tiersDesc = "";
  let tiersGuardScope: CommittedGuardScope = "committed";
  let exactBudget = false;
  if (tiersPathArg) {
    let keyArg: string | undefined;
    try {
      keyArg = getStringArg(argv, "key", { example: "d12-especial" });
    } catch (e) {
      console.error(`❌ ${(e as Error).message}`);
      process.exit(1);
    }
    if (!keyArg) {
      console.error(
        "❌ --tiers requer --key <slug> — identifica o artefato de saída (equivalente ao nome do grupo nos NAMED_GROUPS).",
      );
      process.exit(1);
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(keyArg)) {
      console.error(`❌ --key "${keyArg}" inválido — use minúsculas/dígitos/hífen (ex: "d12-especial").`);
      process.exit(1);
    }
    tiersKey = keyArg;

    let rawTiersFile: unknown;
    try {
      rawTiersFile = JSON.parse(readFileSync(resolve(tiersPathArg), "utf8"));
    } catch (e) {
      console.error(`❌ falha ao ler/parsear --tiers "${tiersPathArg}": ${(e as Error).message}`);
      process.exit(1);
    }
    try {
      tierSpecs = validateWaterfallTiers((rawTiersFile as { tiers?: unknown } | null)?.tiers);
    } catch (e) {
      console.error(`❌ ${(e as Error).message}`);
      process.exit(1);
    }

    let guardScopeRaw: string | undefined;
    let descArg: string | undefined;
    try {
      guardScopeRaw = getStringArg(argv, "guard-scope", { example: "committed" });
      descArg = getStringArg(argv, "desc", { example: "Onda especial" });
    } catch (e) {
      console.error(`❌ ${(e as Error).message}`);
      process.exit(1);
    }
    if (guardScopeRaw !== undefined && guardScopeRaw !== "committed" && guardScopeRaw !== "queued") {
      console.error(`❌ --guard-scope inválido: "${guardScopeRaw}" — use "committed" ou "queued".`);
      process.exit(1);
    }
    tiersGuardScope = (guardScopeRaw as CommittedGuardScope | undefined) ?? "committed";
    tiersDesc = descArg ?? `Waterfall multi-tier (${tiersKey})`;
    exactBudget = hasFlag(argv, "exact-budget");
  }

  // #4347: `novos` exige --since YYYY-MM-DD (janela do laço Stripe→MV→envio).
  // Validação de FORMA aqui (semântica de data delegada ao Date.parse dentro
  // de isNovos/segmentNovos, via ctx.sinceIso) — os outros 3 grupos (e o modo
  // --tiers) ignoram.
  let ctx: NamedGroupContext | undefined;
  const forceCap = hasFlag(argv, "force");
  if (group === "novos") {
    const sinceArg = getArg(argv, "since");
    if (!sinceArg || !/^\d{4}-\d{2}-\d{2}$/.test(sinceArg) || Number.isNaN(Date.parse(sinceArg))) {
      console.error(`❌ --group novos requer --since YYYY-MM-DD (ex: --since 2026-07-01). Recebido: "${sinceArg}".`);
      process.exit(1);
    }
    ctx = { sinceIso: sinceArg };
  } else if (group === "ramp-warm") {
    // #5410: cutoff SEMPRE lido do mesmo state que `novos` grava
    // (`clarice-novos-run.ts`, logo após resolver `since` no Passo 1 — antes
    // do semáforo) — nunca um `--since` explícito aqui, pra não reabrir a
    // divergência entre os dois lados que motivou a issue. Ausente (base sem
    // nenhuma rodada de `novos` ainda) → `null`, `isRampWarm` não exclui por
    // recência (comportamento pré-#5410).
    const cutoff = readNovosCutoff(getArg(argv, "data-root") || undefined);
    ctx = { cutoffNovosIso: cutoff?.cutoffIso ?? null };
  }
  // #7406: `--daily` precisa do MESMO cutoff que `ramp-warm` — a fila única
  // também particiona contra a janela `novos` do lado de 1º envio (o público
  // `novos` continua servido pelo pipeline `/diaria-clarice-novos` separado).
  const dailyCutoffNovosIso: string | null | undefined = dailyArg
    ? readNovosCutoff(getArg(argv, "data-root") || undefined)?.cutoffIso ?? null
    : undefined;

  // --budget é OPCIONAL (diferente de clarice-build-waves-store.ts, onde é
  // obrigatório): sem a flag, o grupo inteiro (já filtrado pelo predicado) é
  // escrito — o predicado JÁ é o corte de blast-radius (ex: `reativacao` só
  // pega quem nunca abriu, não a base inteira).
  const budgetArg = getArg(argv, "budget");
  let budget = 0;
  if (budgetArg) {
    const n = Number(budgetArg);
    if (!Number.isFinite(n) || n <= 0) {
      console.error("❌ --budget precisa ser um número > 0 (omita a flag pra não ter teto).");
      process.exit(1);
    }
    budget = n;
  }

  // #4979: --exact-budget SEM --budget não tem alvo pra comparar — sem esta
  // checagem, a flag simplesmente não fazia nada (achado do self-review),
  // silenciosamente diferente do "aborta se não fechar o número pedido" que
  // o nome promete.
  if (tiersPathArg && exactBudget && budget <= 0) {
    console.error("❌ --exact-budget requer --budget N (>0) — sem alvo pra comparar. Omita --exact-budget, ou passe --budget junto.");
    process.exit(1);
  }

  // #2973: --min-score / --score são ALIASES do mesmo corte (score := priority_points,
  // vocabulário do editor no dia a dia — não o score/OPEN_PROBABILITY legado morto em #2647).
  // --min-score vence se ambos forem passados.
  const minScoreArg = getArg(argv, "min-score") || getArg(argv, "score");
  let minScore = 0;
  if (minScoreArg) {
    const n = Number(minScoreArg);
    if (!Number.isFinite(n)) {
      console.error("❌ --min-score/--score precisa ser um número (omita a flag pra não ter piso).");
      process.exit(1);
    }
    minScore = n;
  }

  const dryRun = hasFlag(argv, "dry-run");

  // #4622: --cohort restringe o universo a uma safra mensal específica.
  // Resolvido ANTES do SELECT (falha cedo se o rótulo/forma não for
  // reconhecido — ver resolveCohortArg) e aplicado como WHERE, mesma mecânica
  // de --cohort em clarice-build-waves-store.ts (#2817).
  let cohort: string | null = null;
  try {
    const cohortArg = getStringArg(argv, "cohort", { example: "junho" });
    cohort = cohortArg ? resolveCohortArg(cohortArg) : null;
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }

  // #4719/#4765: --not-sent-within/--not-sent-since — cutoff de recência
  // resolvido cedo (mesmo padrão do --cohort acima), aplicado depois do
  // SELECT (precisa de last_sent_at, que só existe pós-carga). Desde #4765
  // este filtro NUNCA fica desligado: sem flag explícita, cai no default
  // automático (início do mês de ENVIO do ciclo) — ver docstring do topo do
  // arquivo e `resolveRecencyCutoffWithDefault` (clarice-recency.ts).
  let notSentCutoff = "";
  let recencyCutoffSource: RecencyCutoffSource = "auto";
  // #7234 — içado pra fora do try porque o log do filtro (bem abaixo) precisa
  // dizer QUAL das duas origens produziu o cutoff automático.
  let sendDateArg: string | undefined;
  try {
    const explicitCutoff = resolveNotSentCutoff(
      getStringArg(argv, "not-sent-within", { example: "30d" }),
      getStringArg(argv, "not-sent-since", { example: "2026-08-01" }),
      new Date(),
    );
    // #7234: o default automático deriva da DATA DE ENVIO quando ela é
    // conhecida (`--send-date`, passado pelos orquestradores diários), não do
    // ciclo. O ciclo é resolvido pela data de EXECUÇÃO e o envio é agendado
    // pro dia seguinte, então na virada do mês os dois discordam por um dia —
    // justamente o do 1º envio do mês, o único que deveria RESETAR a fila.
    // Sem `--send-date` (invocação manual avulsa), mantém o default histórico
    // pelo ciclo. Flag explícita (`--not-sent-since`/`--not-sent-within`)
    // continua vencendo os dois.
    sendDateArg = getStringArg(argv, "send-date", { example: "2026-09-01" }) ?? undefined;
    const autoCutoff = sendDateArg ? sendMonthStartIso(sendDateArg) : cycleSendMonthStartIso(cycle);
    const resolved = resolveRecencyCutoffWithDefault(explicitCutoff, autoCutoff);
    notSentCutoff = resolved.cutoffIso;
    recencyCutoffSource = resolved.source;
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }

  const db = openClariceDb(dbPath);

  // #4205: 'engajados' é o único grupo nomeado que filtra por priority_points
  // (`isEngajados`, clarice-segment.ts) — o único, portanto, exposto ao
  // incidente do #4205 (sync que atualiza opens_count sem recomputeDerived
  // alcançar o fim, deixando priority_points pra trás). 'reativacao'/
  // 'ramp-warm' não dependem de priority_points, então não precisam do guard.
  // Defesa em profundidade: mesmo com o (1) implementado (clarice-sync-brevo.ts
  // sempre chama recomputeDerived ao final), um run interrompido por
  // rate-limit/Ctrl+C ANTES do recompute final — ou um caminho futuro que
  // bypasse recomputeDerived — recria o problema silenciosamente. Abortar aqui
  // troca "onda menor sem aviso" por uma instrução clara de como destravar.
  // #4979: o modo --tiers também fica exposto ao #4205 sempre que algum tier
  // filtra por `score: "positive"` (mesmo eixo de priority_points que
  // 'engajados' usa) — mesmo guard, gatilho generalizado. #7406: `--daily`
  // também é score-sensitive — a metade re-envio da fila única usa
  // exatamente `isEngajados` (priority_points>0) por baixo.
  const scoreSensitive = tiersPathArg
    ? tierSpecs.some((t) => t.score === "positive")
    : dailyArg
      ? true
      : group === "engajados";
  if (scoreSensitive && isDerivedStale(db)) {
    db.close();
    console.error(
      "❌ store defasado (#4205): existem contatos com engajamento Brevo mais " +
        "recente que o último recompute de priority_points — a seleção " +
        "sairia menor do que deveria, silenciosamente. Rode " +
        "`npx tsx scripts/clarice-build-db.ts` (ou `clarice-sync-brevo.ts` até o " +
        "fim, sem interrupção) antes de montar esta onda.",
    );
    process.exit(1);
  }

  const rows = allRows<SegmentRow>(db
    .prepare(
      `SELECT email, name, tier, cohort, priority_points, priority_optin, send_eligible, ineligible_reason,
              sends_count, opens_count, last_sent_at, mv_bucket, brevo_list_ids, created, brevo_modified_at
         FROM clarice_users${cohort ? " WHERE cohort = ?" : ""}`,
    ), ...(cohort ? [cohort] : []));
  db.close();

  if (cohort) {
    console.error(`🎯 filtro --cohort aplicado: cohort='${cohort}' (${rows.length} linha(s) no universo)`);
  }

  if (rows.length === 0) {
    console.error(
      cohort
        ? `❌ 0 contatos com cohort='${cohort}' — verifique se o store já foi rebuildado após o import da safra.`
        : "❌ store vazio — rode clarice-build-db.ts + clarice-sync-brevo.ts antes.",
    );
    process.exit(1);
  }

  // #3227: guard anti-duplo-envio POR CICLO — exclui do universo quem já foi
  // SELECIONADO por qualquer grupo nomeado (não só este `group`) neste mesmo
  // ciclo, ANTES do predicado/sort/budget de buildSegmentArtifact. Automático
  // (sem flag), inclusive em --dry-run (só LEITURA aqui — nunca escreve).
  // `--data-root` (#4207, generaliza `--segments-dir` do #4176): override de
  // teste do root usado por `clariceSegmentsDir` — sem a flag, resolve a raiz
  // fixa de produção via `CLARICE_BASE` (comportamento inalterado).
  const dataRootArg = getArg(argv, "data-root");
  const segDir = clariceSegmentsDir(cycle, dataRootArg || undefined);
  const sentOrQueued = loadSentOrQueuedEmails(segDir);
  const afterSentOrQueued = excludeSentOrQueued(rows, sentOrQueued);
  const alreadyTracked = rows.length - afterSentOrQueued.length;
  if (alreadyTracked > 0) {
    console.error(
      `🔒 dedup por ciclo (#3227): ${alreadyTracked} contato(s) já selecionado(s) por outra invocação de grupo nomeado neste ciclo — excluído(s) do universo.`,
    );
  }

  // #4719/#4765: filtro de recência — "recebeu de fato?" é uma pergunta
  // diferente de "foi selecionado neste ciclo?" (o guard acima). Roda SEMPRE
  // desde #4765 (nunca fica ausente). Ver scripts/lib/clarice-recency.ts pro
  // racional completo. ANTES do corte por --budget (senão o volume final sai
  // menor que o pedido).
  const afterRecency = excludeSentSince(afterSentOrQueued, notSentCutoff);
  const excludedByRecency = afterSentOrQueued.length - afterRecency.length;
  // #7234: o default automático tem DUAS origens possíveis agora, e o log
  // precisa dizer qual delas produziu o cutoff — um log que afirma "mês do
  // ciclo" enquanto o valor veio da data de envio é exatamente o tipo de
  // pista falsa que fez este bug sobreviver tanto tempo.
  const autoCutoffOrigem = sendDateArg
    ? `#7234 — início do mês da data de envio ${sendDateArg}`
    : "#4765 — início do mês de envio do ciclo";
  console.error(
    recencyCutoffSource === "explicit"
      ? `🔒 filtro de recência (#4719): ${excludedByRecency} contato(s) com last_sent_at >= ${notSentCutoff} excluído(s) do universo.`
      : `🔒 filtro de recência automático (${autoCutoffOrigem}): ${excludedByRecency} contato(s) com last_sent_at >= ${notSentCutoff} excluído(s) do universo.`,
  );

  // #14339: cooldown de campanha avulsa — o cutoff mensal acima não cobre a
  // avulsa de fim de mês (Black Friday 27-28/11 → onda de 01/12 passaria).
  // Roda com ou sem flag explícita de recência: é outro eixo (a avulsa não é
  // onda de ciclo nenhum), não um default que a flag sobrescreve.
  const avulsaRefDate = sendDateArg ?? brtDateOf(new Date());
  if (!sendDateArg) {
    // #14403: sem --send-date a referência é hoje, não o dia em que a onda sai.
    const viraAmanha = avulsaCooldownChangesNextDay(avulsaRefDate);
    if (viraAmanha.length > 0) {
      console.error(
        `⚠️ cooldown de campanha avulsa (#14403): sem --send-date, a referência é hoje (${avulsaRefDate}), ` +
          `e o cooldown de ${viraAmanha.map((id) => `#${id}`).join(", ")} começa ou termina amanhã. ` +
          "Se a onda não sai hoje, passe --send-date YYYY-MM-DD com a data de envio.",
      );
    }
  }
  const avulsaCooldown = excludeAvulsaCooldown(afterRecency, avulsaRefDate);
  const afterAvulsa = avulsaCooldown.kept;
  if (avulsaCooldown.active.length > 0) {
    console.error(
      `🔒 cooldown de campanha avulsa (#14339, ref ${avulsaRefDate}): ${avulsaCooldown.excluded} contato(s) nas listas da avulsa excluído(s) — ` +
        avulsaCooldown.active.map((a) => `#${a.id} ${a.label} (${a.sentDate} + ${a.cooldownDays}d)`).join("; ") +
        ".",
    );
  }

  // #4347: guard de campanha comprometida (excludeCommittedToQueuedCampaigns, a
  // mesma checagem já usada por weekly-send-plan-audience.ts/
  // clarice-schedule-ramp.ts) — vale pros 4 grupos
  // nomeados, não só 'novos' (#4347 Etapa 2c). O ESCOPO, porém, depende do
  // grupo desde 260731 (`guardScope` em NAMED_GROUPS): 1º envio exclui
  // queued ∪ sent; RE-envio (engajados/reativacao) exclui só `queued`. Motivo
  // em `CommittedGuardScope` (clarice-segment.ts): incluir `sent` zerava esses
  // dois grupos por CONSTRUÇÃO — todo contato com `sends_count > 0` está em
  // alguma lista com campanha `sent`, então predicado e guard se anulavam.
  //
  // O que `sent` resolve nos grupos de 1º envio: o sync do Brevo é 1×/dia, então
  // `sends_count` fica até 24h defasado — `fetchSentCampaignListIds` é a fonte
  // AO VIVO que fecha esse furo. Em RE-envio esse furo não existe (já recebeu é
  // pré-requisito, não impedimento).
  //
  // Fail-safe (ambos os escopos): --dry-run PROSSEGUE com aviso se a consulta
  // falhar (ou sem a key); escrita real ABORTA — nunca escreve um grupo sem
  // essa checagem passar, senão duas rodadas próximas (a cadência de ~4×/semana
  // que a #4347 introduz) podem re-selecionar quem já está comprometido com uma
  // campanha AGENDADA — corrigir depois exigiria cancelar/recriar via
  // API/painel (#4935), não é gratuito.
  const apiKey = process.env.BREVO_CLARICE_API_KEY;
  // #4979: no modo --tiers o escopo vem de --guard-scope (default "committed"
  // — ver docstring do topo do arquivo); no modo --group, do NAMED_GROUPS
  // como sempre. #7406: no modo --daily não há UM escopo — cada linha usa o
  // seu (ver `buildDailySendQueue`), então os dois Sets são buscados aqui e
  // repassados inteiros; a exclusão em si acontece dentro de computeArtifact.
  const guardScope: CommittedGuardScope | null = tiersPathArg
    ? tiersGuardScope
    : dailyArg
      ? null
      : NAMED_GROUPS[group as NamedGroupKey].guardScope;
  // Nome neutro de propósito: o conteúdo é `queued` OU `queued ∪ sent` conforme
  // `guardScope` — chamá-lo de "committed" induziria a ler `sent` onde não há.
  let guardListIds: Set<string> = new Set();
  // #7406 — só populados em `--daily`; os dois SEMPRE juntos (a fila única
  // precisa dos dois eixos, nunca só um).
  let dailyQueuedListIds: Set<string> = new Set();
  let dailyCommittedListIds: Set<string> = new Set();
  if (apiKey) {
    // #6458 — aviso BEST-EFFORT, nunca bloqueante, logo antes da tentativa
    // real (mesmo padrão de `clarice-plan-wave.ts`): se a cota já estava
    // baixa por causa de outra sessão/task, o log ganha esse contexto ANTES
    // do 429 acontecer, sem mudar o comportamento fail-hard existente deste
    // caminho de escrita (que continua NUNCA chamando `assertCampaignQuotaHeadroom`
    // — ele é o beneficiário da reserva, não quem a respeita, ver
    // scripts/lib/brevo-rate-state.ts).
    await refreshCampaignQuotaStateFromKv(); // #12841: última observação de qualquer máquina
    warnIfCampaignQuotaLow();
    try {
      if (dailyArg) {
        // Sequencial (não Promise.all) — mesma disciplina de não paralelizar
        // chamadas à API da Brevo que o resto do arquivo já segue (rate limit).
        dailyQueuedListIds = await fetchQueuedCampaignListIds(apiKey);
        dailyCommittedListIds = await fetchCommittedCampaignListIds(apiKey);
        if (dailyQueuedListIds.size > 0 || dailyCommittedListIds.size > 0) {
          console.error(
            `🔒 guard por contato (#7406): ${dailyQueuedListIds.size} lista(s) queued, ` +
              `${dailyCommittedListIds.size} lista(s) queued∪sent — cada linha usa o Set certo pro seu histórico de envio.`,
          );
        }
      } else {
        // #7413 review: `guardScope` só é `null` no ramo `dailyArg` acima —
        // este `if` explícito devolve a garantia de compile-time do switch
        // abaixo (sem ele, o `as CommittedGuardScope` cast escondia um
        // `guardScope === null` indevido até o runtime, caindo no `default`
        // — dano limitado, mas o comentário do switch promete mais do que
        // o cast garantia).
        if (guardScope === null) {
          throw new Error("guardScope nulo fora do modo --daily — bug de programação, nunca deveria acontecer.");
        }
        // `switch` + exhaustividade (em vez de ternário): um escopo novo
        // adicionado a `CommittedGuardScope` quebra o TYPECHECK aqui, em vez de
        // cair silenciosamente no ramo `committed` — que é a forma exata do bug
        // que esta função corrige.
        switch (guardScope) {
          case "queued":
            guardListIds = await fetchQueuedCampaignListIds(apiKey);
            break;
          case "committed":
            guardListIds = await fetchCommittedCampaignListIds(apiKey);
            break;
          default: {
            const jamais: never = guardScope;
            throw new Error(`guardScope não tratado: ${String(jamais)}`);
          }
        }
        if (guardListIds.size > 0) {
          console.error(
            guardScope === "queued"
              ? `🔒 guard queued (grupo de re-envio): ${guardListIds.size} lista(s) Brevo com campanha AGENDADA serão excluídas.`
              : `🔒 guard queued/sent: ${guardListIds.size} lista(s) Brevo comprometida(s) (campanha agendada ou já disparada) serão excluídas.`,
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`⚠️  Não foi possível consultar campanhas agendadas/disparadas na Brevo: ${msg}`);
      if (!dryRun) {
        console.error("❌ escrita real requer a checagem de campanhas agendadas/disparadas bem-sucedida — evita envio duplicado. Abortando (use --dry-run pra inspecionar sem essa checagem).");
        // #12862: daqui em diante as saídas esperam o PUT da cota ao KV.
        return exitAfterCampaignQuotaKvFlush(1);
      }
    }
  } else if (!dryRun) {
    console.error(
      "❌ BREVO_CLARICE_API_KEY não definida — necessária pra checar campanhas agendadas/disparadas antes de escrever (--dry-run funciona sem ela).",
    );
    return exitAfterCampaignQuotaKvFlush(1);
  }
  // #7406: `--daily` NÃO aplica um guard único aqui — `universe` é só o
  // pós-recência, e a exclusão por contato acontece dentro de
  // `buildDailySendQueue` (computeArtifact abaixo). Nos outros 2 modos,
  // comportamento inalterado.
  const universe = dailyArg ? afterAvulsa : excludeCommittedToQueuedCampaigns(afterAvulsa, guardListIds);
  const committedExcludedLegacy = dailyArg ? 0 : afterAvulsa.length - universe.length;
  if (committedExcludedLegacy > 0) {
    // A causa nomeada acompanha o escopo: em RE-envio nunca é "disparada".
    console.error(
      guardScope === "queued"
        ? `🔒 ${committedExcludedLegacy} contato(s) excluído(s) por já estarem comprometidos com campanha AGENDADA.`
        : `🔒 ${committedExcludedLegacy} contato(s) excluído(s) por já estarem comprometidos com campanha agendada/disparada.`,
    );
  }

  // #4542: reserva de segmento — retira do universo quem o editor está
  // segurando pra uma campanha própria (hoje `--hold juridico`). ANTES do
  // buildSegmentArtifact de propósito: segurar depois do corte de budget
  // encolheria a onda em vez de puxar os próximos da fila.
  let holds: HoldSegmentName[];
  try {
    holds = parseHoldArg(getStringArg(argv, "hold", { example: "juridico" }));
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    return exitAfterCampaignQuotaKvFlush(1);
  }
  const holdResult = applyHolds(universe, holds);

  // #4979: fonte ÚNICA pros dois modos — o `nameByEmail`/`Papa.unparse` do
  // modo --tiers espelha exatamente o que `buildSegmentArtifact` já faz pro
  // modo --group (mesmas colunas de CSV, mesmo shape de manifest). `rows`
  // (não `inputRows`) porque o nome precisa vir do universo COMPLETO, mesmo
  // padrão de `buildSegmentArtifact`.
  function computeArtifact(
    inputRows: SegmentRow[],
    // #5922 item 6: override do teto do grupo — usado pelo auto-fatiamento do
    // D13 (grupo `novos` acima de NOVOS_ROUND_SIZE_CAP sem --force): refaz a
    // seleção com o teto do cap pra pegar o TOPO da ordem canônica em vez de
    // abortar. Undefined = usa o `budget` da invocação (comportamento original).
    budgetOverride?: number,
  ): {
    csv: string;
    manifestEntry: SegmentManifestEntry;
    selected: SegmentRow[];
    tierStats?: WaterfallTierStat[];
    // #5169: só o modo --group (buildSegmentArtifact) computa isto — o modo
    // --tiers usa uma seleção waterfall diferente, fora do escopo da issue
    // (que nomeia especificamente segmentRampWarm/firstSend.sort). Ausente
    // (não `[]`) no branch --tiers pra deixar explícito que não foi checado,
    // não que passou vazio. #7406: `--daily` TAMBÉM computa isto, mas só
    // sobre a fatia `priority_points=0` da fila (a única recência-ordenada —
    // a fatia >0 é ordenada por engajamento, onde "monotonicidade de
    // recência" não faz sentido, mesmo racional de RECENCY_ORDERED_GROUPS).
    recencyViolations?: RecencyMonotonicityViolation[];
    // #7406: só `--daily` preenche — tamanho da fila ANTES do corte de
    // `--budget` (depois de elegibilidade+guard), pra `main()` calcular
    // quantos o guard por contato excluiu (não confundir com o corte de
    // budget, que não é "excluído", é "próxima rodada pega o resto").
    dailyPreBudgetCount?: number;
    // #10479: só `--daily` preenche — a fila ORDENADA inteira (antes do corte
    // de `--budget`), gravada como snapshot pra verificar a ordem do #9824.
    dailyOrdered?: SegmentRow[];
  } {
    const effBudget = budgetOverride ?? budget;
    if (tiersPathArg) {
      const wf = buildWaterfallSelection(inputRows, tierSpecs, effBudget);
      const nameByEmail = new Map(rows.map((r) => [r.email, firstName(r.name)]));
      const csvRows = wf.selected.map((r) => ({ email: r.email, NOME: nameByEmail.get(r.email) ?? "" }));
      const file = `${tiersKey}.csv`;
      const csvOut = Papa.unparse({ fields: ["email", "NOME"], data: csvRows });
      return {
        csv: csvOut,
        manifestEntry: { key: tiersKey as string, file, desc: tiersDesc, count: wf.selected.length },
        selected: wf.selected,
        tierStats: wf.tierStats,
      };
    }
    if (dailyArg) {
      const ordered = buildDailySendQueue(
        inputRows,
        { queuedListIds: dailyQueuedListIds, committedListIds: dailyCommittedListIds },
        dailyCutoffNovosIso ?? null,
      );
      const selected = effBudget > 0 ? ordered.slice(0, effBudget) : ordered;
      // Só a fatia score=0 (ex-ramp-warm) é recência-ordenada — a fatia
      // score>0 (ex-engajados) é ordenada por priority_points, não por
      // `created`, então comparar monotonicidade de recência ali não tem
      // sentido (mesmo racional de RECENCY_ORDERED_GROUPS acima).
      const isScoreZero = (r: SegmentRow) => (r.priority_points ?? 0) === 0;
      const recencyViolations = assertRecencySelectionMonotonic(
        selected.filter(isScoreZero),
        ordered.slice(selected.length).filter(isScoreZero),
      );
      const nameByEmail = new Map(rows.map((r) => [r.email, firstName(r.name)]));
      const csvRows = selected.map((r) => ({ email: r.email, NOME: nameByEmail.get(r.email) ?? "" }));
      const file = "daily.csv";
      const csvOut = Papa.unparse({ fields: ["email", "NOME"], data: csvRows });
      return {
        csv: csvOut,
        manifestEntry: { key: "daily", file, desc: "Fila única do envio diário (#7406)", count: selected.length },
        selected,
        recencyViolations,
        dailyPreBudgetCount: ordered.length,
        dailyOrdered: ordered,
      };
    }
    return buildSegmentArtifact(inputRows, group as NamedGroupKey, effBudget, minScore, ctx);
  }

  // #5922: `let` (não const) — o auto-fatiamento do D13 (grupo `novos` acima
  // do teto, sem --force) substitui estas três pelo artefato fatiado.
  let { csv, manifestEntry, selected, tierStats, recencyViolations, dailyPreBudgetCount, dailyOrdered } =
    computeArtifact(holdResult.kept);

  // #4979/#7406: identificador único do artefato nos 3 modos — nome do
  // grupo no modo --group, --key no modo --tiers, "daily" fixo no modo
  // --daily (uma fila só, não há nome pra escolher). Içado pra ANTES do
  // guard de recência abaixo (que já precisa citar o artefato nas mensagens
  // de erro) — usado também pra nomear arquivos, a entrada em
  // sent-or-queued.json, e demais mensagens de log/erro.
  const artifactKey: string = group ?? tiersKey ?? "daily";

  // #7406: quantos passaram elegibilidade mas caíram no guard por contato
  // (não confundir com o corte de --budget, que fica pra próxima rodada, não
  // é "excluído"). Contra `holdResult.kept` — mesmo universo que computeArtifact
  // usou de fato pra esta invocação (não o `semReserva` mais abaixo).
  const dailyCommittedExcluded = dailyArg
    ? holdResult.kept.filter((r) => isDailyQueueEligible(r, dailyCutoffNovosIso ?? null)).length -
      (dailyPreBudgetCount ?? 0)
    : 0;
  if (dailyCommittedExcluded > 0) {
    console.error(`🔒 ${dailyCommittedExcluded} contato(s) excluído(s) pelo guard por contato (queued/committed conforme o histórico de envio de cada um, #7406).`);
  }

  // #5169: guard de monotonicidade de recência — só grupos `ramp-warm`/
  // `novos` (RECENCY_ORDERED_GROUPS, clarice-segment.ts) produzem
  // `recencyViolations`; ausente (--tiers) ou vazio (ordem correta) não
  // bloqueia. Checado ANTES de qualquer escrita, mesmo padrão de
  // `checkRoundSizeCap` acima — `--force` destrava (o editor já olhou e
  // decidiu prosseguir mesmo assim), mas NUNCA em silêncio: `forced:true`
  // ainda loga um aviso e o summary registra `recency_violations_forced`
  // (review da PR #5174 — `--force` não pode apagar o rastro de uma
  // violação real). Sob operação normal isto é uma tautologia matemática
  // (ver docstring de `buildSegmentArtifact`) — só dispara se uma regressão
  // futura reintroduzir ordenação só por bucket de cohort, inclusive na task
  // diária automatizada (`--group ramp-warm`, sem humano presente pra
  // passar `--force`) — é justamente aí que travar em vez de enviar fora de
  // ordem importa mais.
  const recencyCheck = checkRecencyMonotonic(recencyViolations ?? [], forceCap);
  if (!recencyCheck.ok) {
    console.error(
      `❌ grupo '${artifactKey}' violou a monotonicidade de recência (#5169): ${maskForLog(recencyCheck.message ?? "")} ` +
        `Sob operação normal isto nunca deveria acontecer — investigue antes de prosseguir. ` +
        `Use --force pra destravar depois de olhar.`,
    );
    return exitAfterCampaignQuotaKvFlush(1);
  }
  if (recencyCheck.forced) {
    console.error(
      `⚠️  grupo '${artifactKey}' violou a monotonicidade de recência (#5169), mas --force estava ativo — a escrita ` +
        `prosseguiu mesmo assim: ${maskForLog(recencyCheck.message ?? "")} Registrado em recency_violations_forced no summary.`,
    );
  }

  // #5214 item 1: sinalização (não-bloqueante) de nome corrompido — ver
  // docstring de checkCorruptedNames acima. Roda sempre (--group e --tiers),
  // ANTES da checagem de manifestEntry.count === 0 pra não perder o aviso
  // no caso raro de a onda selecionar contatos corrompidos mas encolher a
  // 0 por outro motivo depois (não acontece hoje, mas não custa a ordem).
  const corruptedNameCheck = checkCorruptedNames(selected);
  if (corruptedNameCheck.count > 0) {
    console.error(maskForLog(corruptedNameCheck.message ?? ""));
  }

  // #4979: mesma disciplina do one-off de referência — se o operador pediu
  // budget EXATO (`--exact-budget`) e o universo pós-guards não fechar esse
  // número, aborta SEM escrever nada em vez de encolher/expandir o pedido em
  // silêncio. Só se aplica ao modo --tiers (o modo --group nunca teve essa
  // semântica — `--budget` ali sempre foi TETO, comportamento inalterado).
  if (tiersPathArg && exactBudget && budget > 0 && manifestEntry.count !== budget) {
    console.error(
      `❌ waterfall não fechou ${budget} exato(s) (deu ${manifestEntry.count}) — abortando sem escrever ` +
        `(--exact-budget ativo). Universo mudou desde a última prévia (guards ao vivo/novos registros) — ` +
        `revisar composição com o editor, ou omitir --exact-budget pra aceitar um total menor.`,
    );
    return exitAfterCampaignQuotaKvFlush(1);
  }

  // O número que importa pro operador não é quantos contatos do segmento
  // existem no universo (a maioria nem seria selecionada), e sim quantos a
  // reserva TIROU DESTA seleção. Só o segundo responde "o que eu deixei de
  // mandar hoje". Calculado rodando a mesma seleção sem a reserva —
  // computeArtifact é puro (não escreve; a escrita é do main), então o
  // custo é uma passada em memória, e só quando há reserva ativa.
  let heldFromSelection = 0;
  if (holdResult.heldTotal > 0) {
    const semReserva = computeArtifact(universe);
    heldFromSelection = semReserva.manifestEntry.count - manifestEntry.count;
    console.error(
      `🔒 reserva (--hold ${holds.join(",")}): ${heldFromSelection} contato(s) a menos NESTA seleção ` +
        `(${manifestEntry.count} em vez de ${semReserva.manifestEntry.count}). ` +
        `${holdResult.heldTotal} do segmento retidos do universo.`,
    );
  }

  // #4347 D13: teto de tamanho da rodada — só o grupo 'novos' (substituto do
  // gate humano que a skill /diaria-clarice-novos não tem, D6). Checado ANTES
  // de qualquer escrita (CSV/manifest) e aplica-se identicamente com ou sem
  // --dry-run — dry-run já reflete o plano real.
  //
  // #5922 item 6 (pedido do editor: "clarice-novos deve rodar sempre"):
  // acima do teto SEM --force não aborta mais — AUTO-FATIA: envia o TOPO da
  // ordem canônica (recência real, #5169) até NOVOS_ROUND_SIZE_CAP e deixa o
  // resto pra próxima rodada, com `deferred_by_cap` no summary e nota no
  // relatório do orquestrador. Preserva a intenção original do teto (nunca
  // disparar volume inesperado de uma vez) sem a rodada inteira morrer.
  // Ressalva honesta registrada no relatório: o resto fatiado pode sair da
  // janela `novos` (o default de --since do delta é MAX(created)-2d), então
  // backlog > ~2 dias de cadastros não é coberto por "próxima rodada" sozinho.
  // `--force` continua destravando pro OUTRO lado: envia TUDO, inclusive
  // acima do cap, quando o editor olhou e decidiu.
  let deferredByCap = 0;
  if (group === "novos") {
    const overCap = manifestEntry.count - NOVOS_ROUND_SIZE_CAP;
    if (overCap > 0 && !forceCap) {
      const capped = computeArtifact(holdResult.kept, NOVOS_ROUND_SIZE_CAP);
      deferredByCap = overCap;
      console.error(
        `✂️  #5922 (D13 auto-fatiamento): grupo 'novos' selecionou ${manifestEntry.count} — acima do teto de ` +
          `${NOVOS_ROUND_SIZE_CAP}. Enviando o TOPO ${NOVOS_ROUND_SIZE_CAP} (ordem canônica de recência) e deixando ` +
          `${deferredByCap} pra próxima rodada; sem --force, a rodada NÃO aborta mais por isso.`,
      );
      csv = capped.csv;
      manifestEntry = capped.manifestEntry;
      selected = capped.selected;
    } else {
      const cap = checkRoundSizeCap(manifestEntry.count, NOVOS_ROUND_SIZE_CAP, forceCap);
      // Só resta falha aqui com --force ATIVO e count > cap impossível (force
      // retorna ok:true) — o ramo !ok é defensivo (mantém o contrato da
      // função pura visível); em operação normal nunca dispara.
      if (!cap.ok) {
        console.error(cap.message);
        return exitAfterCampaignQuotaKvFlush(1);
      }
    }
  }

  const summary = {
    cycle,
    mode: tiersPathArg ? "waterfall-tiers" : dailyArg ? "daily-queue" : "named-group",
    group: group ?? undefined,
    tiers_key: tiersPathArg ? tiersKey : undefined,
    tiers_path: tiersPathArg || undefined,
    label: tiersPathArg ? tiersDesc : dailyArg ? "Fila única do envio diário (#7406)" : NAMED_GROUPS[group as NamedGroupKey].label,
    source: tiersPathArg
      ? "waterfall multi-tier (#4979)"
      : dailyArg
        ? "fila única por score, guard por contato (#7406)"
        : "store-driven, grupo nomeado (#2885)",
    budget: budget || undefined,
    exact_budget: tiersPathArg && exactBudget ? true : undefined,
    min_score: !tiersPathArg && !dailyArg ? minScore || undefined : undefined,
    since: ctx?.sinceIso || undefined,
    // #5410: presente no grupo `ramp-warm` e no modo `--daily` (mesmo corte
    // do lado de 1º envio nos dois) — o cutoff que exclui a janela `novos`
    // desta seleção (auditoria; `null` = base ainda sem nenhuma rodada de
    // `novos`, comportamento pré-#5410).
    cutoff_novos: group === "ramp-warm" ? (ctx?.cutoffNovosIso ?? null) : dailyArg ? (dailyCutoffNovosIso ?? null) : undefined,
    // #4622: auditoria — undefined vira ausente no JSON (não escreve `null` ruidoso).
    cohort: cohort ?? undefined,
    universe_total: rows.length,
    // #5922 item 6 — auditoria do auto-fatiamento do D13: quantos ficaram de
    // fora desta rodada por exceder NOVOS_ROUND_SIZE_CAP (0/ausente = rodada
    // inteira ou dentro do teto). O CSV/manifest refletem SEMPRE o que vai
    // de fato subir pra Brevo (topo do teto), nunca a seleção cheia.
    deferred_by_cap: deferredByCap || undefined,
    already_sent_or_queued: alreadyTracked || undefined,
    // #4719/#4765: cutoff SEMPRE presente (nunca ausente desde #4765 — o
    // filtro nunca fica desligado) + a FONTE (explícito vs default automático)
    // + quantos ele excluiu — número que não aparece no resumo é número que
    // ninguém confere.
    not_sent_cutoff: notSentCutoff,
    recency_cutoff_source: recencyCutoffSource,
    excluded_by_recency: excludedByRecency || undefined,
    // #14339: presente só com avulsa em cooldown na data da onda — explica um
    // déficit da reconciliação (#5395) que de outro modo parece guard quebrado.
    avulsa_cooldown: avulsaCooldown.active.length > 0
      ? { ref_date: avulsaRefDate, campaigns: avulsaCooldown.active.map((a) => a.id), excluded: avulsaCooldown.excluded }
      : undefined,
    // Sempre presente nos modos --group/--tiers (não `|| undefined`): saber
    // QUAL escopo de guard rodou é o que permite auditar, meses depois, por
    // que um contato entrou ou não numa rodada — e este guard já falhou em
    // silêncio uma vez, zerando um grupo inteiro (ver `CommittedGuardScope`,
    // clarice-segment.ts). `--daily` não tem escopo único (por isso o
    // literal abaixo) — a auditoria por contato é `already_committed_brevo`.
    guard_scope: dailyArg ? "per-contact (#7406)" : guardScope,
    already_committed_brevo: dailyArg ? dailyCommittedExcluded || undefined : committedExcludedLegacy || undefined,
    // #4542: presente quando --hold foi PASSADA (independente de ter retido
    // alguem) — o operador precisa ver que a flag estava ativa mesmo com 0
    // retidos. Os campos held_* abaixo so aparecem quando algo casou.
    hold: holds.length > 0 ? holds.join(",") : undefined,
    /** Quantos a reserva tirou DESTA seleção — o "o que deixei de mandar hoje". */
    // NUNCA `|| undefined`: um 0 legitimo (budget recompos a onda com os
    // proximos da fila) sumiria do JSON e leria como campo quebrado, bem no
    // caso em que o operador mais precisa saber que a reserva nao mudou nada.
    held_from_selection: holdResult.heldTotal > 0 ? heldFromSelection : undefined,
    /** Quantos do segmento existem no universo (contexto, quase sempre maior). */
    held_in_universe: holdResult.heldTotal || undefined,
    held_by_segment: holdResult.heldTotal > 0 ? holdResult.heldBySegment : undefined,
    // #5169 (review da PR #5174): SÓ presente quando `--force` destravou uma
    // violação real de monotonicidade de recência — auditoria de que a
    // escrita prosseguiu fora de ordem por decisão explícita, não em
    // silêncio (mesma disciplina do `guard_scope` acima, "este guard já
    // falhou em silêncio uma vez").
    recency_violations_forced: recencyCheck.forced ? recencyCheck.violationCount : undefined,
    // #5214 item 1: quantos desta onda têm nome corrompido (U+FFFD) — nunca
    // bloqueia, só auditoria (mesmo espírito do `guard_scope` acima).
    corrupted_names: corruptedNameCheck.count || undefined,
    // #4979: por tier — só presente no modo --tiers, pra auditar "quanto cada
    // tier disponibilizou vs. quanto o waterfall de fato tomou" sem precisar
    // recalcular manualmente.
    tier_stats: tierStats,
    selected: manifestEntry.count,
  };

  if (manifestEntry.count === 0) {
    // #4347: 'novos' roda desassistido ~4×/semana — 0 cadastros novos desde
    // o --since é um resultado ROTINEIRO (dia calmo de signups), não um sinal
    // de bug como seria pros outros 3 grupos (engajados/reativacao/ramp-warm,
    // onde 0 quase sempre indica predicado errado ou store vazio). SKILL.md
    // documenta explicitamente "0 contatos → sai limpo, exit 0, não é erro" —
    // sem esse branch, a skill sem gate humano trataria um dia comum como halt.
    if (group === "novos") {
      console.error(`ℹ️  0 contato(s) no grupo 'novos' — rodada vazia (não é erro). Nada escrito.`);
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.error(
      `❌ 0 contato(s) selecionado(s) (${tiersPathArg ? `plano de tiers '${artifactKey}'` : `grupo '${artifactKey}'`}) — ` +
        `verifique o(s) predicado(s) (send_eligible/histórico/mv_bucket${tiersPathArg ? "/juridico/cohort/score dos tiers" : ""}) contra o store, ` +
        `se todo o universo elegível já foi selecionado por outra invocação deste ciclo ` +
        `(${alreadyTracked} excluído(s) via sent-or-queued.json)` +
        (cohort ? `, se a safra '${cohort}' (--cohort) tem contatos elegíveis pro predicado` : "") +
        `, ou se o filtro de recência (${recencyCutoffSource === "explicit" ? "--not-sent-within/--not-sent-since" : "automático — início do mês de envio, #4765"}: ${excludedByRecency} excluído(s)) zerou o universo` +
        (avulsaCooldown.excluded > 0 ? `, ou se o cooldown de campanha avulsa (#14339: ${avulsaCooldown.excluded} excluído(s)) zerou o universo` : "") +
        `. Nada escrito.`,
    );
    return exitAfterCampaignQuotaKvFlush(1);
  }

  if (!dryRun) {
    const dir = segDir;
    ensureDir(dir);
    writeFileSync(resolve(dir, manifestEntry.file), csv, "utf8");
    // #4763: snapshot de priority_points no MOMENTO da montagem — arquivo
    // SEPARADO do CSV de transporte (ver buildPrioritySnapshotCsv), mesmos
    // `selected` que foram pro CSV acima.
    writeFileSync(
      resolve(dir, `${artifactKey}-priority-snapshot.csv`),
      buildPrioritySnapshotCsv(selected),
      "utf8",
    );
    writeFileSync(
      resolve(dir, `${artifactKey}-manifest.json`),
      JSON.stringify([manifestEntry], null, 2),
      "utf8",
    );
    // #10479: fila COMPLETA de elegíveis desta onda (score + cadastro +
    // incluído/excluído), um arquivo por onda — `daily.csv` e o snapshot de
    // prioridade são sobrescritos a cada onda e só têm os incluídos. Insumo de
    // `scripts/clarice-verify-daily-queue-order.ts` (definição de feito do #9824).
    if (dailyOrdered) {
      const queueDir = resolve(dir, DAILY_QUEUE_SNAPSHOT_DIR);
      ensureDir(queueDir);
      const queueFile = resolve(queueDir, dailyQueueSnapshotFileName(new Date(), sendDateArg));
      writeFileSync(queueFile, buildDailyQueueSnapshotGz(dailyOrdered, selected.length));
      console.error(`🧾 fila completa (${dailyOrdered.length} elegível(is), ${selected.length} incluído(s)) em ${queueFile}`);
    }
    appendSentOrQueuedEmails(dir, cycle, artifactKey, selected.map((r) => r.email));
    console.error(`✅ ${manifestEntry.count} contato(s) de '${artifactKey}' em ${resolve(dir, manifestEntry.file)}`);
  } else {
    console.error(`ℹ️  dry-run — nada escrito. ${manifestEntry.count} contato(s) em '${artifactKey}'.`);
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(String((e as Error)?.stack || e));
    return exitAfterCampaignQuotaKvFlush(1); // #12862
  });
}
