#!/usr/bin/env node
/**
 * scripts/evaluate-brevo-diaria.ts (#4266, item 4/5 do plano da issue;
 * fórmula de saída e checagem de descadastro nativo reescritas no #4476;
 * threshold de supressão corrigido pra n>=3 + janela de maturação de 48h
 * implementada no self-review pós-merge da issue #4476; piso de promoção
 * revisado de n>=2 pra n>=3 na sessão 260804 — ver
 * `scripts/lib/shared/brevo-diaria-score.ts` pro racional completo do piso.
 * Separadamente, Passo 0 corrigido no #4630 (checa Beehiiv-já-ativo E
 * `userUnsubscription` genuína antes de tratar `emailBlacklisted` como
 * descadastro nativo) e no #4633 (HTTP 404 na propagação pra Beehiiv é falha
 * PERMANENTE, não retentada pra sempre) — o racional de #4630/#4633 vive nas
 * seções `### #4630`/`### #4633` mais abaixo, NESTE arquivo, não em
 * `brevo-diaria-score.ts`)
 *
 * Avaliação periódica dos contatos `in_brevo` do canal Brevo próprio do
 * editor: recomputa a TAXA de abertura (`computeBrevoDiariaOpenRate`,
 * `scripts/lib/shared/brevo-diaria-score.ts`) e aplica a decisão do editor
 * (issue #4476, item 1 — substitui a fórmula aditiva original do #4266):
 *
 *   sends_count>=3 E openRate>51% ESTRITO (INSTANTÂNEO) → promove pra
 *                  Beehiiv (lista confirmada) — threshold revisado de
 *                  `>=50%` pra `>51%` na decisão do editor, comentário
 *                  260805b da issue #4637 (ver `brevo-diaria-score.ts`)
 *   sends_count>=3 E openRate<=20% (só envios MADUROS, >=48h — ver "Passo
 *                  2b" abaixo) → suprime (para de receber, `emailBlacklisted:
 *                  true` na Brevo — NUNCA deletado, mesma semântica de
 *                  "suprimido, marcado como tal")
 *   caso contrário (inclusive piso de amostra não atingido) → mantém, só
 *                  atualiza contadores/taxa
 *
 * ## Apoiador ativo nunca é suprimido por engajamento (#16244)
 *
 * No Passo 2, `suppress` de apoiador ativo (`lib/apoiador-ativo.ts`) vira
 * `keep`; com o cache de apoios ausente/ilegível/velho, TODA supressão por
 * score vira `keep`. O Passo 0 (descadastro, bounce, reclamação) não muda.
 *
 * ## Regime SEMANAL (#11226) e frios do Kit (#11221)
 *
 * Com `brevo_diaria.semanal.enabled`, a decisão do Passo 2 sai de
 * `classifyBrevoDiariaSemanalAction` (contadores por semanal, a partir de
 * `semanal.desde`): clique em qualquer link ⇒ ida pro Kit na hora (quem está
 * `inactive` é ativado pelo form de sistema `kit.activateFormId`, consentimento
 * explícito); abertura > 51% em >= 3 semanais ⇒ promoção de sempre; supressão
 * só depois de 12 semanais seguidas sem sinal (quem abriu alguma vez) ou 4
 * (quem nunca deu sinal). Desligado ⇒ o score por taxa abaixo, inalterado.
 *
 * O score semanal só vale quando o modo EFETIVO da Brevo é semanal
 * (`resolveBrevoEffectiveMode`): na transição (#10533, `kit-sem-abertura:`
 * ainda `in_brevo`) a Brevo segue diária e o score por taxa de sempre vale.
 * Só conta como semanal a campanha de SEGUNDA (BRT) enviada a partir de
 * `desde` — e, pro grupo "terça" da divisão (#11286), a campanha de terça
 * cujo id é um `terca_campaign_id` registrado (#11420, nunca só o dia); o clique que leva pro Kit só conta em campanha enviada a partir de
 * `desde` (consentimento atual, nunca clique histórico).
 *
 * Supressão por score de um `kit-sem-abertura:` NÃO descadastra mais no Kit
 * (#11221 revisa o "sai das duas bases" do #10437):
 *  - com `kit.frio` plenamente ligado (`parseKitFrio().fullyOn`), a pessoa
 *    volta pro Kit com a tag `frio` (semanal de segunda) e sai da lista Brevo
 *    sem blacklist;
 *  - sem isso, sai SÓ da lista Brevo (sem blacklist: o Passo 0 leria o nosso
 *    blacklist como saída e descadastraria no Kit) e fica `active` no Kit com
 *    `envio-brevo` (fora da diária pelo segmento). O store grava
 *    `suppressed`/`kit_sem_abertura_aguardando_frio`, que o
 *    `restore-kit-sem-abertura-frio.ts` devolve com `frio` quando o frio for
 *    ligado. Nunca unsubscribe, nunca `frio` sem as flags.
 * Descadastro nativo, reclamação e bounce na Brevo seguem propagando como
 * antes (Passo 0).
 *
 * ## Passo 0: descadastro NATIVO (#4476 item 7) — checado ANTES de tudo
 *
 * Antes até da auto-confirmação, cada contato `in_brevo` tem seu estado
 * Brevo atual lido (`fetchBrevoContactState`). Se `emailBlacklisted` já é
 * `true` (a pessoa clicou no link de opt-out nativo do bloco de intro — ver
 * `data/snippets/brevo-diaria-pending-intro.md`), isso é uma 3ª saída
 * TERMINAL distinta de `suppressed` (que é decisão ALGORÍTMICA por
 * engajamento baixo) — `applyNativeUnsubscribe` marca o motivo
 * separadamente (`resolution_reason: "native_unsubscribe"`) e libera o slot
 * da fila IMEDIATAMENTE, sem esperar o piso de amostra da supressão
 * algorítmica (n>=3). O MESMO `GET /contacts/{email}` que confirma
 * `emailBlacklisted` já retorna `statistics` — reusado como fonte dos
 * contadores do passo 2 (score), então isto NÃO introduz uma 2ª chamada à
 * Brevo por contato; é estritamente um passo a mais de leitura do MESMO
 * corpo de resposta, feito mais cedo no loop.
 *
 * ### Propagação pra Beehiiv (#4538) — `unsubscribe:true`, não DELETE nem PATCH status
 *
 * Até o #4538, este passo só agia do lado Brevo (unlink da lista + marca o
 * store) — o registro Pending correspondente na Beehiiv nunca era tocado,
 * ficando reativável por engano (clique tardio no CTA de uma edição antiga,
 * ou qualquer ativação em massa futura dos Pending). A moldura original da
 * issue #4538 (PATCH pra unsubscribed) estava baseada num campo que não
 * existe — investigação confirmou (doc pública da API Beehiiv,
 * https://developers.beehiiv.com/api-reference/subscriptions/delete) que o
 * campo certo é `unsubscribe: true` no MESMO endpoint `PUT
 * .../subscriptions/by_email/{email}` que `sync-apoio-nivel-beehiiv.ts` já
 * usa com sucesso pra `custom_fields` — não existe campo `status` gravável
 * nesse endpoint. A doc também desaconselha DELETE explicitamente: "We
 * recommend unsubscribing when possible instead of deleting."
 *
 * `unsubscribeInBeehiiv` (PUT) + `verifyUnsubscribedInBeehiiv` (releitura,
 * exige `status==="inactive"` explícito) seguem a MESMA disciplina de
 * escrita+releitura de `applyApoioTagEntry` — a API
 * já provou (endpoint de `tags`) que aceita PUT com 2xx e ignora o campo em
 * silêncio. A combinação exata "`unsubscribe:true` contra um registro
 * Pending" nunca foi testada ao vivo antes desta unidade — a 1ª execução real
 * em produção (`--push`) É a validação, protegida pelo fail-safe: se a
 * releitura não confirmar `inactive`, o contato PERMANECE `in_brevo` no store
 * (nunca marcado `unsubscribed` sem confirmação) — como o descadastro NATIVO
 * já foi feito na Brevo (isso nunca é revertido, `emailBlacklisted` continua
 * `true` lá independente do que acontece aqui), a PRÓXIMA rodada detecta o
 * mesmo `emailBlacklisted:true` de novo e retenta a propagação sozinha, sem
 * precisar de nenhum estado extra persistido pra saber "isso ainda está
 * pendente" — a fonte da verdade do retry é a própria Brevo, não o store.
 *
 * ### #4630 — `emailBlacklisted` bruto NÃO é sinal suficiente de descadastro genuíno
 *
 * Achado ao vivo (260804, `paulo.teste@…`): `emailBlacklisted`
 * na Brevo pode vir de `adminUnsubscription` (bounce, ação admin-side) OU
 * `userUnsubscription` (clique real no link de opt-out) — a API mistura as
 * duas causas no mesmo booleano. O bug original tratava as duas igual, E
 * nunca checava se a pessoa já estava `active` na Beehiiv (assinante
 * CONFIRMADO de verdade) antes de propagar o unsubscribe — resultado: um
 * contato já confirmado teve sua assinatura revertida por causa de um
 * `adminUnsubscription` isolado. Corrigido em 2 frentes, checadas NESTA
 * ORDEM antes de qualquer decisão:
 *
 *   1. Status Beehiiv atual (`fetchBeehiivSubscriptionStatus`, mesmo helper
 *      do Passo 1) — se já `active`, trata como auto-confirmação
 *      (`applySelfConfirmed`), independente do `emailBlacklisted` bruto.
 *      NUNCA reverte um assinante já confirmado.
 *   2. Só se não-`active`: `statistics.unsubscriptions.userUnsubscription`
 *      (não vazio) é o sinal PRIMÁRIO de descadastro genuíno — não
 *      `emailBlacklisted` sozinho. `adminUnsubscription` isolado (sem
 *      `userUnsubscription`) NÃO dispara a propagação pra Beehiiv; o
 *      contato segue pra avaliação normal (Passo 1/2).
 *
 * O status Beehiiv buscado no passo 1 desta checagem é REUSADO pelo Passo 1
 * de auto-confirmação logo abaixo quando a decisão cai pra baixo (nunca um
 * 2º GET pro mesmo contato no mesmo run).
 *
 * ### #16421 — pedido de saída vence qualquer status
 *
 * `userUnsubscription` ou reclamação de spam (`statistics.complaints`) é a
 * pessoa pedindo pra sair. Desde a #11225 o Passo 1 ESCREVE no Kit, e o
 * status da Beehiiv é só arquivo (pode estar velho), então a ordem descrita
 * na #4630 acima não se aplica a esses dois sinais: o contato sai da fila pelo
 * caminho de saída da origem, sem consultar status e sem nenhuma escrita que
 * crie, ative ou confirme no Kit. A #4630 segue valendo pra bloqueio
 * administrativo e bounce.
 *
 * ### #16442 — kit-sem-abertura: o pedido vale mesmo anterior à movimentação
 *
 * Exceção: inscrição confirmada no Kit depois do pedido
 * (`lib/reinscricao-apos-saida.ts`). Sem data, a saída prevalece.
 *
 * ### #4633 — HTTP 404 na propagação pra Beehiiv é falha PERMANENTE
 *
 * Achado ao vivo (260804, `leitorficticio.rj@…`): quando não
 * existe (e nunca vai existir) um registro Beehiiv pro e-mail do contato, a
 * chamada de `unsubscribeInBeehiiv` retorna HTTP 404 — diferente de uma
 * falha transitória (5xx, timeout), que se resolve numa próxima tentativa.
 * Tratar os dois casos igual (fail-safe genérico: mantém `in_brevo`, retenta
 * pra sempre) prendia o contato indefinidamente, repetindo a mesma falha
 * toda rodada sem nunca liberar o slot. `unsubscribeInBeehiiv` agora anexa
 * `.status` ao `Error` lançado; o caller distingue 404 (marca `unsubscribed`
 * direto, `resolution_reason: "native_unsubscribe_beehiiv_404"`, sem
 * confirmação — não há o que confirmar) de qualquer outro erro (mantém o
 * fail-safe original: `in_brevo`, retentado na próxima rodada).
 *
 * ## Passo 1: auto-confirmação (fecha gap registrado na própria issue #4266)
 *
 * Em seguida, cada contato `in_brevo` tem seu status Beehiiv atual
 * reconferido (`GET .../subscriptions/by_email/{email}`). Se a pessoa
 * confirmou o double opt-in por conta própria nesse meio-tempo (`status:
 * "active"`), ela é promovida por auto-confirmação (`applySelfConfirmed`),
 * independente da taxa de abertura — a issue #4266 registrou esse cenário
 * como risco de duplicidade NÃO resolvido pelo desenho original ("quem
 * confirma o opt-in depois de já ter recebido via Brevo passa a estar nas
 * duas bases"); esta rotina fecha o gap na primeira oportunidade (próxima
 * avaliação), não deixando o duplo envio se perpetuar indefinidamente.
 *
 * Desde o #11225, a auto-confirmação de origem
 * Beehiiv escreve no Kit antes de sair da fila Brevo
 * (`promoteSelfConfirmedBeehiivToKit`): cria quem não existe, não toca quem
 * já está `active`, e deixa quem está não-active no Kit (#8728) seguir pra
 * avaliação normal (contador `beehiivSelfConfirmedAwaitingKit`).
 *
 * Falha ao ler o status Beehiiv neste passo (429, 5xx, rede) é AVISO desde
 * o #12543 (`beehiivStatusUnavailable`), fora de `failed` e do exit code: a
 * auto-confirmação fica pra próxima rodada e o contato segue pro Passo 2. O
 * passo ainda decide alguma coisa (2 auto-confirmações Beehiiv no
 * `.evaluate.log` do 300 até 09/11/2026), por isso a consulta ficou.
 *
 * ## Passo 2: score (taxa de abertura + piso de amostra, 2 variantes)
 *
 * `GET /v3/contacts/{email}` da Brevo retorna `statistics.messagesSent` e
 * `statistics.opened` — arrays com 1 entrada por (campanha × evento). Um
 * mesmo contato pode ter múltiplas entradas `opened` pra UMA campanha
 * (reabriu o mesmo email); `computeCountsFromBrevoStatistics` deduplica por
 * `campaignId` — a fórmula é "quantas campanhas abriu" / "quantas recebeu",
 * não "quantos eventos de abertura", mesmo espírito de `sends_count`/
 * `opens_count` da Clarice (contagem por envio, não por evento bruto).
 *
 * ## Passo 2b: janela de maturação de 48h (issue #4476, só pra SUPRESSÃO)
 *
 * Cada entrada de `statistics.messagesSent`/`opened` carrega timestamp
 * próprio (`eventTime`/`messageSentTime`/`date`/`time` — mesmos campos que
 * `scripts/lib/brevo-stats.ts::latestEventTime` já usa pra popular
 * `last_sent_at`/`last_open_at` no store da Clarice, confirmados AO VIVO como
 * preenchidos corretamente pra `messagesSent`/`opened`, ver memória de sessão
 * 260801 "Cliques do store Clarice: não é sync defasado" — só `clicked`
 * precisou do fallback aninhado em `links[]`, adicionado no #4429).
 * `computeMatureCountsFromBrevoStatistics` reusa esse mesmo parsing
 * (`eventTimestampMs`, exportado de `brevo-stats.ts` nesta correção) pra
 * filtrar `messagesSent` a só os envios com >=48h de idade (baseado no
 * timestamp do PRÓPRIO envio, não da abertura) — `opens_count` maduro conta
 * só aberturas cujo envio correspondente já é maduro. Entrada sem timestamp
 * parseável é tratada como IMATURA (fail-safe: mais seguro excluir da conta
 * de supressão um envio de idade desconhecida do que arriscar suprimir com
 * base em dado que pode não ter tido tempo de ser aberto ainda).
 *
 * `classifyBrevoDiariaAction` (`brevo-diaria-score.ts`) recebe os DOIS
 * conjuntos de contadores (`instant` — todos os envios, avalia promoção;
 * `mature` — só >=48h, avalia supressão) e nunca mistura um no lugar do
 * outro. O `open_rate`/`opens_count`/`sends_count` REPORTADOS e persistidos
 * no store continuam sendo os INSTANTÂNEOS — a janela de maturação é
 * invisível pro que o editor vê como "taxa atual", só afeta a decisão
 * interna de supressão.
 *
 * ## Duas vias de promoção em paralelo — clique OU score (#4476 item 2)
 *
 * Esta rotina é a via de SCORE. A via de CLIQUE (link de confirmação
 * personalizado, item 3 da issue) roda por fora, num Worker (ver
 * `workers/reativar/`), e ativa a subscription Beehiiv diretamente. As duas
 * vias não colidem no caso comum: o passo 1 (auto-confirmação) acima checa
 * o status REAL da Beehiiv antes de avaliar qualquer score — se o clique já
 * promoveu a pessoa (status `active`), o passo 1 já a marca
 * `promoted_beehiiv` por auto-confirmação e o `continue` pula a avaliação de
 * score inteiramente.
 *
 * **Ressalva (#4488 review, pr-test-analyzer)**: o passo 1 só reconhece
 * `active` como confirmado — não `validating` (estado transitório de alguns
 * segundos entre DELETE+CREATE e a confirmação final, ver
 * `PROMOTION_VERIFY_RETRY_DELAY_MS`). Existe uma janela estreita (poucos
 * segundos) em que, se as duas vias avaliarem o MESMO contato nesse
 * intervalo exato, ambas poderiam disparar DELETE+CREATE concorrentemente.
 * Ambas as implementações já são auto-suficientes (buscam o id atual via
 * GET antes de decidir o que deletar, nunca confiam num id armazenado — ver
 * `activateSubscription`), então o pior caso é
 * uma criação duplicada/redundante nessa janela estreita, não um crash — mas
 * não é literalmente "nunca colide". Risco aceito dado o volume baixo e a
 * janela curta; não verificado ao vivo.
 *
 * ## Promoção vai pro Kit
 *
 * Score escreve direto no Kit (`promoteKitSubscription`), com releitura
 * (`verifyPromotedToKit`). Sem `active` confirmado, o script LOGA um warning e
 * NÃO remove o contato da Brevo (mantém `in_brevo`) — fail-safe: mais vale
 * continuar entregando pelo canal que funciona. A mecânica antiga na Beehiiv
 * (DELETE + CREATE, #4476) saiu no #11225 e está no histórico do git.
 *
 * ## Falha por contato não aborta o run (#4398 review — silent-failure-hunter
 * + code-reviewer + pr-test-analyzer convergiram independentemente)
 *
 * Cada contato do loop principal roda dentro do seu próprio try/catch —
 * diferente de `sync-pending-to-brevo.ts` cujo padrão este módulo agora
 * espelha. Uma falha transitória de API (Brevo ou Beehiiv) num contato NUNCA
 * aborta o run inteiro: é contada em `failed`, logada, e o loop segue pro
 * próximo contato. `writeStore()` roda uma vez ao final, mas como o `store`
 * é acumulado em memória a cada sucesso e o loop nunca é abortado por uma
 * exceção não-tratada, todo progresso de contatos já processados no mesmo
 * run é persistido mesmo quando outro contato falha no meio. Falha (de
 * qualquer classe: checagem de estado Brevo, checagem de status Beehiiv,
 * promoção, supressão, ou verificação pós-escrita não confirmada) sempre
 * incrementa `failed` — nunca silenciosamente reportado como sucesso
 * (#738). Única exceção: status Beehiiv indisponível no Passo 1, que é
 * aviso (`beehiivStatusUnavailable`, #12543, ver Passo 1 acima). Falha no passo 0 (estado Brevo) faz o contato pular pra próxima
 * rodada inteiro (`continue` sem avaliar auto-confirmação/score com dado
 * incompleto) — mais seguro que decidir com informação parcial.
 *
 * ### Exit code de falha por contato — `PARTIAL_FAILURE_EXIT_CODE` (#8686)
 *
 * Até esta issue, `failed > 0`/`kitAutoConfirmSkipped > 0` faziam `main()`
 * sair com `exit(1)` — o MESMO código de um erro FATAL/inesperado
 * (`main().catch()`, exceção não tratada antes do `writeStore()`).
 * `brevo-diaria-run.ts` (Passo 1 de `--apply`) tratava qualquer `exit`
 * não-zero como "o passo não rodou, aborta a sequência inteira" — sem
 * diferenciar "escrita não confirmada em 4 de 73 contatos, store gravado
 * normalmente com os outros 69" de "o script nunca terminou de rodar".
 * Resultado ao vivo (edição 260922): 4 promoções não confirmadas
 * bastaram pra abortar os Passos 2-4 (pool Pending, rampa) e, na cadeia
 * de `brevo-diaria-stage5-dispatch.ts`, pra nunca criar o rascunho Brevo
 * da edição inteira (fail-soft virando fail-hard).
 *
 * `resolveEvaluateExitCode` (pura) decide o exit code deste caso a partir
 * do `RunEvaluationResult`: `PARTIAL_FAILURE_EXIT_CODE` (3), nunca `1`,
 * quando a avaliação RODOU até o fim (`writeStore()` já aconteceu, se
 * `--push`) mas teve falha/skip por contato — distinto de `exit(1)`
 * (fatal, nunca terminou) e de `exit(2)` (precondição/config ausente,
 * nunca começou a avaliar nenhum contato). `brevo-diaria-run.ts` trata
 * especificamente `PARTIAL_FAILURE_EXIT_CODE` como aviso não-fatal
 * (loga e CONTINUA os Passos 2-4, mesmo padrão fail-soft já usado pro
 * pool Kit inactive, #8192) — qualquer outro código não-zero continua
 * abortando a sequência inteira, porque nesses casos não há garantia de
 * que o store tenha sido escrito. A task agendada
 * `Diaria-Brevo-Diaria-Evaluate` roda, desde o #13981, este script dentro
 * do `brevo-diaria-run.ts --apply` (via `scripts/brevo-diaria-daily-apply.ts`),
 * onde o `3` vira aviso; o `brevo-diaria-daily-apply.ts` lê os avisos do
 * JSON final do `--apply` e sai `3` quando há algum, então a unit continua
 * ficando vermelha pro alarme de cron (nunca perde o sinal de "N
 * contato(s) precisam de atenção").
 *
 * ## Reconciliação de órfãos (#4579)
 *
 * Achado da issue: `contato.orfao2@…` estava vinculado à lista Brevo
 * (`listIds` incluindo o `list_id` deste canal) e recebendo envios, mas
 * **ausente de `contacts.json` inteiro** — nunca foi ingerido pelo store por
 * nenhum caminho (`sync-pending-to-brevo.ts` grava o store; um contato
 * adicionado à lista diretamente na Brevo, ou uma execução de sync
 * interrompida antes do `writeStore()`, nunca aparece aqui). Como `main()`
 * só avalia `store.contacts.filter(status === "in_brevo")`, um contato órfão
 * nunca é avaliado pra promoção/supressão e continua recebendo envios
 * indefinidamente sem que ninguém saiba que ele existe.
 *
 * `reconcileStoreWithBrevoList` fecha esse gap de OBSERVABILIDADE (não de
 * correção automática): busca `GET /contacts/lists/{id}/contacts` (Brevo,
 * fonte de verdade — mesmo endpoint/paginação de
 * `inject-poll-token-brevo.ts::iterateListContacts`) e diffa contra
 * `store.contacts` via `findOrphanContacts` (pura, testável com fixtures,
 * mesmo espírito de `checkContactCountReconciliation` em
 * `publish-daily-brevo.ts` #4532, mas do lado da avaliação/supressão, não do
 * envio — aquela função ABORTA o envio quando a enumeração diverge; esta
 * função nunca aborta nada, só REPORTA). Roda SEMPRE em `main()` — não atrás
 * de uma flag `--reconcile-only` — porque é uma leitura (nunca escreve) e
 * porque este script já roda diariamente via Task Scheduler
 * (`Diaria-Brevo-Diaria-Evaluate`, 05:30 BRT): rodar a cada invocação dá
 * observabilidade contínua de graça, sem precisar lembrar de agendar uma
 * chamada separada. Best-effort quando a chave Brevo está ausente (mesmo
 * fallback de dry-run sem key já documentado acima) e nunca aborta o run
 * principal se a chamada falhar (log de warning, segue pra avaliação normal).
 *
 * **Ação quando encontra órfãos: só loga/reporta, nunca modifica o store
 * sozinho.** A decisão de adicionar um órfão retroativamente ao store (com
 * que `sends_count`/status) versus removê-lo da lista Brevo é caso a caso —
 * o #4579 resolveu isso pro contato específico da issue (decisão do editor:
 * adicionar, é assinante ativo, sem motivo pra remover) mas essa resolução
 * não generaliza pra qualquer órfão futuro sem revisão humana.
 *
 * ## Reconciliação de seeds ausentes (#4982)
 *
 * `EDITOR_SEED_EMAILS` (`scripts/lib/editor-copy.ts`) são a sonda de
 * deliverability cross-provedor deste canal — hoje 2 endereços (reduzida de
 * 5 em 16/09/2026, decisão do editor), vinculados MANUALMENTE à lista Brevo
 * (nunca via CSV import; ver
 * `ensureEditorCopyRow` no mesmo módulo, que é o mecanismo pro fluxo Clarice,
 * não pro `brevo_diaria`). Ficarem **fora** do store por desenho é
 * INTENCIONAL — não é lacuna: são sinal técnico de onde a mensagem caiu
 * (Principal/Promoções/Spam por provedor), não assinantes reais, e
 * `findOrphanContacts` já os trata como "conhecidos" precisamente pra nunca
 * competir pelo cap de envio (`checkDailySendCap`, `publish-daily-brevo.ts`
 * #4631) nem passar pela avaliação de abertura (`runEvaluation` só itera
 * `status === "in_brevo"` do store — os seeds nunca entram ali).
 *
 * O que NÃO existia até esta issue: nenhuma checagem confirmava que os 5
 * ainda estavam de fato vinculados à lista — 2 já caíram sem detecção
 * (achado da issue). `findMissingSeedEmails` fecha esse gap simetricamente à
 * reconciliação de órfãos acima: mesmo `brevoListEmails` já buscado por
 * `fetchBrevoListEmails` (nenhuma chamada extra à Brevo), mas o diff roda no
 * sentido OPOSTO — em vez de "que e-mail da lista Brevo não está no store"
 * (órfão), pergunta "que seed esperado NÃO está na lista Brevo" (sonda
 * perdida). **Decisão do editor (briefing 260811b): alerta apenas** — mesma
 * disciplina de `reconcileStoreWithBrevoList` acima, nunca reingere o
 * contato na lista sozinho (reingestão automática exigiria uma escrita ao
 * vivo contra a Brevo fora do fluxo de CSV import já auditado; o editor
 * decide reingerir manualmente quando o alerta aparecer).
 *
 * ## Uso
 *
 *   npx tsx scripts/evaluate-brevo-diaria.ts           # dry-run (default)
 *   npx tsx scripts/evaluate-brevo-diaria.ts --push     # aplica promoções/supressões
 *
 * Como do PR #4398 (260731), `--push` ainda não foi rodado ao vivo pra vias
 * de score/supressão (guard de publicação, ver
 * `context/overnight-dispatch-rules.md` #1) — validado só via testes com
 * fetch mockado. Nota datada, não afirmação permanente: reler o histórico de
 * commits antes de assumir que isso ainda vale.
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { loadForgetGuard, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts"; // #16499
import { loadBeehiivConfig, beehiivApiBase } from "./lib/beehiiv-config.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { brevoGet, brevoPut } from "./lib/brevo-client.ts";
import { syncTransactionalUnsubs, transactionalUnsubDeps } from "./sync-brevo-transactional-unsubs-to-kit.ts";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitCancellationsFromStore, MAX_KIT_UNSUBSCRIBES_PER_RUN, capExceededMessage, parseMaxUnsubs, parseOnlyIds, selectExits, onlyIdsMessage, retidosMessage, retencaoStore, type RetencaoStore, type ReadKitActivations, type ReadKitCancellations, type RegistrarAmbiguo, type AmbiguidadeMotivo } from "./lib/reinscricao-apos-saida.ts"; // #16442
import { registrarEAvisarAmbiguo } from "./lib/reinscricao-ambigua-alarm.ts"; // #16998
import { eventTimestampMs, latestEventTime } from "./lib/brevo-stats.ts";
import {
  buildDuplicateWindowEntry,
  appendBrevoKitDuplicateWindowLog,
  type BrevoKitDuplicateWindowEntry,
} from "./lib/brevo-kit-duplicate-window.ts"; // #6705 — instrumentação/medição, não correção
import {
  computeBrevoDiariaOpenRate,
  classifyBrevoDiariaAction,
  classifyBrevoDiariaSemanalAction, // #11226
  BREVO_DIARIA_MATURATION_HOURS,
  type BrevoDiariaAction,
  type BrevoDiariaRateInput,
  type BrevoSemanalEvaluationInput,
} from "./lib/shared/brevo-diaria-score.ts";
import {
  buildSemanalEvaluationInput,
  countKitSemAberturaInBrevo,
  parseBrevoDiariaSemanal,
  resolveBrevoEffectiveMode,
} from "./lib/brevo-diaria-semanal.ts"; // #11226
import {
  avisoApoiosIndisponiveis,
  loadApoiadoresAtivos,
  motivoProtecaoApoio,
  type ProtecaoApoio,
} from "./lib/apoiador-ativo.ts"; // #16244
import { reconciliarAlarmeApoios } from "./lib/apoios-indisponiveis-alarm.ts"; // #16268
import { KIT_FRIO_TAG_NAME, kitFrioNotFullyOnReason, parseKitFrio, summarizeAwaitingFrioBacklog } from "./lib/kit-frio.ts"; // #11221, #11294
import { raiseKitFrioAlarm } from "./sync-kit-frio.ts"; // #11294 item 4
import {
  readStore,
  writeStore,
  applyEvaluation,
  applyEverOpened, // #11226
  applySelfConfirmed,
  applyNativeUnsubscribe,
  applyBrevoDiariaBounced,
  applyBotWindowSuppression,
  applyConvertedToKit, // #7382 — contato já ativo no Kit no momento da promoção pra Beehiiv
  markAwaitingKitConfirmation, // #8753
  findStaleAwaitingKitConfirmation, // #8753
  AWAITING_KIT_CONFIRMATION_STALE_DAYS, // #8753
  needsDoiResend, // #9835
  DOI_RESEND_INTERVAL_DAYS, // #9835
  markDoiResent, // #9835
  markDoiResendNoop, // #9979
  markDoiResendFailed, // #9986
  markDoiResendExhausted, // #9986 — 200 nos dois forms de DOI
  lastDoiResendAttemptAt, // #9979
  findContact, // #9835
  normalizeEmail,
  DEFAULT_STORE_PATH,
  type BrevoDiariaContact,
  type BrevoDiariaStore,
} from "./lib/brevo-diaria-store.ts";
import { BREVO_DIARIA_PROMOCAO_SCORE_UTM } from "./lib/shared/utm-registry.ts"; // #4530
import { ORIGIN_PREFIX } from "./lib/shared/brevo-diaria-origin.ts"; // #6699 — fonte única do prefixo `kit:`
import { KIT_ORIGEM_CADASTRO_FIELD_NAME, KIT_SCORE_PROMOTION_SIGNUP_MARKER, KIT_BEEHIIV_SYNC_SIGNUP_MARKER } from "./lib/shared/kit-signup-origin.ts"; // #6425 Parte B, #11225
import { buildAttributionFields, type BeehiivSubscriberRecord } from "./lib/kit-attribution.ts"; // #8060, #11225
import { REATIVAR_CONFIRMOU_VIA_FIELD_NAME } from "./lib/shared/reativar-confirmou-via.ts"; // #8438
import { EDITOR_SEED_EMAILS } from "./lib/editor-copy.ts";
import { createOrUpdateSubscriber, getSubscriberById, getKitSubscriberByEmail, unsubscribeKitSubscriber, listAllKitSubscribers, type KitSubscriberSummary } from "./lib/kit-subscribers.ts"; // #6339, #6340 item 4, #7382, #10437
import { BOT_SIGNUP_WINDOW, isBotWindowSignup, selectBotWindowQueueExits } from "./lib/kit-inactive-reativacao.ts"; // #16560
import { KitApiError } from "./lib/kit-client.ts"; // #9291
import { kitApiBase } from "./lib/kit-config.ts"; // #9835
import { vincularKitDoiForm, verificarDoiForm, mensagemDoiFormInvalido } from "./lib/shared/kit-doi.ts"; // #9835 — reenvio do DOI
import { findTagIdByName, untagSubscriber, listSubscriberTags, tagSubscriber, type KitTag } from "./lib/kit-broadcasts.ts"; // #10437, #11221
import { KIT_ENVIO_BREVO_TAG_NAME } from "./lib/kit-diaria-audience.ts"; // #10437
import { formatKitSemAberturaLogLine, DEFAULT_KIT_SEM_ABERTURA_LOG_PATH } from "./lib/kit-sem-abertura.ts"; // #10437
import { appendFileWithRetry } from "./lib/source-runs.ts"; // #10437
import { enumerateEditionDirs } from "./lib/find-current-edition.ts"; // #11420
import { readBrevoDiariaPublished } from "./publish-daily-brevo.ts"; // #11420

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface BrevoDiariaConfig {
  api_key_env: string;
  list_id: number | null;
}
interface PlatformConfig {
  onboarding?: { sender_email?: string };
  brevo_diaria?: BrevoDiariaConfig & { semanal?: unknown; sender_email?: string };
  /** #9835 — `kit.doiFormId`: designer form de DOI usado no reenvio.
   *  #9986 — `kit.doiResendFormId`: 2º designer form de DOI, usado só pra
   *  quem já respondeu 200 no `doiFormId` (ver `doiResendTargetForm`). */
  kit?: { doiFormId?: string; doiResendFormId?: string; activateFormId?: string; frio?: unknown; diaria_exclusion_segment?: unknown };
}

// ── contadores a partir da estatística de contato da Brevo (puro) ─────────

interface BrevoStatEvent {
  campaignId?: unknown;
}
export interface BrevoContactStatistics {
  messagesSent?: BrevoStatEvent[];
  opened?: BrevoStatEvent[];
  /** #11226 — clique em qualquer link (entrada por campanha, timestamp em `links[]`). */
  clicked?: BrevoStatEvent[];
  /** #4630 — `emailBlacklisted` sozinho mistura 2 causas bem diferentes:
   * clique real no link de opt-out (`userUnsubscription`) e qualquer ação
   * admin-side/bounce (`adminUnsubscription`). Só a 1ª é descadastro
   * GENUÍNO — a 2ª nunca deveria disparar a propagação de unsubscribe pra
   * Beehiiv (ver `hasUserUnsubscription`/Passo 0 de `runEvaluation`). */
  unsubscriptions?: {
    userUnsubscription?: unknown[];
    adminUnsubscription?: unknown[];
  };
  /** #5351 Parte B — distingue bounce de entrega genuíno (endereço
   * inválido/caixa cheia) de qualquer outra causa de `emailBlacklisted`
   * sem clique do usuário (ação admin-side/complaint na Brevo). */
  hardBounces?: BrevoStatEvent[];
  /** #10568 — reclamação de spam. Bloqueia o contato na Brevo
   * (`emailBlacklisted`) igual a um descadastro, e por isso entra na
   * datação do blacklist (`latestBlacklistEventTime`). */
  complaints?: BrevoStatEvent[];
}

/** Pura — `true` se existir >=1 evento de hard bounce
 * (`statistics.hardBounces`, #5351 Parte B). Campo ausente/malformado →
 * `false` (fail-safe, mesmo padrão de `hasUserUnsubscription`). */
export function hasHardBounce(statistics: BrevoContactStatistics | undefined): boolean {
  const arr = statistics?.hardBounces;
  return Array.isArray(arr) && arr.length > 0;
}

/** #10666 — Pura: `true` se existir >=1 reclamação de spam
 * (`statistics.complaints`). Campo ausente/malformado → `false` (fail-safe,
 * mesmo padrão de `hasHardBounce`). */
export function hasComplaint(statistics: BrevoContactStatistics | undefined): boolean {
  const arr = statistics?.complaints;
  return Array.isArray(arr) && arr.length > 0;
}

/** Motivo da saída `bounced` (sem clique de descadastro) de um contato `emailBlacklisted` na Brevo. */
export type NativeBounceReason = "native_complaint" | "native_bounce" | "native_admin_block";

/**
 * #10666 — Pura: motivo de um `emailBlacklisted` SEM `userUnsubscription`.
 * Reclamação de spam vem antes do hard bounce: é sinal de reputação e nunca
 * pode ser diluída em `native_admin_block`. `spamComplained` ausente (estado
 * montado antes do #10666) equivale a `false`.
 *
 * Precedência quando reclamação e hard bounce coexistem (decisão do #10701):
 * vence `native_complaint`. A ação é a mesma nos dois casos (o contato sai e
 * não volta), então a escolha só afeta a contagem. A taxa de reclamação tem
 * limiar bem mais baixo que a de bounce (spam ≥0,1% contra bounce duro
 * ≥2% em `lib/brevo-diaria-guardrail.ts`), e uma reclamação contada como bounce some de onde pesa mais.
 *
 * Consequências pra quem monitora:
 * - a taxa de reclamação deve ler `resolution_reason: "native_complaint"` no
 *   store; o contador `complainedNative` só aparece no log da rodada;
 * - registros gravados antes do #10666 continuam `native_admin_block`, sem
 *   migração (a reclamação deles não foi lida na época).
 */
export function nativeBounceReason(state: Pick<BrevoContactState, "hardBounced" | "spamComplained">): NativeBounceReason {
  if (state.spamComplained === true) return "native_complaint";
  if (state.hardBounced) return "native_bounce";
  return "native_admin_block";
}

/** #10666 — Pura: como `nativeBounceReason`, mas o descadastro por clique do usuário vence (caminho próprio, propaga). */
export function nativeBlacklistExitReason(
  state: Pick<BrevoContactState, "userUnsubscribed" | "hardBounced" | "spamComplained">,
): "native_unsubscribe" | NativeBounceReason {
  return state.userUnsubscribed ? "native_unsubscribe" : nativeBounceReason(state);
}

/** Pura — `true` só se existir >=1 evento de descadastro por INICIATIVA DO
 * USUÁRIO (`statistics.unsubscriptions.userUnsubscription`, não vazio).
 * `adminUnsubscription` isolado (bounce, ação admin-side na Brevo) NUNCA
 * torna isto `true` — é justamente a distinção que faltava no #4630. Campo
 * ausente/malformado → `false` (fail-safe: sem confirmação explícita de
 * clique do usuário, não assume descadastro genuíno). */
export function hasUserUnsubscription(statistics: BrevoContactStatistics | undefined): boolean {
  const arr = statistics?.unsubscriptions?.userUnsubscription;
  return Array.isArray(arr) && arr.length > 0;
}

/** Pura — dedup por campaignId (uma campanha reaberta várias vezes conta 1x). */
function uniqueCampaignIds(events: BrevoStatEvent[] | undefined): number {
  if (!Array.isArray(events)) return 0;
  const ids = new Set(events.map((e) => e.campaignId).filter((v) => v !== undefined));
  return ids.size;
}

/** Contadores INSTANTÂNEOS — todos os envios/aberturas, sem filtro de idade.
 * Único input usado pra avaliar PROMOÇÃO (ver `classifyBrevoDiariaAction`). */
export function computeCountsFromBrevoStatistics(
  statistics: BrevoContactStatistics | undefined,
): BrevoDiariaRateInput {
  return {
    sends_count: uniqueCampaignIds(statistics?.messagesSent),
    opens_count: uniqueCampaignIds(statistics?.opened),
  };
}

const MATURATION_MS = BREVO_DIARIA_MATURATION_HOURS * 60 * 60 * 1000;

/**
 * Pura — como `computeCountsFromBrevoStatistics`, mas filtra `messagesSent`/
 * `opened` a só envios MADUROS (>=48h de idade, issue #4476 "Janela de
 * maturação") — usado EXCLUSIVAMENTE pra avaliar SUPRESSÃO. A maturidade é
 * decidida pelo timestamp do PRÓPRIO envio (`eventTimestampMs` de uma
 * entrada de `messagesSent`), não da abertura: um envio de 10 dias atrás
 * continua maduro mesmo que tenha sido aberto ontem. `opens_count` maduro
 * conta só aberturas cujo `campaignId` está no conjunto de envios maduros —
 * nunca uma abertura "solta" sem o envio correspondente já confirmado maduro.
 *
 * Entrada sem timestamp parseável (`eventTimestampMs` retorna `null`) é
 * tratada como IMATURA — fail-safe: mais seguro excluir da conta de
 * supressão um envio de idade desconhecida do que arriscar contar como
 * "não abriu" um envio que pode não ter tido tempo de ser aberto ainda.
 *
 * `nowMs` injetável pra teste (default `Date.now()` — nunca real em teste,
 * #633).
 */
export function computeMatureCountsFromBrevoStatistics(
  statistics: BrevoContactStatistics | undefined,
  nowMs: number = Date.now(),
): BrevoDiariaRateInput {
  const sentEvents = Array.isArray(statistics?.messagesSent) ? statistics!.messagesSent! : [];
  const matureCampaignIds = new Set<unknown>();
  for (const e of sentEvents) {
    if (e?.campaignId === undefined) continue;
    const ts = eventTimestampMs(e);
    if (ts === null) continue; // timestamp desconhecido → imaturo, fail-safe
    if (nowMs - ts >= MATURATION_MS) matureCampaignIds.add(e.campaignId);
  }
  const openedEvents = Array.isArray(statistics?.opened) ? statistics!.opened! : [];
  const openedMatureIds = new Set<unknown>();
  for (const e of openedEvents) {
    if (e?.campaignId !== undefined && matureCampaignIds.has(e.campaignId)) {
      openedMatureIds.add(e.campaignId);
    }
  }
  return { sends_count: matureCampaignIds.size, opens_count: openedMatureIds.size };
}

/**
 * I/O — `GET /contacts/{email}` UMA vez, extrai contadores (instantâneos E
 * maduros) + `emailBlacklisted` (#4476 item 7). Fonte única pro passo 0
 * (descadastro nativo) E pro passo 2 (score) — nunca 2 GETs pro mesmo
 * contato no mesmo run.
 */
export interface BrevoContactState {
  /** Instantâneo — todos os envios, usado pra avaliar/reportar promoção. */
  sends_count: number;
  opens_count: number;
  /** Maduro (>=48h) — usado EXCLUSIVAMENTE pra avaliar supressão. */
  mature_sends_count: number;
  mature_opens_count: number;
  emailBlacklisted: boolean;
  /** #4630 — sinal PRIMÁRIO de descadastro genuíno (clique do usuário no
   * link nativo). `emailBlacklisted` sozinho não basta — ver
   * `hasUserUnsubscription`. */
  userUnsubscribed: boolean;
  /** #5351 Parte B — sinal de bounce de entrega genuíno (vs. ação
   * admin-side/complaint), usado só quando `emailBlacklisted && !userUnsubscribed`
   * pra escolher entre `resolution_reason` `"native_bounce"`/`"native_admin_block"`. */
  hardBounced: boolean;
  /** #10666 — `statistics.complaints` não vazio (reclamação de spam). Usado
   * por `nativeBlacklistExitReason` pra gravar `native_complaint` em vez de
   * `native_admin_block`. Opcional: ausente equivale a `false`. */
  spamComplained?: boolean;
  /** #6705 — ISO do envio Brevo mais recente (`statistics.messagesSent`,
   * `latestEventTime`), ou `null` se nunca houve envio. Usado exclusivamente
   * pela instrumentação da janela de duplicidade Kit×Brevo (ver
   * `lib/brevo-kit-duplicate-window.ts`) — nunca influencia a decisão de
   * promoção/supressão em si. */
  last_messagesSent_at: string | null;
  /** #10536 — ISO do evento mais recente que explica o `emailBlacklisted`
   * (`userUnsubscription`, `adminUnsubscription`, `hardBounces`,
   * `complaints` — #10568), ou `null` se nenhum tem horário (bloqueio sem
   * evento de campanha, ex.: onboarding transacional #6042). Opcional:
   * ausente equivale a `null`. */
  blacklist_event_latest_at?: string | null;
  /** #10568 — existe evento de blacklist (unsub/bounce/complaint) SEM
   * horário legível. Não dá pra saber se é anterior ou posterior à entrada
   * na lista, então nem descadastra no Kit nem desfaz a movimentação (#10557).
   * Opcional: ausente equivale a `false`. */
  blacklist_event_undated?: boolean;
  /** #16442 — último pedido da PESSOA (descadastro ou spam); ausente se não houve ou se algum está sem data. */
  opt_out_latest_at?: string;
  /** #16442 — como `blacklist_event_latest_at`/`_undated`, só bloqueio técnico (admin e hard bounce). */
  technical_block_latest_at?: string;
  technical_block_undated?: boolean;
  /** #11226 — entrada do score SEMANAL; presente só quando o caller passa
   * `semanalDesdeMs` (regime semanal ligado). */
  semanal?: BrevoSemanalEvaluationInput;
}

/** #10536 — Pura: ISO do evento de blacklist mais recente (ver `BrevoContactState.blacklist_event_latest_at`). */
export function latestBlacklistEventTime(statistics: BrevoContactStatistics | undefined): string | null {
  const candidates = [
    latestEventTime(statistics?.unsubscriptions?.userUnsubscription),
    latestEventTime(statistics?.unsubscriptions?.adminUnsubscription),
    latestEventTime(statistics?.hardBounces),
    latestEventTime(statistics?.complaints), // #10568
  ].filter((t): t is string => t !== null);
  if (candidates.length === 0) return null;
  return candidates.reduce((a, b) => (new Date(a).getTime() >= new Date(b).getTime() ? a : b));
}

/**
 * #10568 — Pura: há evento de blacklist (descadastro user/admin, hard bounce
 * ou reclamação de spam) cujo horário não é legível? Um evento assim pode ser
 * posterior à entrada na lista — tratar o blacklist como pré-existente e
 * devolver a pessoa ao Kit (#10557) seria reenviar a quem saiu ou reclamou.
 * Entrada malformada (não-objeto) conta como sem data (fail-safe).
 */
export function hasUndatedBlacklistEvent(statistics: BrevoContactStatistics | undefined): boolean {
  const groups: unknown[] = [
    statistics?.unsubscriptions?.userUnsubscription,
    statistics?.unsubscriptions?.adminUnsubscription,
    statistics?.hardBounces,
    statistics?.complaints,
  ];
  return groups.some((g) => Array.isArray(g) && g.some((e) => eventTimestampMs(e) === null));
}

/**
 * #16442 — Pura: separa o pedido da pessoa (descadastro/spam) do bloqueio
 * técnico (admin/hard bounce), cada um com sua data. Só devolve o que existe.
 */
export function splitBlacklistEvents(
  statistics: BrevoContactStatistics | undefined,
): Pick<BrevoContactState, "opt_out_latest_at" | "technical_block_latest_at" | "technical_block_undated"> {
  const optOut: BrevoContactStatistics = {
    unsubscriptions: { userUnsubscription: statistics?.unsubscriptions?.userUnsubscription },
    complaints: statistics?.complaints,
  };
  const technical: BrevoContactStatistics = {
    unsubscriptions: { adminUnsubscription: statistics?.unsubscriptions?.adminUnsubscription },
    hardBounces: statistics?.hardBounces,
  };
  const optOutAt = hasUndatedBlacklistEvent(optOut) ? null : latestBlacklistEventTime(optOut);
  const technicalAt = latestBlacklistEventTime(technical);
  return {
    ...(optOutAt !== null ? { opt_out_latest_at: optOutAt } : {}),
    ...(technicalAt !== null ? { technical_block_latest_at: technicalAt } : {}),
    ...(hasUndatedBlacklistEvent(technical) ? { technical_block_undated: true } : {}),
  };
}

/** #16442 — Pura: algum evento legível explica o blacklist? A Brevo só devolve ~90 dias. */
export function blacklistHasExplanation(state: BrevoContactState): boolean {
  return (
    state.userUnsubscribed ||
    state.spamComplained === true ||
    state.hardBounced ||
    state.technical_block_latest_at !== undefined ||
    state.technical_block_undated === true
  );
}

/**
 * #10536 — Pura: o `emailBlacklisted` de um contato `kit-sem-abertura:` é uma
 * saída NOVA (posterior à entrada na lista, `added_at`)? Só com um evento
 * datado em `>= added_at`. Sem evento datado, ou com o evento anterior à
 * entrada, o blacklist já existia quando o sync o moveu: não é saída, e o
 * descadastro no Kit (irreversível) não pode acontecer. `added_at`
 * ilegível também devolve `false` — na dúvida, a direção reversível.
 */
export function isKitSemAberturaBlacklistNew(blacklistEventLatestAt: string | null | undefined, addedAt: string): boolean {
  if (!blacklistEventLatestAt) return false;
  const eventMs = new Date(blacklistEventLatestAt).getTime();
  const addedMs = new Date(addedAt).getTime();
  if (!Number.isFinite(eventMs) || !Number.isFinite(addedMs)) return false;
  return eventMs >= addedMs;
}

/** #16457 — esperas entre as repetições da leitura de estado em erro de rede. */
export const STATE_READ_RETRY_DELAYS_MS = [1000, 3000];
/** #16457 — teto de repetições por rodada: numa queda geral, o consumo não se multiplica. */
export const STATE_READ_RETRY_BUDGET = 10;

export interface StateReadRetry {
  /** Repetições que ainda cabem na rodada (decrementado a cada uma). */
  remaining: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * #16457 — `brevoGet` (429 e 5xx já repetem lá dentro) + repetição quando o
 * `fetch` lança sem resposta: erro de rede (`TypeError`) ou timeout. Só GET.
 * Esgotadas as tentativas ou o teto da rodada, relança o mesmo erro.
 */
async function readContactWithRetry(apiKey: string, path: string, retry: StateReadRetry | undefined) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await brevoGet(apiKey, path);
    } catch (e) {
      const delay = STATE_READ_RETRY_DELAYS_MS[attempt];
      const noResponse = e instanceof TypeError || (e as Error)?.name === "TimeoutError";
      if (!noResponse || delay === undefined || !retry || retry.remaining <= 0) throw e;
      retry.remaining--;
      console.error(`⚠️  leitura de estado na Brevo sem resposta (${(e as Error).message}) — repetindo em ${delay}ms (#16457)`);
      await (retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(delay);
    }
  }
}

export async function fetchBrevoContactState(
  apiKey: string,
  email: string,
  opts: {
    semanalDesdeMs?: number;
    nowMs?: number;
    semanalTercaCampaignIds?: ReadonlySet<number>;
    retry?: StateReadRetry;
  } = {},
): Promise<BrevoContactState> {
  const res = await readContactWithRetry(apiKey, `/contacts/${encodeURIComponent(email)}`, opts.retry);
  if (res.status !== 200) {
    throw new Error(`GET /contacts/${email} falhou (HTTP ${res.status}) — não foi possível ler estado.`);
  }
  const counts = computeCountsFromBrevoStatistics(res.body?.statistics);
  const mature = computeMatureCountsFromBrevoStatistics(res.body?.statistics);
  // #10536 — só presente quando há evento datado (ausente ≡ null; mantém o
  // shape dos contatos sem blacklist igual ao de antes).
  const blacklistAt = latestBlacklistEventTime(res.body?.statistics);
  const blacklistUndated = hasUndatedBlacklistEvent(res.body?.statistics);
  return {
    ...counts,
    mature_sends_count: mature.sends_count,
    mature_opens_count: mature.opens_count,
    emailBlacklisted: res.body?.emailBlacklisted === true,
    userUnsubscribed: hasUserUnsubscription(res.body?.statistics),
    hardBounced: hasHardBounce(res.body?.statistics),
    last_messagesSent_at: latestEventTime(res.body?.statistics?.messagesSent),
    // #10666 — só presente quando houve reclamação (mesmo racional do shape acima).
    ...(hasComplaint(res.body?.statistics) ? { spamComplained: true } : {}),
    ...(blacklistAt !== null ? { blacklist_event_latest_at: blacklistAt } : {}),
    ...(blacklistUndated ? { blacklist_event_undated: true } : {}),
    ...splitBlacklistEvents(res.body?.statistics), // #16442
    ...(opts.semanalDesdeMs !== undefined
      ? { semanal: buildSemanalEvaluationInput(
            res.body?.statistics,
            opts.semanalDesdeMs,
            opts.nowMs ?? Date.now(),
            email,
            opts.semanalTercaCampaignIds, // #11420
          ),
        }
      : {}),
  };
}

// ── status Beehiiv atual (auto-confirmação) ────────────────────────────────

/** I/O — status atual da subscription na Beehiiv (`null` se 404 — não encontrada). */
/** Subscription crua da Beehiiv (`GET subscriptions/by_email`): status +
 *  campos de atribuição que a mesma resposta já traz (#8060, #11225). */
export interface BeehiivSubscriptionRaw {
  email?: string;
  status?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_channel?: string;
  utm_term?: string;
  utm_content?: string;
  referring_site?: string;
  acquisition_source?: string;
  acquisition_channel?: string;
}

export async function fetchBeehiivSubscriptionStatus(
  publicationId: string,
  apiKey: string,
  email: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const sub = await fetchBeehiivSubscription(publicationId, apiKey, email, fetchImpl);
  return sub?.status ?? null;
}

/**
 * Mesma chamada de `fetchBeehiivSubscriptionStatus`, devolvendo a
 * subscription inteira (`null` em 404) — o Passo 1 usa os campos de
 * atribuição ao escrever no Kit sem pagar um 2º GET (#11225).
 */
export async function fetchBeehiivSubscription(
  publicationId: string,
  apiKey: string,
  email: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BeehiivSubscriptionRaw | null> {
  const res = await fetchImpl(
    `${beehiivApiBase()}/publications/${publicationId}/subscriptions/by_email/${encodeURIComponent(email)}?`,
    { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } },
  );
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Beehiiv API ${res.status} em subscriptions/by_email/${email}`);
  }
  const body = (await res.json()) as { data?: BeehiivSubscriptionRaw };
  return body.data ?? null;
}

// ── decisão pura por contato ────────────────────────────────────────────

export interface ContactEvaluation {
  email: string;
  /** Instantâneos — reportados/persistidos no store (o editor vê a taxa
   * ATUAL, não a recortada pela janela de maturação). */
  opens_count: number;
  sends_count: number;
  open_rate: number;
  action: BrevoDiariaAction;
}

export interface EvaluateContactCounts {
  /** Todos os envios, sem filtro de idade — avalia PROMOÇÃO, é o par
   * reportado/persistido. */
  instant: BrevoDiariaRateInput;
  /** Só envios com >=48h de idade — avalia SUPRESSÃO (issue #4476, "Janela
   * de maturação"). */
  mature: BrevoDiariaRateInput;
}

/** Pura — combina contadores frescos (instantâneos + maduros) + fórmula/
 * threshold num veredito só. `open_rate`/`opens_count`/`sends_count`
 * retornados são sempre os INSTANTÂNEOS — a janela de maturação afeta só a
 * decisão interna de supressão (`classifyBrevoDiariaAction`), nunca o que é
 * reportado/persistido. */
export function evaluateContact(counts: EvaluateContactCounts): Omit<ContactEvaluation, "email"> {
  const open_rate = computeBrevoDiariaOpenRate(counts.instant);
  return { ...counts.instant, open_rate, action: classifyBrevoDiariaAction(counts) };
}

// ── aplicação (I/O) ─────────────────────────────────────────────────────

/**
 * Suprime na Brevo — `emailBlacklisted: true`, NUNCA deleta (decisão do
 * editor). NÃO desvincula da lista sozinho (ver `unlinkFromBrevoList`,
 * chamada separadamente pelo caller — mesma composição do caminho de
 * promoção) — #4398 review: sem o unlink, `totalSubscribers` da lista
 * (consumido por `checkDailySendCap` em `publish-daily-brevo.ts`) infla
 * indefinidamente conforme supressões acumulam, eventualmente bloqueando
 * envios mesmo com a população `in_brevo` real bem abaixo do cap.
 */
export async function suppressInBrevo(apiKey: string, email: string): Promise<void> {
  await brevoPut(apiKey, `/contacts/${encodeURIComponent(email)}`, { emailBlacklisted: true });
}

/** Desvincula da lista Brevo (contato promovido/suprimido não precisa mais deste canal). */
export async function unlinkFromBrevoList(apiKey: string, listId: number, email: string): Promise<void> {
  await brevoPut(apiKey, `/contacts/${encodeURIComponent(email)}`, { unlinkListIds: [listId] });
}

/**
 * **#4633** — erro nominal (não um cast estrutural ad-hoc) pra carregar o
 * código HTTP de uma chamada à API da Beehiiv que falhou. Segue o precedente
 * já existente no codebase (`Brevo429Signal` em `scripts/lib/brevo-client.ts`,
 * checado via `instanceof`) em vez de `Error & { status?: number }` + 2
 * assertions estruturais não relacionadas (uma no throw, outra no catch) —
 * um rename futuro de `.status` quebraria essas assertions silenciosamente,
 * sem sinal do compilador, reintroduzindo a classe de bug do #4633
 * (type-design-analyzer, review do #4650).
 */
export class BeehiivHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "BeehiivHttpError";
  }
}

/**
 * Propaga o descadastro NATIVO detectado no passo 0 pra Beehiiv (#4538) —
 * `PUT .../subscriptions/by_email/{email}` com `{unsubscribe: true}`, o campo
 * documentado pela API pública (não `status`, que não é gravável nesse
 * endpoint — ver cabeçalho do módulo pro histórico da investigação). Nunca
 * DELETE (a doc da Beehiiv desaconselha — remove o histórico do registro).
 *
 * Lança em qualquer falha HTTP — o caller (`runEvaluation`) decide o
 * fail-safe (nunca reverte o descadastro já feito na Brevo; mantém o contato
 * `in_brevo` e retenta na próxima rodada quando a propagação não é
 * confirmada, ver `verifyUnsubscribedInBeehiiv`).
 *
 * **#4633** — lança `BeehiivHttpError` (carrega `.status`, o código HTTP da
 * resposta) pra que o caller distinga 404 (PERMANENTE — nenhum registro
 * Beehiiv pra este e-mail, nunca vai confirmar) de qualquer outro erro
 * (transitório — 5xx, timeout — retenta na próxima rodada como antes). Sem
 * essa distinção, um contato sem registro Beehiiv ficava preso em `in_brevo`
 * indefinidamente, sendo reavaliado e falhando do mesmo jeito toda rodada.
 */
export async function unsubscribeInBeehiiv(
  publicationId: string,
  apiKey: string,
  email: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(
    `${beehiivApiBase()}/publications/${publicationId}/subscriptions/by_email/${encodeURIComponent(email)}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ unsubscribe: true }),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new BeehiivHttpError(
      `Beehiiv API PUT subscriptions/by_email/${email} (unsubscribe:true) falhou (HTTP ${res.status}): ${text}`,
      res.status,
    );
  }
}

/**
 * Releitura pós-propagação (#4538) — confirma `status === "inactive"`
 * explicitamente, nunca só o 2xx do PUT (mesma armadilha do endpoint de
 * `tags` da Beehiiv, que aceita o PUT e ignora o campo em silêncio — ver
 * `sync-apoio-nivel-beehiiv.ts`). Reusa `fetchBeehiivSubscriptionStatus`
 * (mesmo helper do passo 1).
 *
 * Retry curto (#4545 review — silent-failure-hunter): se a releitura
 * imediata não mostrar `"inactive"`, espera `PROMOTION_VERIFY_RETRY_DELAY_MS`
 * e releê mais uma vez antes de declarar não-confirmado — mesma eventual consistency da Beehiiv documentada
 * no cabeçalho do módulo. Aqui o retry é INCONDICIONAL — esta combinação exata
 * (`unsubscribe:true`
 * contra um registro Pending) nunca rodou ao vivo antes desta unidade, então
 * não há confirmação de que produza um status transitório nomeado
 * equivalente; mais seguro assumir que pode haver atraso e sempre dar 1
 * segunda chance antes de reportar falha.
 */
export async function verifyUnsubscribedInBeehiiv(
  publicationId: string,
  apiKey: string,
  email: string,
  fetchImpl: typeof fetch = fetch,
  sleepImpl: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  const status = await fetchBeehiivSubscriptionStatus(publicationId, apiKey, email, fetchImpl);
  if (status === "inactive") return true;
  await sleepImpl(PROMOTION_VERIFY_RETRY_DELAY_MS);
  const recheck = await fetchBeehiivSubscriptionStatus(publicationId, apiKey, email, fetchImpl);
  return recheck === "inactive";
}

/** Espera antes de 1 releitura de status transitório na Beehiiv — ver
 * `CONFIRM_RETRY_DELAY_MS` em `workers/reativar/src/index.ts` (duplicado aqui
 * por serem deployables separados). */
export const PROMOTION_VERIFY_RETRY_DELAY_MS = 2000;

/**
 * promoteKitSubscription / verifyPromotedToKit (#6339)
 *
 * Par que escreve/verifica direto no backend que publica a diária. O par
 * equivalente na Beehiiv (`promoteBeehiivSubscription`, DELETE + CREATE) saiu
 * no #11225: a Beehiiv é só arquivo histórico e o envio é 100% Kit.
 *
 * Mecânica, mais simples que o par Beehiiv: `POST /v4/subscribers` do Kit é
 * idempotente por e-mail e `state: "active"` bypassa qualquer fluxo de
 * confirmação **só pra contato NOVO ou já `active`** (achado ao vivo #6048,
 * ver `kit-subscribers.ts`) — não existe aqui o equivalente do DELETE+CREATE
 * nem do estado transitório `"validating"` da Beehiiv. Ainda assim,
 * `verifyPromotedToKit` releê via `GET /v4/subscribers/{id}` em vez de
 * confiar no corpo da resposta do POST — mesma disciplina do par Beehiiv e
 * do restante do módulo (nunca confiar só no status da mutação, ver as
 * "armadilhas" documentadas em `kit-client.ts`), mesmo que o #6048 sugira
 * que, pra este endpoint específico, a resposta do POST já seria confiável.
 *
 * **Correção #8728 (23/09/2026) — a afirmação acima ("bypassa qualquer
 * fluxo de confirmação") é FALSA pra um contato que já existe no Kit como
 * `inactive` (ou `cancelled`/`bounced`/`complained`).** Confirmado ao vivo:
 * `POST /v4/subscribers` com `state: "active"` devolve 200 mas a API
 * IGNORA o campo `state` quando o contato já existe em qualquer estado
 * não-`active` — o estado real não muda, e `verifyPromotedToKit` nunca
 * confirma. Reativar um `inactive` no Kit exige passar pelo mecanismo real
 * (form de sistema de double opt-in), nunca um PATCH/POST direto do campo
 * `state` — forçar isso por outro caminho (ex: vincular a um form de
 * sistema programaticamente) reativaria indiscriminadamente contatos que
 * genuinamente se descadastraram, violando o consentimento deles (decisão
 * do editor: fora de escopo, ver `decideKitPromotionAction` abaixo). O
 * caller (`runEvaluation`) agora consulta `getKitSubscriberByEmail` ANTES
 * deste POST e usa `decideKitPromotionAction` pra decidir se chama esta
 * função ou só espera a auto-confirmação (Passo 1, já existente) resolver
 * quando a pessoa confirmar o double opt-in por conta própria.
 *
 * **Revisão #9835 (07/10/2026).** A espera passiva prendia na Brevo quem já
 * cumpria a regra de promoção por abertura (ver a issue). Este POST não
 * ativa contato existente (ignora `state`, #8728) e `/v4/bulk/subscribers`
 * exige OAuth (401 com API key, relato do dispatch do #9835). Ressalva: o
 * vínculo a um form de SISTEMA promove `inactive` a `active` sem e-mail
 * (medido em 16/09/2026, `KIT_ACTIVATE_FORM_ID` do worker `reativar`, #8194);
 * este módulo NÃO usa esse caminho, e a escolha entre ele (o que o briefing
 * 261007c registrou na issue) e o reenvio do DOI está em aberto na #9835. O
 * que muda é que, pra contato `inactive` que qualifica por
 * abertura, o caller agora REENVIA o double opt-in (vínculo ao designer form
 * `kit.doiFormId`, ver `resendKitDoi`), e a pessoa ainda precisa clicar no
 * botão: o consentimento continua vindo dela, nunca de uma ativação forçada.
 * `cancelled`/`bounced`/`complained` não recebem reenvio.
 */
export async function promoteKitSubscription(email: string, apiKey: string): Promise<{ id: number }> {
  // #6425 Parte B: regressão do switchover — este POST saía sem `fields`,
  // então todo cadastro promovido por score entrava no Kit sem atribuição
  // nenhuma (indistinguível de "api: direct/(none)"), igual ao par Beehiiv
  // resolvia via `BREVO_DIARIA_PROMOCAO_SCORE_UTM` (#4530). Também grava o
  // marcador `origem_cadastro` próprio (nem funil Worker, nem sync em lote
  // da Beehiiv) — ver `scripts/lib/shared/kit-signup-origin.ts`.
  const subscriber = await createOrUpdateSubscriber(
    {
      email_address: email,
      state: "active",
      fields: {
        utm_source: BREVO_DIARIA_PROMOCAO_SCORE_UTM.source,
        utm_medium: BREVO_DIARIA_PROMOCAO_SCORE_UTM.medium,
        utm_campaign: BREVO_DIARIA_PROMOCAO_SCORE_UTM.campaign,
        referring_site: BREVO_DIARIA_PROMOCAO_SCORE_UTM.referringSite,
        [KIT_ORIGEM_CADASTRO_FIELD_NAME]: KIT_SCORE_PROMOTION_SIGNUP_MARKER,
      },
    },
    { apiKey },
  );
  return { id: subscriber.id };
}

/** Releitura pós-promoção pro Kit — `true` só se `state === "active"`
 *  (ver docstring de `promoteKitSubscription` acima). Fail-safe: qualquer
 *  outro estado (ou erro de rede, propagado ao caller) mantém o contato
 *  `in_brevo` em vez de assumir sucesso. */
export async function verifyPromotedToKit(id: number, apiKey: string): Promise<boolean> {
  const subscriber = await getSubscriberById(id, { apiKey });
  return subscriber.state === "active";
}

/**
 * Pura (#8060, movida de `sync-beehiiv-subscribers-kit.ts` no #11225) —
 * resolve a atribuição a partir da subscription crua da Beehiiv:
 * `utm_source` de topo tem prioridade, `acquisition_source` é o último
 * fallback (idem `utm_channel` ← `acquisition_channel`), mesma precedência de
 * `ingestBeehiivRoster`.
 */
export function resolveBeehiivAttribution(email: string, sub: BeehiivSubscriptionRaw): BeehiivSubscriberRecord {
  const utmSource = (sub.utm_source?.trim() || sub.acquisition_source?.trim()) || undefined;
  const utmChannel = (sub.utm_channel?.trim() || sub.acquisition_channel?.trim()) || undefined;
  return {
    email,
    utm_source: utmSource,
    utm_medium: sub.utm_medium,
    utm_campaign: sub.utm_campaign,
    utm_channel: utmChannel,
    utm_term: sub.utm_term,
    utm_content: sub.utm_content,
    referring_site: sub.referring_site,
  };
}

/**
 * Pura (#6425 Parte B + #8060, movida de `sync-beehiiv-subscribers-kit.ts`
 * no #11225) — `fields` do `POST /v4/subscribers` de quem vem da Beehiiv:
 * o marcador `origem_cadastro = beehiiv-sync` e, quando há, a atribuição
 * (`buildAttributionFields`, que também grava `atribuicao_fonte` e faz o
 * backfill pular o assinante). Sem atribuição, só o marcador.
 */
export function buildBeehiivSyncKitFields(attribution?: BeehiivSubscriberRecord): Record<string, string> {
  const base: Record<string, string> = { [KIT_ORIGEM_CADASTRO_FIELD_NAME]: KIT_BEEHIIV_SYNC_SIGNUP_MARKER };
  if (!attribution) return base;
  const attributionFields = buildAttributionFields(attribution);
  return attributionFields ? { ...base, ...attributionFields } : base;
}

/** Desfecho de `promoteSelfConfirmedBeehiivToKit` (#11225). */
export type SelfConfirmedKitOutcome =
  /** Não existia no Kit: criado `active` e confirmado na releitura. */
  | { outcome: "created" }
  /** Já estava `active` no Kit: nada escrito (preserva `origem_cadastro`). */
  | { outcome: "already_active" }
  /** Existe no Kit em estado não-active: não reativa (#8728). */
  | { outcome: "kept_non_active"; state: string }
  /** POST feito, mas a releitura não confirmou `active`. */
  | { outcome: "not_confirmed"; reason: string };

/**
 * promoteSelfConfirmedBeehiivToKit (#11225)
 *
 * Passo 1 (auto-confirmação) pra contato de origem BEEHIIV que confirmou o
 * double opt-in da Beehiiv por conta própria (`beehiivStatus === "active"`).
 * Até o #11225 este caminho só desvinculava o contato da fila Brevo e
 * dependia da ponte `sync-beehiiv-subscribers-kit.ts` (task diária) pra
 * colocá-lo no Kit, que é quem envia a diária. A ponte foi aposentada
 * (decisão do editor de 28/10/2026: a Beehiiv é só arquivo histórico), então
 * a escrita no Kit acontece aqui, na hora.
 *
 * - Inexistente no Kit → `POST /v4/subscribers` `active` com
 *   `buildBeehiivSyncKitFields(attribution)` (marcador `beehiiv-sync` + UTM
 *   da Beehiiv, como a ponte gravava) e releitura (`created`/`not_confirmed`).
 * - Já `active` → `already_active`, SEM POST: o upsert sobrescreveria o
 *   `origem_cadastro` real com `beehiiv-sync` e tiraria o assinante da
 *   contagem de aquisição (`acquisition-health-store.ts`).
 * - Outro estado (`inactive`, `cancelled`, `bounced`, `complained`) →
 *   `kept_non_active`: nunca reativa (#8728); o caller deixa o contato seguir
 *   pra avaliação normal, sem contar como falha.
 *
 * Erro de rede propaga ao caller.
 */
export async function promoteSelfConfirmedBeehiivToKit(
  email: string,
  apiKey: string,
  attribution?: BeehiivSubscriberRecord,
): Promise<SelfConfirmedKitOutcome> {
  const existing = await getKitSubscriberByEmail(email, { apiKey });
  if (existing !== null) {
    if (existing.state === "active") return { outcome: "already_active" };
    return { outcome: "kept_non_active", state: existing.state };
  }
  const subscriber = await createOrUpdateSubscriber(
    { email_address: email, state: "active", fields: buildBeehiivSyncKitFields(attribution) },
    { apiKey },
  );
  if (!(await verifyPromotedToKit(subscriber.id, apiKey))) {
    return { outcome: "not_confirmed", reason: "releitura no Kit não confirmou state active" };
  }
  return { outcome: "created" };
}

/**
 * decideKitPromotionAction (#8728)
 *
 * Pura — decide se `promoteKitSubscription` deve ser chamada pra um contato,
 * a partir do estado ATUAL dele no Kit (`null` = não existe ainda). Existe
 * porque `POST /v4/subscribers?state=active` só funciona como "reativação"
 * pra um contato que NÃO existe ainda ou que já está `active` — pra
 * qualquer outro estado (`inactive`, `cancelled`, `bounced`, `complained`)
 * a API aceita o POST (200) mas ignora o campo `state`, deixando
 * `verifyPromotedToKit` falhar pra sempre (ver docstring de
 * `promoteKitSubscription` acima pro achado ao vivo completo, #8728).
 *
 * `"await_self_confirmation"` — **decisão deliberada de NÃO forçar
 * reativação.** `inactive` no Kit é ambíguo: cobre tanto "nunca confirmou o
 * double opt-in" quanto "confirmou e depois se descadastrou" (premissa do
 * #8728, não verificada ao vivo; descadastro no Kit normalmente gera
 * `cancelled`). Não existe
 * forma de diferenciar os dois só pelo `state` — e forçar a reativação (via
 * form de sistema ou qualquer outro mecanismo) reabriria a inscrição de
 * quem genuinamente saiu, sem o consentimento dele. Por isso o caller nunca
 * tenta reativar por aqui: mantém o contato `in_brevo` e deixa o Passo 1 de
 * auto-confirmação (já existente, roteado por origem — ver #6340 item 4)
 * resolver sozinho quando/se a pessoa confirmar o double opt-in do Kit por
 * conta própria.
 *
 * `"promote"` — contato inexistente (`null`) ou já `active`: comportamento
 * de sempre, preservado (um contato já `active` promovido de novo é só o
 * POST idempotente confirmando o que já era verdade).
 *
 * **#9835 — `await_self_confirmation` deixou de ser só espera passiva.** O
 * racional acima (nunca forçar reativação) continua valendo, e esta função
 * não mudou. O que mudou é o caller: quando o contato qualifica por abertura
 * e está `inactive` (sem cancelamento), `runEvaluation` reenvia o e-mail de
 * double opt-in (`shouldResendKitDoi` + `resendKitDoi`), com no máximo 1
 * TENTATIVA a cada `DOI_RESEND_INTERVAL_DAYS`. #9986 — tentativa não é
 * e-mail: só o HTTP 201 envia, e depois do 1º 201 (ou pra quem já entrou pelo
 * mesmo form via workers poll/cursos/reativar) o Kit responde 200 e nada
 * sai; espera-se que o e-mail saia no máximo uma vez na vida por contato
 * (premissa do comportamento do Kit; a proporção 200/201 ainda não foi
 * medida, #9986/#10023), e o
 * resumo da rodada expõe os noops (`doiResendNoop`). Quem clicar no botão vira `active` no Kit
 * e o Passo 1 converte (`self_confirmed_kit`). Reenviar o pedido de
 * confirmação não reabre a inscrição de ninguém: só a pessoa clicando faz
 * isso. Se a premissa de ambiguidade acima valer, o reenvio pode chegar a
 * quem saiu; ainda assim só o clique dessa pessoa a reinscreve.
 * `cancelled`/`bounced`/`complained` seguem só aguardando.
 */
export type KitPromotionAction = "promote" | "await_self_confirmation";

export function decideKitPromotionAction(existing: { state: string } | null): KitPromotionAction {
  if (existing !== null && existing.state !== "active") return "await_self_confirmation";
  return "promote";
}

/**
 * shouldResendKitDoi (#9835) — pura. Decide se o contato em
 * `await_self_confirmation` recebe o reenvio do double opt-in nesta rodada.
 * Só `true` quando TODAS valem:
 *  - qualifica por abertura (`qualifiesByOpenRate`: o caller passa
 *    `evaluateContact(...).action === "promote_to_beehiiv"`, a mesma regra
 *    de score/threshold que decide a promoção; não reimplementada aqui);
 *  - estado no Kit é exatamente `inactive` (`cancelled`/`bounced`/
 *    `complained` nunca recebem, nem `active`, que não precisa);
 *  - o anti-spam do store permite (`needsDoiResend`: nunca tentado, ou a
 *    última tentativa — reenvio 201, noop 200 (#9979) ou falha permanente
 *    (#9986) — foi há `DOI_RESEND_INTERVAL_DAYS` dias ou mais).
 *
 * `true` autoriza uma TENTATIVA, não um e-mail (#9986): só o 201 envia, e
 * depois do 1º 201 o subscriber fica vinculado ao form e as tentativas
 * seguintes respondem 200. Não é "1 e-mail a cada 7 dias".
 */
export function shouldResendKitDoi(input: {
  qualifiesByOpenRate: boolean;
  kitState: string;
  contact: Pick<
    BrevoDiariaContact,
    "status" | "doi_resent_at" | "doi_resend_noop_at" | "doi_resend_failed_at" | "doi_resend_exhausted_at"
  >;
  now?: string;
}): boolean {
  if (!input.qualifiesByOpenRate) return false;
  if (input.kitState !== "inactive") return false;
  return needsDoiResend(input.contact, input.now);
}

/**
 * doiResendTargetForm (#9986) — pura. Qual form de DOI recebe a tentativa de
 * reenvio deste contato.
 *
 * O form principal (`kit.doiFormId`, 9897918) é o mesmo do cadastro nos
 * workers poll/cursos/reativar: quem entrou por eles, ou já recebeu um 201
 * dele, está vinculado e toda tentativa responde 200 sem enviar nada. Decisão
 * do editor (18/10/2026, opção a): um 2º designer form de DOI
 * (`kit.doiResendFormId`, 10062841 "Reenvio DOI (#9986)", com "Send
 * confirmation email" ligado), usado SÓ pra quem já respondeu 200 no
 * principal (`doi_resend_noop_at` presente). O 201 nele envia o e-mail; o
 * 200 nele (já vinculado aos dois) é terminal (`doi_resend_exhausted_at`).
 *
 * `"primary"` quando não houve noop no principal ou quando o 2º form não está
 * configurado (comportamento pré-#9986: o contato segue tentando o principal
 * a cada intervalo).
 */
export type DoiResendTarget = "primary" | "resend";
export function doiResendTargetForm(
  contact: Pick<BrevoDiariaContact, "doi_resend_noop_at">,
  resendFormConfigured: boolean,
): DoiResendTarget {
  return resendFormConfigured && !!contact.doi_resend_noop_at ? "resend" : "primary";
}

/**
 * isKitDoiResendCounted (#9945) — pura. Só HTTP 201 (vínculo NOVO ao designer
 * form, que dispara o e-mail de confirmação) conta como reenvio do DOI. O 200
 * ("subscriber já vinculado ao form") é 2xx mas o Kit não envia nada; contá-lo
 * inflava `doiResent` e gravava `doi_resent_at` sem e-mail ter saído.
 * Decisão do editor (briefing overnight 261009): sem teto de reenvios, só
 * corrigir a contagem.
 */
export function isKitDoiResendCounted(status: number): boolean {
  return status === 201;
}

/**
 * isPermanentKitDoiFailure (#9986) — pura. Falha do vínculo ao form DOI que
 * não vai se resolver sozinha na próxima rodada E é do CONTATO: 4xx exceto
 * 401/403 (credencial/permissão — falha GLOBAL de config: uma KIT_API_KEY
 * revogada marcaria todos os elegíveis e, depois da chave corrigida, eles
 * ficariam DOI_RESEND_INTERVAL_DAYS sem tentativa), 408 (timeout) e 429 (rate
 * limit, #9291). Ex.: 404 (subscriber inexistente), 422 (rejeitado). Grava
 * `doi_resend_failed_at` pro backoff de `DOI_RESEND_INTERVAL_DAYS`. Sem status
 * (exceção/timeout) e 5xx são transitórios e seguem sem marcador.
 */
const NON_PER_CONTACT_4XX = new Set([401, 403, 408, 429]);
export function isPermanentKitDoiFailure(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status >= 400 && status < 500 && !NON_PER_CONTACT_4XX.has(status);
}

/**
 * decideDoiPermanentFailureScope (#10023) — pura. Decide, no FIM da rodada,
 * se as falhas "permanentes" (`isPermanentKitDoiFailure`) do reenvio DOI são
 * do CONTATO (grava `doi_resend_failed_at`, backoff de 7 dias) ou do FORM
 * (global: não grava nada). O `POST /forms/{formId}/subscribers/{id}` do Kit
 * também responde 404/422 quando o form foi apagado ou o ID está errado, e
 * `verificarDoiForm` só confere vazio/form de sistema, nunca existência —
 * sem esta decisão, um `KIT_DOI_FORM_ID` errado marcava TODO contato elegível
 * e, corrigido o ID, ninguém era tentado por 7 dias.
 *
 * `global` quando: houve ≥2 falhas permanentes, nenhuma tentativa voltou 2xx
 * (um 2xx prova que o form existe) e todas as falhas permanentes têm o MESMO
 * status. Status mistos (404 + 422) ou qualquer 2xx → `per_contact`. Com uma
 * única tentativa falhando não há como discriminar sem I/O extra; fica
 * `per_contact` (comportamento do #9986): o custo é no máximo 1 contato
 * adiado, não a base inteira. Transitórias (5xx, 408, 429, rede) não entram
 * em `permanentFailureStatuses` nem contam como sucesso.
 *
 * #10051 — a heurística sozinha erra em regime estável: quem respondeu 200 sai
 * 7 dias da fila, então uma rodada pode ter só 2 elegíveis, ambos com 422 por
 * problema DELES, e caía em `global` todo dia (re-tentativa diária + warn falso
 * de form inexistente). `formExists` é a confirmação direta do form
 * (`probeKitDoiFormExists`, 1 GET por rodada, só quando a heurística diz
 * `global`): `"exists"` derruba o `global` pra `per_contact`. `"missing"` ou
 * `"unknown"` (probe falhou, sem prova) mantêm a heurística do #10023.
 */
export type DoiPermanentFailureScope = "per_contact" | "global";
export type KitDoiFormProbe = "exists" | "missing" | "unknown";
export function decideDoiPermanentFailureScope(input: {
  permanentFailureStatuses: readonly number[];
  successes: number;
  formExists?: KitDoiFormProbe;
}): DoiPermanentFailureScope {
  const statuses = input.permanentFailureStatuses;
  if (statuses.length < 2) return "per_contact";
  if (input.successes > 0) return "per_contact";
  if (input.formExists === "exists") return "per_contact";
  return statuses.every((s) => s === statuses[0]) ? "global" : "per_contact";
}

/**
 * probeKitDoiFormExists (#10051) — confirma a existência do form DOI em vez de
 * deduzi-la pelas falhas. `GET /v4/forms/{id}/subscribers?per_page=1` (só
 * leitura; o Kit v4 não expõe "get form" singular, e este é o endpoint que o
 * repo já usa em `listFormSubscribersPage`): 2xx → `exists`, 404 → `missing`,
 * qualquer outra coisa (401/403/429/5xx/rede/timeout) → `unknown`. Nunca lança.
 * Chamado no máximo 1x por rodada, e só quando `decideDoiPermanentFailureScope`
 * já apontaria `global` — nenhuma chamada de rede por contato.
 */
export async function probeKitDoiFormExists(params: {
  formId: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<KitDoiFormProbe> {
  const f = params.fetchImpl ?? fetch;
  try {
    const res = await f(`${kitApiBase()}/forms/${encodeURIComponent(params.formId)}/subscribers?per_page=1`, {
      method: "GET",
      headers: { "X-Kit-Api-Key": params.apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });
    // Corpo não interessa; cancela pra não segurar o socket (#10022).
    await res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) return "exists";
    if (res.status === 404) return "missing";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * KIT_DOI_NOOP_RELINK (#9986) — por que o noop 200 NÃO é desfeito com
 * "desvincular e revincular" no form DOI.
 *
 * Decisão do editor (briefing overnight 261017): para quem já está vinculado
 * ao form DOI (reenvio responde 200, nada sai), desvincular e revincular pra
 * forçar o 201 e o e-mail, garantindo que a remoção não apaga o subscriber.
 * Auditoria da API pública do Kit v4 (OpenAPI
 * `https://developers.kit.com/api-reference/v4.json`, lida em 17/10/2026):
 *  - Forms expõe só `GET /v4/forms`, `GET /v4/forms/{id}/subscribers`,
 *    `POST /v4/forms/{id}/subscribers[/{sub_id}]` e
 *    `POST /v4/bulk/forms/subscribers`. NÃO existe endpoint que remova um
 *    subscriber de um form (ao contrário de tags, que têm
 *    `DELETE /v4/tags/{tag_id}/subscribers/{id}`).
 *  - O bulk diz explicitamente: "Subscribers already added to the specified
 *    form will not receive the Incentive Email again." — re-adicionar pelo
 *    bulk também não reenvia.
 *  - A única "remoção" disponível é `POST /v4/subscribers/{id}/unsubscribe`,
 *    que move o subscriber pra `cancelled` e é, nas palavras da própria doc,
 *    "consent-revoking and effectively permanent". Usar isso pra "desvincular"
 *    cancelaria a inscrição de quem está tentando confirmar — o oposto do
 *    objetivo, e um estado do qual o reenvio (`shouldResendKitDoi`, só
 *    `inactive`) nunca mais o tiraria.
 *
 * Logo o relink não é implementável com segurança: o caminho do noop segue
 * só gravando `doi_resend_noop_at` + `doiResendNoop` (#9979/#10005).
 *
 * Mecanismo adotado (decisão do editor 18/10/2026, opção a): um 2º designer
 * form de DOI (`kit.doiResendFormId`), ver `doiResendTargetForm`. Sem ele
 * configurado, o resumo diz que os noops estão presos sem mecanismo
 * automático (`mensagemDoiNoopSemRelink`); com ele, o aviso passa a ser só
 * sobre quem esgotou os dois forms (`mensagemDoiResendEsgotado`). Em nenhum
 * dos dois caminhos há unsubscribe/DELETE/PUT.
 */
export const KIT_DOI_NOOP_RELINK = {
  supported: false,
  reason: "Kit v4 não tem endpoint para remover subscriber de form; o único caminho de remoção (unsubscribe) cancela a inscrição",
} as const;

/**
 * mensagemDoiNoopSemRelink (#9986) — pura. Linha do resumo da rodada quando
 * houve noops: sem ela, o contador `doiResendNoop` aparece mas não diz que
 * esses contatos não têm saída automática. `null` quando não houve noop.
 */
export function mensagemDoiNoopSemRelink(noops: number): string | null {
  if (!Number.isFinite(noops) || noops <= 0) return null;
  return (
    `warn: ${noops} contato(s) inactive já vinculado(s) ao form DOI — nenhum e-mail de confirmação saiu ` +
    `e não há reenvio automático possível: ${KIT_DOI_NOOP_RELINK.reason} (#9986).`
  );
}

/**
 * mensagemDoiResendEsgotado (#9986) — pura. Linha do resumo quando houve
 * contato que respondeu 200 também no 2º form de DOI: vinculado aos dois,
 * nenhum reenvio automático envia mais nada, e o contato sai da fila de
 * reenvio pra sempre (`doi_resend_exhausted_at`). `null` sem nenhum.
 */
export function mensagemDoiResendEsgotado(exhausted: number): string | null {
  if (!Number.isFinite(exhausted) || exhausted <= 0) return null;
  return (
    `warn: ${exhausted} contato(s) inactive já vinculado(s) aos DOIS forms de DOI (kit.doiFormId e kit.doiResendFormId) — ` +
    `nenhum e-mail de confirmação saiu e o reenvio automático parou de vez para eles (#9986).`
  );
}

/**
 * mensagemDoiNoopResumo (#9986) — pura. Escolhe o aviso de noops do resumo
 * pelo form que a rodada de fato usou (`doiResendFormActive`), nunca pela
 * presença de `kit.doiResendFormId` na config: um id de sistema ou igual ao
 * principal é ignorado no runtime, e trocar o aviso por
 * `mensagemDoiResendEsgotado(0)` (null) esconderia os noops justo quando
 * eles estão presos.
 */
export function mensagemDoiNoopResumo(
  r: Pick<RunEvaluationResult, "doiResendFormActive" | "doiResendNoop" | "doiResendExhausted">,
): string | null {
  return r.doiResendFormActive
    ? mensagemDoiResendEsgotado(r.doiResendExhausted)
    : mensagemDoiNoopSemRelink(r.doiResendNoop);
}

/**
 * resendKitDoi (#9835) — reenvia o e-mail de confirmação vinculando o
 * subscriber já existente ao designer form de DOI. Reusa
 * `vincularKitDoiForm` (`lib/shared/kit-doi.ts`, a mesma maquinaria dos
 * workers), que é best-effort e nunca lança; o `fetchImpl` embrulhado aqui só
 * observa o status HTTP pra devolver `ok`, sem duplicar a chamada.
 *
 * Recusa form ausente ou de SISTEMA via `verificarDoiForm`: o vínculo a um
 * form de sistema responde 201 e não envia nada (#7723), então contaria como
 * reenvio feito sem ter saído e-mail nenhum (o caller já valida o form uma
 * vez por rodada; esta checagem é defensiva). `ok: true` significa 2xx do
 * Kit, não prova de e-mail entregue: 200 costuma indicar que o subscriber já
 * estava vinculado ao form, e o caller não conta como reenvio nem grava
 * `doi_resent_at` (só 201 conta, `isKitDoiResendCounted`, #9945). Exceção/timeout dentro de
 * `vincularKitDoiForm` é engolida por ele e vira `ok: false` sem `status`.
 * Em falha o caller conta em `failed` e não grava `doi_resent_at`; falha
 * permanente (`isPermanentKitDoiFailure`) grava `doi_resend_failed_at` pro
 * backoff (#9986).
 */
export async function resendKitDoi(params: {
  subscriberId: number;
  apiKey: string;
  formId: string | undefined;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; status: number } | { ok: false; reason: string; status?: number }> {
  const verdict = verificarDoiForm(params.formId);
  if (!verdict.ok) {
    return {
      ok: false,
      reason: verdict.reason === "ausente" ? "kit.doiFormId ausente" : `kit.doiFormId ${verdict.formId} é form de sistema (não envia confirmação)`,
    };
  }
  const baseFetch = params.fetchImpl ?? fetch;
  const seen: { status: number | null } = { status: null };
  const logged: string[] = [];
  await vincularKitDoiForm({
    apiKey: params.apiKey,
    base: kitApiBase(),
    formId: verdict.formId,
    subscriberId: params.subscriberId,
    referrer:
      `https://diar.ia.br/?utm_source=${encodeURIComponent(BREVO_DIARIA_PROMOCAO_SCORE_UTM.source)}` +
      `&utm_medium=${encodeURIComponent(BREVO_DIARIA_PROMOCAO_SCORE_UTM.medium)}` +
      `&utm_campaign=${encodeURIComponent(BREVO_DIARIA_PROMOCAO_SCORE_UTM.campaign)}`,
    fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const res = await baseFetch(input, init);
      seen.status = res.status;
      return res;
    }) as typeof fetch,
    timeoutMs: 15_000,
    log: (msg) => logged.push(msg),
  });
  if (seen.status !== null && seen.status >= 200 && seen.status < 300) return { ok: true, status: seen.status };
  return { ok: false, reason: logged.join(" | ") || `status ${seen.status ?? "desconhecido"}`, status: seen.status ?? undefined };
}

/** Prefixo sintético de `beehiiv_subscription_id` pra contato ingerido a
 *  partir do cohort `inactive` do Kit — convenção de
 *  `sync-kit-inactive-to-brevo.ts` (#6340 item 3), mesmo padrão de
 *  `curated:`/`sunset:` já usados por outros scripts de ingestão.
 *
 *  #6699 — re-exportado a partir de `ORIGIN_PREFIX.KIT`
 *  (`scripts/lib/shared/brevo-diaria-origin.ts`, o módulo canônico de
 *  parser/construtor de origem, #6678) em vez de um literal `"kit:"`
 *  independente. Antes deste fix, este arquivo, `brevo-diaria-store.ts` e o
 *  módulo canônico definiam o mesmo prefixo 3× — mudar `ORIGIN_PREFIX.KIT`
 *  não propagava pra cá nem pro store, e nenhum teste existente pegava a
 *  divergência (ver `test/brevo-diaria-origin-consumers-6699.test.ts`).
 *  Mantido como constante própria (em vez de substituir todo uso por
 *  `ORIGIN_PREFIX.KIT` inline) porque o nome `KIT_ORIGIN_ID_PREFIX` já é
 *  amplamente referenciado neste arquivo e documentado em comentários de
 *  outros módulos (`brevo-diaria-store.ts`). */
export const KIT_ORIGIN_ID_PREFIX = ORIGIN_PREFIX.KIT;

/**
 * #6340 item 4 (fix C, review pós-merge) — resultado discriminado de
 * `parseKitSubscriberId`. Antes deste fix a função retornava `number | null`,
 * onde `null` colapsava DOIS casos que o caller trata de forma diferente:
 * "não é origem Kit" (no-op, cai no caminho Beehiiv) e "é origem Kit mas o
 * id está malformado" (conta como anomalia — ver `runEvaluation`). A união
 * discriminada torna a distinção verificável pelo compilador (`switch`
 * exaustivo no call site) em vez de depender de um `.startsWith()` refeito
 * por fora, redundante com o já feito dentro da própria função.
 */
export type KitOriginParseResult =
  | { kind: "not-kit" }
  | { kind: "kit-malformed"; raw: string }
  | { kind: "kit-valid"; id: number };

/**
 * #6340 item 4 — extrai o id numérico de subscriber Kit de um
 * `beehiiv_subscription_id` no formato sintético `kit:${kit_subscriber_id}`
 * (ver `KIT_ORIGIN_ID_PREFIX`). `{kind: "not-kit"}` para qualquer coisa que
 * não comece com esse prefixo (origem Beehiiv — `sub_...`/id bruto — ou
 * qualquer outra origem sintética como `curated:`/`sunset:`); `{kind:
 * "kit-malformed", raw}` para um sufixo malformado depois do prefixo já
 * confirmado (ver validação abaixo); `{kind: "kit-valid", id}` caso
 * contrário. Parse defensivo de propósito: um `beehiiv_subscription_id`
 * corrompido nunca pode derrubar a rodada inteira de `runEvaluation` — o
 * caller trata `kit-malformed` como "não dá pra determinar o subscriber Kit
 * desta origem agora" (anomalia — conta em `failed`), nunca como "não é
 * origem Kit" (`not-kit`, no-op) — ver o `log` de warn específico pra esse
 * caso em `runEvaluation`.
 *
 * #6340 item 4 fix E (review pós-merge) — validação por regex de dígitos
 * (`^[0-9]+$`) em vez de `Number(raw)` cru: `Number()` aceita espaço em
 * branco (`Number(" 123") === 123`) e notação científica
 * (`Number("1e2") === 100`), ambos passando por `Number.isInteger` — a
 * docstring anterior prometia rejeitar "não-numérico" sem de fato rejeitar
 * esses dois casos. O prefixo (`KIT_ORIGIN_ID_PREFIX = "kit:"`) é
 * case-sensitive por `.startsWith()` — `"Kit:123"` cai em `not-kit` (não
 * `kit-malformed`), silenciosamente tratado como origem Beehiiv; isso é
 * intencional (o produtor único, `sync-kit-inactive-to-brevo.ts`, sempre
 * escreve o prefixo em minúsculas via `KIT_ORIGIN_ID_PREFIX`, ver fix D) mas
 * é uma armadilha se algum futuro produtor variar o case — coberto por
 * teste (`test/evaluate-brevo-diaria-kit-self-confirm-6340.test.ts`).
 */
const KIT_SUBSCRIBER_ID_RE = /^[0-9]+$/;

/**
 * #10437 — id do subscriber Kit de um contato de origem `kit-sem-abertura:`.
 * `undefined` pra qualquer outra origem. Sufixo malformado devolve `0` (não
 * `undefined`): o contato continua reconhecido como kit-sem-abertura — nunca
 * cai no caminho Beehiiv —, e a remoção da tag recusa o id inválido, deixando
 * o contato `in_brevo` (fail-safe).
 */
export function parseKitSemAberturaSubscriberId(beehiivSubscriptionId: string): number | undefined {
  if (!beehiivSubscriptionId.startsWith(ORIGIN_PREFIX.KIT_SEM_ABERTURA)) return undefined;
  const raw = beehiivSubscriptionId.slice(ORIGIN_PREFIX.KIT_SEM_ABERTURA.length);
  return KIT_SUBSCRIBER_ID_RE.test(raw) && Number(raw) > 0 ? Number(raw) : 0;
}

/**
 * #10437 — "promoção" de volta pro Kit de um contato `kit-sem-abertura:`:
 * remove a tag `envio-brevo` e RELÊ as tags do assinante (o 2xx do DELETE não
 * é prova, ver `untagSubscriber`). Injetável em teste via `deps`.
 */
export async function removeKitEnvioBrevoTag(params: {
  subscriberId: number;
  kitApiKey: string | undefined;
  resolveTagId: () => Promise<number | null>;
  deps?: {
    untag: (tagId: number, subscriberId: number, apiKey: string) => Promise<void>;
    listTags: (subscriberId: number, apiKey: string) => Promise<KitTag[]>;
  };
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { subscriberId, kitApiKey } = params;
  if (!kitApiKey) return { ok: false, reason: "KIT_API_KEY ausente" };
  if (!Number.isInteger(subscriberId) || subscriberId <= 0) return { ok: false, reason: "id de subscriber Kit malformado na origem" };
  const deps = params.deps ?? {
    untag: (tagId: number, id: number, apiKey: string) => untagSubscriber(tagId, id, { apiKey }),
    listTags: (id: number, apiKey: string) => listSubscriberTags(id, { apiKey }),
  };
  try {
    const tagId = await params.resolveTagId();
    if (tagId === null) return { ok: false, reason: `tag ${KIT_ENVIO_BREVO_TAG_NAME} não existe no Kit` };
    try {
      await deps.untag(tagId, subscriberId, kitApiKey);
    } catch (e) {
      // 404 = a tag já não está no assinante (ex.: rodada anterior removeu e
      // caiu antes de desvincular da Brevo). Não é erro: a releitura abaixo é
      // quem decide, como em qualquer outro caso.
      if (!(e instanceof KitApiError && e.status === 404)) throw e;
    }
    const tags = await deps.listTags(subscriberId, kitApiKey);
    if (tags.some((t) => t.id === tagId)) return { ok: false, reason: "releitura ainda mostra a tag" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/** #10557 — I/O da remoção da tag `envio-brevo` (ver `removeKitEnvioBrevoTag`). */
export interface KitEnvioBrevoTagDeps {
  findTagId: (apiKey: string) => Promise<number | null>;
  untag: (tagId: number, subscriberId: number, apiKey: string) => Promise<void>;
  listTags: (subscriberId: number, apiKey: string) => Promise<KitTag[]>;
}

export interface UnsubscribeKitSemAberturaDeps {
  unsubscribe: (subscriberId: number, apiKey: string) => Promise<void>;
  /** GET singular — `state` do assinante depois do descadastro. */
  getState: (subscriberId: number, apiKey: string) => Promise<string>;
}

/**
 * #10437 — propaga pro Kit a saída terminal na Brevo de um contato
 * `kit-sem-abertura:` (descadastro, bounce/bloqueio, supressão por baixa
 * abertura): `POST /v4/subscribers/{id}/unsubscribe` + releitura pelo GET
 * singular. Confirmado = `state` diferente de `active` (já `cancelled`/
 * `bounced`/`complained` antes também conta: a pessoa não recebe mais nada do
 * Kit). Nunca lança.
 */
export async function unsubscribeKitSemAbertura(params: {
  subscriberId: number;
  kitApiKey: string | undefined;
  deps?: UnsubscribeKitSemAberturaDeps;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { subscriberId, kitApiKey } = params;
  if (!kitApiKey) return { ok: false, reason: "KIT_API_KEY ausente — descadastro no Kit não propagado" };
  if (!Number.isInteger(subscriberId) || subscriberId <= 0) return { ok: false, reason: "id de subscriber Kit malformado na origem" };
  const deps = params.deps ?? {
    unsubscribe: (id: number, apiKey: string) => unsubscribeKitSubscriber(id, { apiKey }),
    getState: async (id: number, apiKey: string) => (await getSubscriberById(id, { apiKey })).state,
  };
  try {
    const before = await deps.getState(subscriberId, kitApiKey);
    if (before !== "active") return { ok: true };
    await deps.unsubscribe(subscriberId, kitApiKey);
    const after = await deps.getState(subscriberId, kitApiKey);
    if (after === "active") return { ok: false, reason: "releitura do Kit ainda mostra state=active (2xx não é prova)" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `descadastro no Kit falhou: ${(e as Error).message}` };
  }
}

export function parseKitSubscriberId(beehiivSubscriptionId: string): KitOriginParseResult {
  if (!beehiivSubscriptionId.startsWith(KIT_ORIGIN_ID_PREFIX)) return { kind: "not-kit" };
  const raw = beehiivSubscriptionId.slice(KIT_ORIGIN_ID_PREFIX.length);
  if (!KIT_SUBSCRIBER_ID_RE.test(raw)) return { kind: "kit-malformed", raw };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return { kind: "kit-malformed", raw };
  return { kind: "kit-valid", id };
}

/**
 * Releitura pós-supressão (#4398 review: `suppressInBrevo`/`unlinkFromBrevoList`
 * dependiam só do PUT não lançar, diferente de `ingestContactToBrevo`,
 * que sempre relê antes de confiar no sucesso —
 * precedente documentado: a Beehiiv já aceitou um PATCH com 200 ignorando a
 * escrita silenciosamente, ver `sync-apoio-nivel-beehiiv.ts`). Como
 * `applyEvaluation` move o contato pra um status TERMINAL (`suppressed`) que
 * o loop nunca mais reavalia, uma falha silenciosa aqui seria permanente —
 * `true` só se `emailBlacklisted` estiver confirmado E o contato não constar
 * mais na lista (`listId`). O caller mantém o contato em `in_brevo`
 * (fail-safe) se isto retornar
 * `false`.
 */
export async function verifySuppressedInBrevo(apiKey: string, listId: number, email: string): Promise<boolean> {
  const res = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
  if (res.status !== 200) return false;
  const blacklisted = res.body?.emailBlacklisted === true;
  const listIds: unknown = res.body?.listIds;
  const stillInList = Array.isArray(listIds) && listIds.includes(listId);
  return blacklisted && !stillInList;
}

/**
 * #11294 item 3 — releitura depois do `unlinkFromBrevoList` da premissa B
 * (kit-sem-abertura aguardando o frio): ali não há blacklist, então
 * `verifySuppressedInBrevo` não serve. `true` só com 200 e o contato fora de
 * `listId` (com `listIds` legível); qualquer outra resposta ⇒ `false` (o
 * caller mantém in_brevo).
 */
export async function verifyUnlinkedFromBrevoList(apiKey: string, listId: number, email: string): Promise<boolean> {
  const res = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
  if (res.status !== 200) return false;
  const listIds: unknown = res.body?.listIds;
  return Array.isArray(listIds) && !listIds.includes(listId);
}

// ── reconciliação de órfãos (#4579) ────────────────────────────────────────

interface BrevoListContactsPage {
  contacts?: Array<{ email?: string }>;
}

/**
 * I/O — todos os e-mails vinculados a uma lista Brevo, paginado
 * (`GET /contacts/lists/{listId}/contacts`, mesmo endpoint/paginação de
 * `inject-poll-token-brevo.ts::iterateListContacts` — não reusado diretamente
 * porque não é exportado de lá, e este caller só precisa do e-mail, não
 * `id`/`attributes`). Falha alto em qualquer status != 200 (mesma disciplina
 * do #4532 documentada no cabeçalho de `iterateListContacts`) — uma resposta
 * 404/403/5xx NUNCA é tratada como "lista vazia", que produziria um
 * falso-negativo silencioso ("zero órfãos") quando na verdade a chamada
 * falhou.
 */
export async function fetchBrevoListEmails(apiKey: string, listId: number): Promise<string[]> {
  const limit = 50;
  let offset = 0;
  const emails: string[] = [];
  for (;;) {
    const { status, body } = await brevoGet(apiKey, `/contacts/lists/${listId}/contacts?limit=${limit}&offset=${offset}`);
    if (status !== 200) {
      throw new Error(
        `GET /contacts/lists/${listId}/contacts (offset=${offset}) retornou status ${status} — abortando ` +
          "reconciliação de órfãos (#4579, nunca trata resposta não-200 como lista vazia).",
      );
    }
    const contacts = (body as BrevoListContactsPage).contacts ?? [];
    for (const c of contacts) {
      if (c.email) emails.push(c.email);
    }
    if (contacts.length < limit) break;
    offset += limit;
  }
  return emails;
}

/**
 * Pura — diff entre os e-mails vinculados à lista Brevo (fonte de verdade) e
 * o store local (`store.contacts`, QUALQUER status — um contato já
 * `promoted_beehiiv`/`suppressed`/`unsubscribed` também conta como
 * "conhecido", mesmo que o `unlinkFromBrevoList` correspondente tenha
 * falhado silenciosamente e ele ainda apareça vinculado na Brevo). Retorna
 * só os e-mails presentes na Brevo que NUNCA foram ingeridos no store — o
 * caso do #4579 (`contato.orfao2@…`: vinculado à lista, recebendo
 * envios, mas ausente de `contacts.json` inteiro, então `runEvaluation`
 * nunca o avalia, já que `main()` só itera `status === "in_brevo"`).
 *
 * Mesmo espírito de `checkContactCountReconciliation`
 * (`publish-daily-brevo.ts`, #4532) — a "função irmã" citada na issue — mas
 * do lado da avaliação/supressão, não do envio: aquela função ABORTA o envio
 * quando a enumeração diverge da contagem da lista; esta função nunca aborta
 * nada, só REPORTA — a ação correta (adicionar retroativamente vs. remover
 * da lista) é decisão do editor caso a caso (#4579 item 1), não algo que
 * este guard deva resolver sozinho.
 *
 * Dedup do input pelo e-mail normalizado — a mesma pessoa não conta 2x mesmo
 * que a API devolva a mesma linha em páginas adjacentes (raro, mas o dedup é
 * gratuito e evita relatar o mesmo órfão >1x).
 *
 * `EDITOR_SEED_EMAILS` (sonda de inbox placement por provedor,
 * `platform.config.json > brevo_diaria.note`) fica deliberadamente vinculada
 * à lista 7 sem nunca ser ingerida por `sync-pending-to-brevo.ts` — sem essa
 * exclusão, o guard flagaria os mesmos 5 e-mails como órfãos TODO dia,
 * diluindo o sinal de alerta pra quando um órfão de verdade aparecer (achado
 * do self-review, #4579).
 */
export function findOrphanContacts(
  brevoListEmails: string[],
  store: BrevoDiariaStore,
  expectedNonStoreEmails: readonly string[] = EDITOR_SEED_EMAILS,
): string[] {
  const known = new Set([...store.contacts.map((c) => c.email), ...expectedNonStoreEmails.map((e) => normalizeEmail(e))]);
  const seen = new Set<string>();
  const orphans: string[] = [];
  for (const raw of brevoListEmails) {
    const email = normalizeEmail(raw);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    if (!known.has(email)) orphans.push(email);
  }
  return orphans;
}

/**
 * Pura — diff no sentido OPOSTO de `findOrphanContacts` (#4982): em vez de
 * achar e-mails na lista Brevo ausentes do store, acha `seedEmails`
 * (default `EDITOR_SEED_EMAILS`) ausentes da lista Brevo — a sonda de
 * deliverability caiu da lista sem que ninguém percebesse (achado da issue:
 * 2 dos 5 já sumiram silenciosamente). Normaliza (case/trim) antes de
 * comparar, mesmo critério de `findOrphanContacts`/`normalizeEmail`. Ordem
 * do retorno segue a ordem de `seedEmails`, não a da lista Brevo.
 */
export function findMissingSeedEmails(
  brevoListEmails: string[],
  seedEmails: readonly string[] = EDITOR_SEED_EMAILS,
): string[] {
  const present = new Set(brevoListEmails.map((e) => normalizeEmail(e)).filter(Boolean));
  const missing: string[] = [];
  for (const raw of seedEmails) {
    const email = normalizeEmail(raw);
    if (email && !present.has(email)) missing.push(email);
  }
  return missing;
}

export interface OrphanReconciliationSummary {
  brevoListCount: number;
  orphanEmails: string[];
  /** #4982 — `EDITOR_SEED_EMAILS` esperados na lista Brevo mas ausentes (sonda caiu). */
  missingSeedEmails: string[];
}

/**
 * I/O — orquestra a reconciliação de órfãos (#4579): busca a lista Brevo
 * inteira (`fetchBrevoListEmails`), calcula o diff puro (`findOrphanContacts`)
 * contra o store dado, e LOGA o resultado através do `log` injetado (mesmo
 * padrão de logging estruturado do resto do arquivo) — NUNCA escreve no
 * store; a persistência de uma correção (adicionar/remover) é sempre ação
 * manual separada do editor. Chamada por `main()` ANTES da avaliação normal,
 * best-effort (ver `main()` — se a chave Brevo estiver ausente, o caller
 * pula esta chamada inteiramente; se a chamada lançar, o caller loga um
 * warning e segue pra avaliação normal sem abortar o run).
 */
export async function reconcileStoreWithBrevoList(params: {
  brevoApiKey: string;
  listId: number;
  store: BrevoDiariaStore;
  log: (msg: string) => void;
}): Promise<OrphanReconciliationSummary> {
  const { brevoApiKey, listId, store, log } = params;
  const brevoListEmails = await fetchBrevoListEmails(brevoApiKey, listId);
  const orphanEmails = findOrphanContacts(brevoListEmails, store);
  if (orphanEmails.length > 0) {
    log(
      `ALERTA reconciliação (#4579): ${orphanEmails.length} contato(s) vinculado(s) à lista Brevo ${listId} ` +
        `MAS AUSENTE(S) do store local (${store.contacts.length} contato(s) rastreado(s) no total) — nunca ` +
        `avaliado(s) pra promoção/supressão: ${orphanEmails.join(", ")}. Store NÃO modificado automaticamente — ` +
        "decisão de adicionar retroativamente (ou remover da lista) é do editor, caso a caso (#4579 item 1).",
    );
  } else {
    log(
      `reconciliação (#4579): ${brevoListEmails.length} contato(s) na lista Brevo ${listId}, nenhum órfão — store consistente.`,
    );
  }

  // #4982 — sentido OPOSTO: EDITOR_SEED_EMAILS esperados na lista Brevo mas
  // ausentes (a sonda de deliverability caiu sem detecção, já aconteceu com
  // 2 dos 5). Alerta apenas — nunca reingere sozinho (decisão do editor, ver
  // docstring do módulo).
  const missingSeedEmails = findMissingSeedEmails(brevoListEmails);
  if (missingSeedEmails.length > 0) {
    log(
      `ALERTA reconciliação (#4982): ${missingSeedEmails.length} EDITOR_SEED_EMAILS ausente(s) da lista Brevo ` +
        `${listId} — sonda de deliverability cross-provedor comprometida: ${missingSeedEmails.join(", ")}. ` +
        "Readicionar manualmente na lista Brevo (os seeds ficam fora do store/CSV import por desenho, #4982) " +
        "— este guard só alerta, nunca reingere sozinho.",
    );
  } else {
    log(`reconciliação de seeds (#4982): ${EDITOR_SEED_EMAILS.length} EDITOR_SEED_EMAILS presentes na lista Brevo ${listId}.`);
  }

  return { brevoListCount: brevoListEmails.length, orphanEmails, missingSeedEmails };
}

// ── orquestração testável (#4398 review — pr-test-analyzer: main() precisa
// de uma função extraída pra ser testável sem mockar env/platform.config.json
// inteiros) ─────────────────────────────────────────────────────────────

export interface RunEvaluationParams {
  contacts: BrevoDiariaContact[];
  store: BrevoDiariaStore;
  push: boolean;
  publicationId: string;
  beehiivApiKey: string;
  /** Só obrigatória quando `push=true` (mesmo contrato do main() original). */
  brevoApiKey?: string;
  listId: number;
  log: (msg: string) => void;
  /**
   * Obrigatória quando `push === true` (promoção por score, #6339). Desde
   * #6340 item 4, também consultada (sempre, independente de `push`) pelo
   * Passo 0
   * (descadastro nativo de contato de origem Kit — fix B) e pela
   * auto-confirmação de contatos de origem Kit (Passo 1) — mas
   * `runEvaluation` em si NUNCA lança na ausência: degrada pra "ainda não
   * decidido nesta rodada" com log de warn e incrementa `kitAutoConfirmSkipped`
   * (ver `RunEvaluationResult`), porque dry-run local sem `KIT_API_KEY` não
   * pode abortar a rodada inteira DENTRO de `runEvaluation`. `main()` exige a
   * key em todo `--push`.
   */
  kitApiKey?: string;
  /**
   * #6705 — instrumentação (medição, NUNCA correção) da janela de
   * duplicidade Kit×Brevo: chamada toda vez que este `runEvaluation`
   * detecta, em `push`, um contato já `active` no Kit — a saída REAL da
   * fila (não a confirmação em si, que este processo não observa
   * diretamente). Opcional e OMITIDA por padrão: sem isto, nenhuma linha é
   * gravada (nenhum efeito colateral em disco além dos já existentes) —
   * mantém a suíte de testes livre de I/O de arquivo. `main()` injeta a
   * implementação de produção (`appendBrevoKitDuplicateWindowLog`,
   * `lib/brevo-kit-duplicate-window.ts`).
   */
  appendDuplicateWindowLog?: (entry: BrevoKitDuplicateWindowEntry) => void;
  /**
   * #10437 — linha append-only (`data/brevo-diaria/kit-sem-abertura-log.jsonl`)
   * pra cada saída terminal de um contato `kit-sem-abertura:` propagada pro
   * Kit (descadastro confirmado). Omitida ⇒ nenhuma linha gravada (suíte sem
   * I/O de arquivo); `main()` injeta a de produção.
   */
  appendKitSemAberturaLog?: (line: string) => void;
  /** #16442 — webhooks `activate` do Kit (default: store local). */
  readKitActivations?: ReadKitActivations;
  /** #16442 — cancelamentos vistos no Kit (default: store local e snapshots). */
  readKitCancellations?: ReadKitCancellations;
  /** #16442 — lista local de quem ficou sem decisão. Ausente ⇒ não registra. */
  registrarKitAmbiguo?: RegistrarAmbiguo;
  /** `--max-unsubs`: teto de pedidos de saída descadastrados no Kit por execução. */
  maxUnsubs?: number;
  /** `--only-ids-kit-sem-abertura`: só estes ids do Kit são descadastrados por pedido. */
  onlyIdsKitSemAbertura?: ReadonlySet<number>;
  /** #17284 — quem ficou fora de uma liberação por lista. Ausente ⇒ sem retenção. */
  retencaoDescadastro?: RetencaoStore;
  /** #10437 — injetável em teste; default = POST unsubscribe + GET singular no Kit. */
  unsubscribeKitSemAberturaDeps?: UnsubscribeKitSemAberturaDeps;
  /**
   * #10557 — remoção da tag `envio-brevo` no Kit (promoção de um
   * `kit-sem-abertura:` e desfazer a movimentação de quem já estava
   * blacklisted). Injetável em teste; default = `findTagIdByName` +
   * `untagSubscriber` + `listSubscriberTags` reais.
   */
  kitEnvioBrevoTagDeps?: KitEnvioBrevoTagDeps;
  /**
   * #9835 — id do designer form de DOI do Kit (`platform.config.json` →
   * `kit.doiFormId`), usado pra reenviar o double opt-in a quem qualifica
   * por abertura mas está `inactive` no Kit (ver `shouldResendKitDoi`).
   * Omitido (default, e toda a suíte pré-#9835): nenhum reenvio, só a espera
   * passiva do #8728. Id de form de sistema: reenvio desligado na rodada, com
   * um único warn (nunca N falhas por contato). `main()` passa o valor do
   * config e avisa se ele faltar com backend kit.
   */
  kitDoiFormId?: string;
  /**
   * #9986 — id do 2º designer form de DOI (`platform.config.json` →
   * `kit.doiResendFormId`), usado só pra quem já respondeu 200 no
   * `kitDoiFormId` (ver `doiResendTargetForm`). Omitido: comportamento
   * pré-#9986 (o noop segue tentando o form principal). Ignorado com warn se
   * for form de sistema ou igual ao `kitDoiFormId`.
   */
  kitDoiResendFormId?: string;
  /**
   * #11226 — início do regime SEMANAL (`brevo_diaria.semanal.desde`, ms).
   * Presente ⇒ a decisão de cada contato usa `classifyBrevoDiariaSemanalAction`
   * (clique promove na hora; abertura > 51% em >= 3 semanais; supressão por
   * 12/4 semanais seguidas sem sinal). Ausente (default, toda a suíte
   * anterior) ⇒ score por taxa de sempre.
   */
  semanalDesdeMs?: number;
  /** #16244 — apoiadores que a supressão por score não alcança. O `main()`
   *  sempre passa (`loadApoiadoresAtivos`); `ok: false` bloqueia toda supressão. */
  apoiadores: ProtecaoApoio;
  /**
   * #11420 — ids das campanhas de TERÇA da semanal dividida (`terca_campaign_id`
   * de `_internal/brevo-diaria-published.json`, `collectTercaCampaignIds`). Só
   * envio de terça com id aqui conta como semanal do grupo "terça"; ausente ⇒
   * nenhuma terça conta (direção que não suprime).
   */
  semanalTercaCampaignIds?: ReadonlySet<number>;
  /** #11226 — relógio injetável do score semanal (maturação). Default `Date.now()`. */
  nowMs?: number;
  /** #16457 — espera das repetições de leitura, injetável para teste. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * #11226 — form de SISTEMA do Kit que promove `inactive` a `active` sem
   * e-mail (o mesmo `KIT_ACTIVATE_FORM_ID` do worker `reativar`, #8194,
   * medido em 16/09/2026). Usado SÓ na ida pro Kit por CLIQUE na Brevo
   * (consentimento explícito, decisão do editor). Ausente ⇒ o clique cai no
   * caminho de sempre (reenvio do DOI).
   */
  kitActivateFormId?: string;
  /** #11226 — vínculo ao form de ativação; injetável em teste (default: POST real). */
  activateKitViaForm?: (formId: string, subscriberId: number, apiKey: string) => Promise<void>;
  /** #16499 — registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. Lança se ilegível. */
  forgetGuard?: () => ForgetGuard;
  /**
   * #11221 — `parseKitFrio(...).fullyOn` (flags do frio + segmento da diária
   * confirmado). Só com `true` a supressão de um `kit-sem-abertura:` o devolve
   * ao Kit com `frio`; ausente/`false` ⇒ premissa B (sai só da lista Brevo,
   * fica `active` no Kit com `envio-brevo`, store
   * `kit_sem_abertura_aguardando_frio`).
   */
  kitFrioFullyOn?: boolean;
  /**
   * #11221 — devolução de um `kit-sem-abertura:` ao Kit com a tag `frio`
   * (substitui o descadastro no Kit na supressão por score). Injetável em
   * teste; default = `findTagIdByName` + `tagSubscriber` + `listSubscriberTags`.
   */
  kitFrioTagDeps?: KitFrioTagDeps;
}

/**
 * #11420 — ids das campanhas de TERÇA da semanal dividida (#11286), lidos do
 * `terca_campaign_id` de `_internal/brevo-diaria-published.json` de cada
 * edição (layouts flat e nested, `enumerateEditionDirs`). É o que separa a
 * terça da semanal dividida de um envio de terça qualquer (transição #10533,
 * `--fora-da-segunda`) no score semanal. Pasta ausente ou state ilegível ⇒
 * aquela terça fora: nenhuma terça conta, a direção que não suprime ninguém antes da hora.
 */
export function collectTercaCampaignIds(editionsDir: string, log: (m: string) => void = () => {}): Set<number> {
  const ids = new Set<number>();
  for (const dir of enumerateEditionDirs(editionsDir).values()) {
    try {
      const id = readBrevoDiariaPublished(dir)?.terca_campaign_id;
      if (typeof id === "number") ids.add(id);
    } catch (e) {
      // #16446: só informa o score; edição ilegível não conta (não suprime ninguém).
      log(`AVISO (#16446): ${(e as Error).message}`);
    }
  }
  log(`semanal dividida (#11420): ${ids.size} campanha(s) de terça registrada(s) contam como semanal do grupo terça.`);
  return ids;
}

/**
 * #11226 — `semanalDesdeMs` do `runEvaluation`: só com o modo EFETIVO
 * semanal (`resolveBrevoEffectiveMode`, a mesma regra do envio). Na
 * transição (#10533), a Brevo segue diária e o score por taxa vale: pontuar
 * por semanal ali contaria diárias e suprimiria em semanas.
 */
export function evaluateSemanalDesdeMs(
  semanal: ReturnType<typeof parseBrevoDiariaSemanal>,
  contacts: readonly BrevoDiariaContact[],
  log: (msg: string) => void = () => {},
): number | undefined {
  const eff = resolveBrevoEffectiveMode(semanal, countKitSemAberturaInBrevo(contacts, ORIGIN_PREFIX.KIT_SEM_ABERTURA));
  if ("error" in eff) return undefined;
  if (eff.mode === "diaria") {
    if (eff.warning) log(`warn: ${eff.warning} Score por taxa (diário) nesta rodada.`);
    return undefined;
  }
  return eff.desdeMs;
}

/** #11221 — I/O da tag `frio` (aplicar + reler). */
export interface KitFrioTagDeps {
  findTagId: (apiKey: string) => Promise<number | null>;
  tag: (tagId: number, subscriberId: number, apiKey: string) => Promise<void>;
  listTags: (subscriberId: number, apiKey: string) => Promise<KitTag[]>;
}

/**
 * #11226 — ativa no Kit um assinante `inactive` pelo form de SISTEMA (sem
 * e-mail de confirmação; mesmo caminho do clique com token no worker
 * `reativar`, #8194). Só pra quem CLICOU na Brevo. Lança em HTTP não-2xx.
 */
export async function activateKitSubscriberViaSystemForm(formId: string, subscriberId: number, apiKey: string): Promise<void> {
  const res = await fetch(`${kitApiBase()}/forms/${encodeURIComponent(formId)}/subscribers/${subscriberId}`, {
    method: "POST",
    headers: { "X-Kit-Api-Key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ referrer: "https://reativar.diar.ia.br/?utm_source=brevo-diaria&utm_medium=email&utm_campaign=semanal-clique" }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`POST /forms/${formId}/subscribers/${subscriberId} falhou (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
  await res.body?.cancel().catch(() => {});
}

/**
 * #11221 — devolve ao Kit, com a tag `frio`, um contato `kit-sem-abertura:`
 * que a supressão por score tiraria da Brevo. NUNCA descadastra no Kit
 * (decisão do editor: silêncio não é descadastro). Ordem: `frio` aplicada e
 * relida ANTES de tirar `envio-brevo` (se cair no meio, a pessoa fica com as
 * duas tags — fora da diária e na semanal —, nunca sem canal).
 */
export async function returnKitSemAberturaToFrio(params: {
  subscriberId: number;
  kitApiKey: string | undefined;
  /** `parseKitFrio().fullyOn` — sem isto nunca aplica `frio` (premissa B do review). */
  frioFullyOn: boolean;
  frioDeps?: KitFrioTagDeps;
  removeEnvioBrevoTag: (subscriberId: number) => Promise<{ ok: true } | { ok: false; reason: string }>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { subscriberId, kitApiKey } = params;
  if (!params.frioFullyOn) return { ok: false, reason: "kit.frio não está plenamente ligado — frio não aplicado" };
  if (!kitApiKey) return { ok: false, reason: "KIT_API_KEY ausente" };
  if (!Number.isInteger(subscriberId) || subscriberId <= 0) return { ok: false, reason: "id de subscriber Kit malformado na origem" };
  const deps: KitFrioTagDeps = params.frioDeps ?? {
    findTagId: (apiKey) => findTagIdByName(KIT_FRIO_TAG_NAME, { apiKey }),
    tag: (tagId, id, apiKey) => tagSubscriber(tagId, id, { apiKey }),
    listTags: (id, apiKey) => listSubscriberTags(id, { apiKey }),
  };
  try {
    const tagId = await deps.findTagId(kitApiKey);
    if (tagId === null) return { ok: false, reason: `tag ${KIT_FRIO_TAG_NAME} não existe no Kit` };
    await deps.tag(tagId, subscriberId, kitApiKey);
    const tags = await deps.listTags(subscriberId, kitApiKey);
    if (!tags.some((t) => t.id === tagId)) return { ok: false, reason: `releitura não mostra a tag ${KIT_FRIO_TAG_NAME} (2xx não é prova)` };
  } catch (e) {
    return { ok: false, reason: `tag ${KIT_FRIO_TAG_NAME}: ${(e as Error).message}` };
  }
  return params.removeEnvioBrevoTag(subscriberId);
}

/**
 * Contadores desta rodada — NÃO são uma partição exaustiva/mutuamente
 * exclusiva do total de contatos processados, apesar do que os nomes
 * sugerem (achado opcional #4476, type-design-analyzer): um mesmo contato
 * pode incrementar `promoted`/`suppressed` E `failed` no mesmo run (ex: a
 * avaliação decide `promote_to_beehiiv`, incrementa `promoted`, mas a
 * verificação pós-escrita falha — incrementa `failed` TAMBÉM e reverte pra
 * `keep` no store; ver o teste "push: suppress cuja releitura NÃO confirma"
 * em `test/evaluate-brevo-diaria-4266.test.ts`, que confirma
 * `suppressed===1` E `failed===1` no MESMO resultado). Somar todos os campos
 * não bate com `contacts.length`.
 */
export interface RunEvaluationResult {
  store: BrevoDiariaStore;
  /** #4476 item 7 — descadastro nativo detectado (saída terminal distinta de `suppressed`). */
  unsubscribedNative: number;
  /**
   * #4633, subconjunto de `unsubscribedNative` (silent-failure-hunter, review
   * do #4650) — quantos desses descadastros nativos foram resolvidos via 404
   * PERMANENTE da Beehiiv (`resolution_reason: "native_unsubscribe_beehiiv_404"`)
   * em vez da confirmação normal (`verifyUnsubscribedInBeehiiv` mostrando
   * `"inactive"`). Sem este campo separado, os dois caminhos incrementam o
   * mesmo `unsubscribedNative` e a distinção só sobrevive per-contato em
   * `resolution_reason` — fácil de perder entre muitos contatos, minando o
   * próprio objetivo de auditabilidade que o #4633 promete.
   */
  unsubscribedNativeBeehiivNotFound: number;
  /** #5351 Parte B — `emailBlacklisted` sem `userUnsubscription` (bounce ou
   * ação admin-side), 4ª saída terminal puramente local (nunca escreve na
   * Beehiiv). */
  bouncedNative: number;
  /** #10666 — mesma saída local `bounced` de `bouncedNative`, mas por
   * reclamação de spam (`resolution_reason: "native_complaint"`). Contada à
   * parte (NÃO entra em `bouncedNative`) porque é sinal de reputação. */
  complainedNative: number;
  selfConfirmed: number;
  promoted: number;
  suppressed: number;
  /** #16244 — supressões por score que viraram `keep` (contadas em `kept`). */
  keptApoiador: number;
  keptApoiosIndisponiveis: number;
  kept: number;
  /**
   * Conta QUALQUER anomalia por contato: falha transitória de API (checagem
   * de estado Brevo, checagem de status Beehiiv, checagem de status Kit —
   * #6340 item 4 — id malformado incluso, promoção, supressão) OU
   * verificação pós-escrita que não confirma (mantido em `in_brevo` por
   * fail-safe). Nunca um não-evento silencioso (#738) — o caller (main())
   * usa isto pra decidir o exit code. **Exceção deliberada**: `kitApiKey`
   * ausente pra um contato de origem Kit NUNCA conta aqui — ver
   * `kitAutoConfirmSkipped` abaixo, que é o contador dedicado desse caso
   * (fix A, review pós-merge do #6340 item 4).
   */
  failed: number;
  /**
   * #6340 item 4 fix A (review pós-merge) — quantos contatos de origem Kit
   * NÃO puderam ter a auto-confirmação decidida nesta rodada por
   * `kitApiKey` ausente (Passo 0 e Passo 1). Contador SEPARADO de `failed`
   * de propósito: isto não é uma falha transitória de API nem um dado
   * corrompido — é uma precondição de ambiente ausente (mesmo espírito da
   * exceção documentada em `failed` acima), mas ainda assim PRECISA ser
   * visível pro caller: antes deste fix, `kitApiKey` ausente em `push:true`
   * fazia TODO contato `kit:` cair neste ramo silenciosamente — `exitCode` 0,
   * nenhum contador
   * incrementado, contato preso `in_brevo` indefinidamente sem que nenhum
   * monitor de cron percebesse (exatamente o envio duplicado Kit+Brevo que o
   * item 4 existe pra impedir). `main()` agora (a) exige `KIT_API_KEY`
   * em todo `--push`, e (b) trata
   * `kitAutoConfirmSkipped > 0` como saída não-zero (mesmo caminho de
   * `failed > 0`) pro caso em que a rodada roda mesmo assim (dry-run, ou uma
   * 2ª rodada concorrente sem a env var) — "algo não pôde ser confirmado"
   * precisa aparecer em cron, não só "algo falhou".
   */
  kitAutoConfirmSkipped: number;
  /**
   * #10536 — contatos `kit-sem-abertura:` `emailBlacklisted` na Brevo sem
   * evento de blacklist posterior ao `added_at`: o bloqueio já existia quando
   * o sync os moveu. Nunca descadastra no Kit (lá não tem volta). Desde o
   * #10557, em `push`, a movimentação é DESFEITA (ver
   * `kitSemAberturaBlacklistReverted`); a que não pôde ser desfeita entra
   * também em `failed` (exit code não-zero), nunca fica só no log.
   */
  kitSemAberturaPreexistingBlacklist: number;
  /**
   * #10557 — subconjunto de `kitSemAberturaPreexistingBlacklist` cuja
   * movimentação foi desfeita nesta rodada: tag `envio-brevo` removida no Kit
   * (confirmada por releitura), contato desvinculado da lista Brevo e gravado
   * `converted_to_kit` (motivo `kit_sem_abertura_preexisting_blacklist`). Ele
   * volta a receber a diária pelo Kit.
   */
  kitSemAberturaBlacklistReverted: number;
  /** #16442 — pulados sem escrita (ambíguos). */
  kitSemAberturaOptOutAmbiguous: number;
  /**
   * #10568 — contatos `kit-sem-abertura:` `emailBlacklisted` com evento de
   * blacklist SEM data legível (e nenhum evento datado posterior à entrada).
   * Ambíguo: nem descadastra no Kit nem desfaz a movimentação — fica
   * `in_brevo` (sem envio por nenhum dos lados, a direção segura) e o warn
   * pede checagem manual. Não conta em `failed`: retentar não muda o dado.
   */
  kitSemAberturaBlacklistUndated: number;
  /**
   * #8728 — quantos contatos seriam promovidos pro Kit (threshold de
   * score) mas já existem lá em estado
   * NÃO-`active` (`inactive`/`cancelled`/`bounced`/`complained`) — a
   * promoção por API foi PULADA (nunca reativa por consentimento, ver
   * `decideKitPromotionAction`) e o contato PERMANECE `in_brevo`, aguardando
   * a auto-confirmação (Passo 1) resolver se/quando a pessoa confirmar o
   * double opt-in por conta própria. Contador SEPARADO de `failed` de
   * propósito: não é uma falha transitória de API nem dado corrompido — é
   * um estado esperado que `brevo-diaria-stage5-dispatch.ts` NUNCA deve
   * tratar como bloqueio do dispatch (era exatamente esse o bug: 2
   * contatos `inactive` no Kit travando a rodada inteira, ver #8728).
   */
  awaitingKitConfirmation: number;
  /**
   * #11225 — confirmaram o DOI da Beehiiv, mas já existem no Kit em estado
   * não-active (`kept_non_active`): não reativados (#8728), seguem pra
   * avaliação normal. Não é falha.
   */
  beehiivSelfConfirmedAwaitingKit: number;
  /**
   * #9835 — subconjunto de `awaitingKitConfirmation`: contatos `inactive` no
   * Kit que qualificam por abertura e receberam nesta rodada o reenvio do
   * double opt-in (vínculo NOVO ao form DOI, HTTP 201, #9945; não prova
   * entrega do e-mail). Falha no vínculo NÃO entra aqui: conta em `failed`.
   */
  doiResent: number;
  /**
   * #9986 — tentativas de reenvio do DOI que o Kit respondeu 2xx mas não 201
   * (na prática 200, "já vinculado ao form"): nenhum e-mail sai. Sem este
   * contador o resumo dizia "0 com double opt-in reenviado" e os noops só
   * apareciam no log por contato — a feature podia não entregar nada sem
   * ninguém perceber. Disjunto de `doiResent` e de `failed`.
   */
  doiResendNoop: number;
  /**
   * #9986 — subconjunto de `doiResent`: reenvios (HTTP 201) feitos pelo 2º
   * form de DOI (`kitDoiResendFormId`), pra quem já respondia 200 no
   * principal.
   */
  doiResentViaResendForm: number;
  /**
   * #9986 — contatos em que o 2º form de DOI também respondeu 200 nesta
   * rodada: vinculados aos dois forms, estado terminal
   * (`doi_resend_exhausted_at`), nunca mais tentados. Disjunto de
   * `doiResent` e de `failed`.
   */
  doiResendExhausted: number;
  /**
   * #9986 — o 2º form de DOI passou na validação desta rodada (não vazio, não
   * de sistema, diferente do principal) e foi de fato usado. É ele, e não a
   * mera presença de `kitDoiResendFormId` na config, que decide qual aviso de
   * noops presos o resumo imprime (`mensagemDoiNoopResumo`): com um id
   * inválido o runtime ignora o 2º form e os noops ficam presos como antes.
   */
  doiResendFormActive: boolean;
  /**
   * #8753 — contatos `in_brevo` aguardando auto-confirmação no Kit há mais de
   * `AWAITING_KIT_CONFIRMATION_STALE_DAYS`. Sem isto, quem nunca confirma
   * (ex: `inactive` por descadastro no Kit) segue recebendo pela Brevo sem
   * sinal nenhum. Só reporta — tirar da fila é decisão de produto.
   */
  staleAwaitingKitConfirmation: { email: string; since: string; days: number }[];
  /**
   * #8724 — email + motivo de cada incremento de `failed`, na ordem em que
   * ocorreram. Existe porque o `warn:`/`FALHA em` de cada contato já é
   * logado individualmente (via `log()`), mas esse log pode ficar fora da
   * janela de tail que `brevo-diaria-run.ts`/`brevo-diaria-stage5-dispatch.ts`
   * capturam do stderr (8/4 últimas linhas) quando o run tem muitos
   * contatos — 2 falhas em 109 contatos ficam soterradas por logs
   * posteriores. `main()` imprime este array inteiro logo após o resumo,
   * garantindo que sobreviva ao corte de tail mesmo com muitos contatos.
   * Não é 1 entrada por CONTATO, é 1 entrada por INCREMENTO — nos pontos
   * sem `continue` logo após o `failed++` (ex: checagem indisponível no
   * Passo 0/1 que segue pra avaliação normal), o mesmo e-mail pode aparecer
   * 2x se uma 2ª falha ocorrer depois, no Passo 2, pro mesmo contato — mesmo
   * comportamento pré-existente do contador `failed` em si, só que agora
   * visível por e-mail em vez de só na soma.
   */
  failedContacts: FailedContact[];
  /**
   * #12543 — contatos de origem Beehiiv cujo status a Beehiiv não devolveu
   * no Passo 1 (auto-confirmação), com o motivo (429, 5xx, rede). AVISO, não
   * entra em `failed` nem no exit code: a única consequência é adiar a
   * auto-confirmação pra próxima rodada, e o contato segue avaliado pela
   * abertura (Passo 2) nesta. A Beehiiv é só arquivo desde o #11225, e 22
   * 429 dela numa rodada (09/11/2026) reabriram o alarme #6786 com o push
   * concluído. A falha do Passo 0 (contato `emailBlacklisted`) continua em
   * `failed`: ali o contato fica sem decisão nenhuma.
   */
  beehiivStatusUnavailable: { email: string; reason: string }[];
  /**
   * #9291 — quantos incrementos de `failed` vieram de 429 da Kit API que
   * sobreviveu ao retry (`kitFetch` já respeita `Retry-After`). SUBCONJUNTO
   * de `failed` (nunca somado à parte). Contato nessa situação não teve
   * decisão tomada — fica `in_brevo` e é reavaliado na próxima rodada —, então
   * poucos deles não derrubam a unit (ver `resolveEvaluateExitCode`).
   */
  kitRateLimited: number;
  /** #11226 — subconjunto de `promoted`: ida pro Kit decidida por CLIQUE na Brevo (regime semanal). */
  promotedByClick: number;
  /**
   * #11221 — contatos `kit-sem-abertura:` que a supressão por score tiraria da
   * Brevo e que voltaram ao Kit com a tag `frio` (nunca descadastro).
   * Subconjunto de `suppressed`: a decisão foi suprimir, o destino é a semanal
   * do Kit.
   */
  kitSemAberturaReturnedToFrio: number;
  /**
   * #11221 (premissa B) — `kit-sem-abertura:` suprimidos SÓ na Brevo porque
   * `kit.frio` não está plenamente ligado: seguem `active` no Kit com
   * `envio-brevo`, store `kit_sem_abertura_aguardando_frio`. Subconjunto de
   * `suppressed`.
   */
  kitSemAberturaAwaitingFrio: number;
}

/**
 * #8686 — exit code de `main()` quando a avaliação RODOU até o fim
 * (`writeStore()` já aconteceu, se `--push`) mas `failed`/
 * `kitAutoConfirmSkipped` são >0 pra ≥1 contato individual. Distinto de
 * `exit(1)` (erro FATAL/inesperado — `main().catch()`, nunca chegou a
 * `writeStore()`) e de `exit(2)` (precondição/config ausente, nunca
 * começou a avaliar nenhum contato) — ver "### Exit code de falha por
 * contato" no cabeçalho do módulo pro racional completo e o incidente que
 * motivou (edição 260922: 4 promoções não confirmadas abortaram a
 * sequência inteira de `--apply`, deixando a edição sem rascunho Brevo).
 * `brevo-diaria-run.ts` (Passo 1) trata especificamente este código como
 * aviso não-fatal; qualquer outro exit não-zero continua sendo tratado
 * como abort duro por ele.
 */
export const PARTIAL_FAILURE_EXIT_CODE = 3;

/**
 * Pura (#8686) — decide o exit code de `main()` a partir do resultado de
 * `runEvaluation()`. `0` quando nenhum contato teve falha/skip; caso
 * contrário `PARTIAL_FAILURE_EXIT_CODE` (nunca `1` — ver docstring da
 * constante acima pro porquê da distinção). Recebe só os 2 campos que
 * importam pra esta decisão (não o `RunEvaluationResult` inteiro) pra
 * ficar trivial de testar sem construir um resultado completo.
 */
export function resolveEvaluateExitCode(
  result: Pick<RunEvaluationResult, "failed" | "kitAutoConfirmSkipped"> & Partial<Pick<RunEvaluationResult, "kitRateLimited">>,
): number {
  if (result.kitAutoConfirmSkipped > 0) return PARTIAL_FAILURE_EXIT_CODE;
  const rateLimited = Math.min(result.kitRateLimited ?? 0, result.failed);
  // #9291 — falhas que são SÓ 429 esgotado da Kit, em poucos contatos, não
  // derrubam a unit: o contato fica in_brevo sem decisão e volta na próxima
  // rodada (concorrência com kit-roster-ingest). Qualquer outra falha, ou
  // 429 em massa (acima do teto), continua sinalizando exit 3.
  if (result.failed - rateLimited > 0) return PARTIAL_FAILURE_EXIT_CODE;
  if (rateLimited > KIT_RATE_LIMIT_TOLERATED_MAX) return PARTIAL_FAILURE_EXIT_CODE;
  return 0;
}

/**
 * Pura (#12543) — linha de aviso do resumo pros contatos sem status Beehiiv
 * no Passo 1. Diz que não muda o exit code, pra quem lê o log da unit não
 * confundir com as falhas de `detalhe das falhas`.
 */
export function beehiivStatusUnavailableMessage(entries: { email: string; reason: string }[]): string {
  return (
    `warn: ${entries.length} contato(s) sem status Beehiiv no Passo 1 (auto-confirmação adiada pra próxima rodada, ` +
    `avaliado(s) pela abertura nesta; não muda o exit code, #12543): ` +
    entries.map((e) => `${e.email} [${e.reason}]`).join(" | ")
  );
}

/** #9291 — teto de incrementos de `failed` por 429 esgotado da Kit tolerados
 *  sem exit 3. Acima disso o 429 deixa de ser blip de concorrência e vira sinal. */
export const KIT_RATE_LIMIT_TOLERATED_MAX = 25;

/** Entrada de `failedContacts` (#8724); `kitRateLimited` marca 429 esgotado da Kit (#9291). */
export interface FailedContact {
  email: string;
  reason: string;
  kitRateLimited?: boolean;
}

/** #9291 — erro (ou cadeia de `cause`) é um 429 da Kit API. */
export function isKitRateLimitError(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof KitApiError && cur.status === 429) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Roda a avaliação sobre a lista de contatos `in_brevo` já dada (sem I/O de
 * env/config/disco — isso é responsabilidade do `main()`). Falha por contato
 * NUNCA aborta a função inteira: cada contato roda no próprio try/catch,
 * contado em `failed` e logado, seguindo pro próximo — mesmo padrão de
 * `sync-pending-to-brevo.ts`. O `store` retornado acumula todo progresso dos
 * contatos processados com sucesso, mesmo quando outro contato no meio falha.
 */
export async function runEvaluation(params: RunEvaluationParams): Promise<RunEvaluationResult> {
  const {
    contacts,
    push,
    publicationId,
    beehiivApiKey,
    brevoApiKey,
    listId,
    log,
    kitApiKey,
    appendDuplicateWindowLog,
    kitDoiFormId,
    kitDoiResendFormId, // #9986
    appendKitSemAberturaLog,
    readKitActivations = kitActivationsFromStore(),
    readKitCancellations = kitCancellationsFromStore(),
    registrarKitAmbiguo,
    maxUnsubs = MAX_KIT_UNSUBSCRIBES_PER_RUN,
    onlyIdsKitSemAbertura,
    retencaoDescadastro,
    unsubscribeKitSemAberturaDeps,
    kitEnvioBrevoTagDeps,
    semanalDesdeMs, // #11226
    semanalTercaCampaignIds, // #11420
    kitFrioTagDeps, // #11221
  } = params;
  const kitFrioFullyOn = params.kitFrioFullyOn === true; // #11221
  // #11226 — form de ativação (sistema) validado 1x por rodada: precisa ser
  // id numérico e DIFERENTE dos forms de DOI (o form de DOI manda e-mail de
  // confirmação; o de ativação ativa sem e-mail — trocar os dois inverte o
  // efeito em silêncio).
  let kitActivateFormId: string | undefined;
  if (params.kitActivateFormId !== undefined) {
    const id = params.kitActivateFormId.trim();
    if (!/^[0-9]+$/.test(id)) {
      log(`warn: kit.activateFormId inválido (${JSON.stringify(params.kitActivateFormId)}) — ativação por clique desligada nesta rodada (#11226).`);
    } else if (id === kitDoiFormId?.trim() || id === kitDoiResendFormId?.trim()) {
      log(`warn: kit.activateFormId (${id}) igual a um form de DOI — ignorado, ativação por clique desligada nesta rodada (#11226).`);
    } else {
      kitActivateFormId = id;
    }
  }
  let warnedMissingActivateForm = false; // #11226 — aviso único por rodada
  const nowMsForScore = params.nowMs ?? Date.now();
  const activateKitViaForm = params.activateKitViaForm ?? activateKitSubscriberViaSystemForm;
  let promotedByClick = 0; // #11226
  let kitSemAberturaReturnedToFrio = 0; // #11221
  let kitSemAberturaAwaitingFrio = 0; // #11221 premissa B
  // #10437 — saída terminal na Brevo de um contato `kit-sem-abertura:` vale
  // nos DOIS lados ("sai das duas bases"): descadastra no Kit e confirma por
  // releitura. Sem confirmação, o caller mantém o contato `in_brevo` (a
  // próxima rodada retenta) — nunca grava a saída só de um lado.
  const propagateKitSemAberturaExit = async (
    email: string,
    subscriberId: number,
    brevoExit: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const r = await unsubscribeKitSemAbertura({ subscriberId, kitApiKey, deps: unsubscribeKitSemAberturaDeps });
    if (!r.ok) return r;
    try {
      appendKitSemAberturaLog?.(
        formatKitSemAberturaLogLine({
          ts: new Date().toISOString(),
          event: "kit_unsubscribed",
          email: normalizeEmail(email),
          kit_subscriber_id: subscriberId,
          brevo_exit: brevoExit,
        }),
      );
    } catch (e) {
      log(`aviso: ${email} — falha ao gravar o log kit-sem-abertura (${(e as Error).message}); descadastro no Kit já confirmado.`);
    }
    return { ok: true };
  };
  let store = params.store;

  let unsubscribedNative = 0;
  let unsubscribedNativeBeehiivNotFound = 0;
  let bouncedNative = 0;
  let complainedNative = 0; // #10666
  let selfConfirmed = 0;
  let promoted = 0;
  let suppressed = 0;
  let keptApoiador = 0; // #16244
  let keptApoiosIndisponiveis = 0; // #16244
  let kept = 0;
  let failed = 0;
  const stateReadRetry: StateReadRetry = { remaining: STATE_READ_RETRY_BUDGET, sleep: params.sleep }; // #16457
  const failedContacts: FailedContact[] = []; // #8724
  const beehiivStatusUnavailable: { email: string; reason: string }[] = []; // #12543
  let kitAutoConfirmSkipped = 0;
  let kitSemAberturaPreexistingBlacklist = 0; // #10536
  let kitSemAberturaBlacklistReverted = 0; // #10557
  let kitSemAberturaOptOutAmbiguous = 0; // #16442
  let kitSemAberturaBlacklistUndated = 0; // #10568
  let awaitingKitConfirmation = 0; // #8728
  let beehiivSelfConfirmedAwaitingKit = 0; // #11225
  let doiResent = 0; // #9835
  let doiResendNoop = 0; // #9986
  // #10023 — falhas permanentes do reenvio DOI ficam PENDENTES até o fim da
  // rodada: só aí dá pra saber se são do contato ou do form (todas iguais e
  // nenhum 2xx = form inexistente/errado, global). Ver
  // `decideDoiPermanentFailureScope`.
  const pendingDoiPermanentFailures: { email: string; status: number; formId: string }[] = [];
  // #9986 — 2xx por form: com 2 forms de DOI, um 2xx no principal não prova
  // que o 2º existe (e vice-versa).
  const doiResendAttempts2xx = new Map<string, number>();
  let doiResentViaResendForm = 0; // #9986
  let doiResendExhausted = 0; // #9986
  // #9835 review — valida o form de DOI UMA vez por rodada: form de sistema
  // (responde 201 e não envia nada, #7723) desliga o reenvio com um único
  // log alto, em vez de virar N falhas idênticas por contato todo dia.
  let doiFormForResend: string | undefined;
  if (kitDoiFormId !== undefined) {
    const verdict = verificarDoiForm(kitDoiFormId);
    if (verdict.ok) doiFormForResend = verdict.formId;
    else log(`warn: reenvio do double opt-in desligado nesta rodada (#9835): ${mensagemDoiFormInvalido(verdict) ?? "kit.doiFormId vazio"}`);
  }
  // #9986 — 2º form de DOI, só pra quem já respondeu 200 no principal.
  let doiResendFormForNoop: string | undefined;
  if (doiFormForResend !== undefined && kitDoiResendFormId !== undefined && kitDoiResendFormId.trim() !== "") {
    const verdict = verificarDoiForm(kitDoiResendFormId);
    if (!verdict.ok) {
      log(`warn: kit.doiResendFormId ignorado nesta rodada (#9986): ${mensagemDoiFormInvalido(verdict) ?? "vazio"}`);
    } else if (verdict.formId === doiFormForResend) {
      log(`warn: kit.doiResendFormId igual a kit.doiFormId (${verdict.formId}) — ignorado, o 2º form precisa ser outro (#9986).`);
    } else {
      doiResendFormForNoop = verdict.formId;
    }
  }

  // #10437 — id da tag `envio-brevo`, resolvido 1x por rodada e só se algum
  // contato `kit-sem-abertura:` for promovido (`undefined` = não buscado).
  let envioBrevoTagId: number | null | undefined;
  const removeEnvioBrevoTag = (subscriberId: number) =>
    removeKitEnvioBrevoTag({
      subscriberId,
      kitApiKey,
      resolveTagId: async () => {
        if (envioBrevoTagId === undefined) {
          envioBrevoTagId = kitEnvioBrevoTagDeps
            ? await kitEnvioBrevoTagDeps.findTagId(kitApiKey!)
            : await findTagIdByName(KIT_ENVIO_BREVO_TAG_NAME, { apiKey: kitApiKey! });
        }
        return envioBrevoTagId;
      },
      deps: kitEnvioBrevoTagDeps,
    });

  const kitExits: { contact: BrevoDiariaContact; subscriberId: number; exitReason: ReturnType<typeof nativeBlacklistExitReason> }[] = [];
  // Dry-run não enfileira em `kitExits`; a fila de `--only-ids-kit-sem-abertura` sai daqui.
  const dryRunRequestIds: number[] = [];

  for (const contact of contacts) {
    try {
      // #6340 item 4 fix B/C — origem do contato, determinada UMA vez no
      // topo da iteração (não só no Passo 1 como antes do fix), e reusada
      // pelos Passos 0 E 1 — decide se a checagem "já confirmado?" embutida
      // em cada passo consulta a Beehiiv ou o Kit. `kitParseResult.kind !==
      // "not-kit"` substitui o `.startsWith(KIT_ORIGIN_ID_PREFIX)` redundante
      // que existia antes deste fix (fix C — união discriminada elimina a
      // dupla checagem do mesmo prefixo por 2 caminhos diferentes).
      const kitParseResult = parseKitSubscriberId(contact.beehiiv_subscription_id);
      const isKitOrigin = kitParseResult.kind !== "not-kit";
      // #10437 — origem `kit-sem-abertura:` (ativo no Kit, `min_mature_sends` envios sem abrir,
      // movido pra cá com a tag `envio-brevo`). NÃO é `kit:` (o prefixo é
      // `kit-`), então `isKitOrigin` é false — e ele também não pode cair no
      // caminho Beehiiv: tem tratamento próprio nos Passos 0, 1 e 2 abaixo.
      const kitSemAberturaId = parseKitSemAberturaSubscriberId(contact.beehiiv_subscription_id);
      const isKitSemAberturaOrigin = kitSemAberturaId !== undefined;
      // Cache do status Kit — mesmo papel de `beehiivStatus` abaixo, pro
      // lado Kit: `undefined` = ainda não checado nesta iteração; setado
      // pelo Passo 0 (quando `emailBlacklisted`) e reusado pelo Passo 1 —
      // nunca 2 GETs ao Kit no mesmo run pro mesmo contato.
      let kitConfirmed: boolean | undefined;
      let confirmouVia: string | undefined; // #8438 — lido no GET singular do Kit (Passo 1) e passado pra `applySelfConfirmed` no bloco de auto-confirmação abaixo
      // #6705 — `created_at` do subscriber Kit, capturado sempre que um GET
      // ao Kit roda nesta iteração (Passo 0 ou Passo 1 abaixo), reusado pela
      // instrumentação da janela de duplicidade quando `kitConfirmed` vira
      // `true`. Melhor proxy disponível pro momento de entrada no funil Kit
      // — NÃO é o instante da confirmação do double opt-in (ver docstring de
      // `lib/brevo-kit-duplicate-window.ts`).
      let kitSubscriberCreatedAt: string | null = null;

      // 0) descadastro NATIVO (#4476 item 7) — checado ANTES de qualquer
      // outra avaliação. Requer brevoApiKey (ausente em dry-run sem o env
      // configurado) — best-effort: sem a key, este passo é pulado (dry-run
      // ainda funciona pra preview do resto via contadores já no store).
      let nativeState: BrevoContactState | undefined;
      // #4630 — status Beehiiv, checado ANTES de decidir se um
      // `emailBlacklisted` na Brevo é descadastro genuíno; reusado no passo
      // 1 (auto-confirmação) quando a decisão do passo 0 cai pra baixo —
      // nunca um 2º GET pro mesmo contato no mesmo run. `undefined` = ainda
      // não buscado nesta iteração. Só se aplica a contato de origem
      // Beehiiv — ver `isKitOrigin` acima (#6340 item 4 fix B).
      let beehiivStatus: string | null | undefined;
      // #11225 — subscription inteira do mesmo GET (atribuição pro Kit no Passo 1).
      let beehiivSubscription: BeehiivSubscriptionRaw | null | undefined;
      let statusCheckFailed = false;
      if (brevoApiKey) {
        try {
          nativeState = await fetchBrevoContactState(brevoApiKey, contact.email, {
            semanalDesdeMs,
            nowMs: nowMsForScore,
            semanalTercaCampaignIds, // #11420
            retry: stateReadRetry, // #16457
          });
        } catch (e) {
          log(`warn: falha ao checar estado Brevo de ${contact.email}: ${(e as Error).message}`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `falha ao checar estado Brevo: ${(e as Error).message}` });
          // Sem estado confiável — não decide com dado incompleto, tenta de
          // novo na próxima rodada. Não passa pra auto-confirmação/score.
          continue;
        }
        // #16421 — descadastro pela pessoa ou reclamação de spam é pedido de
        // saída: entra no Passo 0 mesmo sem `emailBlacklisted`, sai pelo
        // caminho de saída da origem e NUNCA segue pro Passo 1/2 (que criam,
        // ativam ou marcam como confirmado no Kit), qualquer que seja o status
        // na Beehiiv/Kit. A proteção do #4630 ("nunca reverter confirmado")
        // vale só pra bloqueio administrativo e bounce.
        const optedOut = nativeState.userUnsubscribed || nativeState.spamComplained === true;
        const blocked = nativeState.emailBlacklisted || optedOut;
        // #16442 — no kit-sem-abertura o pedido de saída vale mesmo anterior à
        // movimentação, salvo inscrição confirmada no Kit depois dele.
        let reconfirmed = false;
        // Pedido sem data, ou blacklist sem evento que o explique: nada é escrito.
        const skipAmbiguous = (motivo: AmbiguidadeMotivo) => {
          kitSemAberturaOptOutAmbiguous++;
          if (push) registrarKitAmbiguo?.(kitSemAberturaId!, motivo);
          log(`warn: ${contact.email} — kit-sem-abertura sem como decidir (${motivo}) — mantendo in_brevo (#16442).`);
        };
        if (isKitSemAberturaOrigin && optedOut && !nativeState.opt_out_latest_at) {
          skipAmbiguous("pedido_sem_data");
          continue;
        }
        if (isKitSemAberturaOrigin && nativeState.emailBlacklisted && !blacklistHasExplanation(nativeState)) {
          skipAmbiguous("blacklist_sem_evento");
          continue;
        }
        if (optedOut && isKitSemAberturaOrigin && kitApiKey) {
          try {
            const kitSubscriber = await getSubscriberById(kitSemAberturaId!, { apiKey: kitApiKey });
            const conferencia = await conferirInscricaoAposSaida(
              Date.parse(nativeState.opt_out_latest_at!),
              kitSubscriber,
              readKitActivations,
              readKitCancellations,
            );
            if (conferencia === "ambigua") {
              skipAmbiguous("automacao_pos_saida");
              continue;
            }
            reconfirmed = conferencia === "confirmada";
          } catch (e) {
            log(`warn: ${contact.email} — não deu pra conferir inscrição posterior à saída (${(e as Error).message}) — mantendo in_brevo (#16442).`);
            failed++;
            failedContacts.push({ email: contact.email, reason: `falha ao conferir inscrição posterior à saída: ${(e as Error).message}`, kitRateLimited: isKitRateLimitError(e) });
            continue;
          }
        }
        const optOutStands = optedOut && !reconfirmed;
        const kitSemAberturaExit = nativeState.emailBlacklisted || optOutStands;
        if (kitSemAberturaExit && isKitSemAberturaOrigin) {
          // #10437 — nunca toca a Beehiiv. A saída vale nas DUAS bases: o
          // contato segue `active` no Kit (só fora do segmento da diária pela
          // tag), e outros broadcasts do Kit pra base inteira (anual,
          // especial) ainda o alcançariam. Descadastra no Kit com releitura
          // ANTES de gravar a saída; sem confirmação, fica `in_brevo` e a
          // próxima rodada retenta.
          // #16442 — reconfirmado: o pedido antigo não conta, só o bloqueio técnico.
          const blockAt = reconfirmed ? nativeState.technical_block_latest_at : nativeState.blacklist_event_latest_at;
          const blockUndated = reconfirmed ? nativeState.technical_block_undated : nativeState.blacklist_event_undated;
          if (!optOutStands && !isKitSemAberturaBlacklistNew(blockAt, contact.added_at) && blockUndated === true) {
            // #10568 — há evento de blacklist sem data legível: pode ser uma
            // saída (ou reclamação de spam) posterior à entrada. Desfazer a
            // movimentação devolveria a pessoa à diária pelo Kit; descadastrar
            // no Kit é irreversível. Nenhum dos dois: fica `in_brevo`.
            kitSemAberturaBlacklistUndated++;
            log(
              `warn: ${contact.email}: emailBlacklisted na Brevo, origem kit-sem-abertura, com evento de blacklist SEM data ` +
                `(added_at=${contact.added_at}) — não dá pra saber se é anterior à entrada: nem descadastro no Kit nem ` +
                `reversão pro Kit; fica in_brevo, checar à mão (#10568).`,
            );
            continue;
          }
          if (!optOutStands && !isKitSemAberturaBlacklistNew(blockAt, contact.added_at)) {
            // #10536 — blacklist anterior à entrada na lista (ou sem evento
            // datado): o sync moveu alguém que a Brevo já bloqueava. Não é
            // saída pedida pela pessoa — nunca descadastra no Kit.
            // #10557 — e não pode ficar assim: a Brevo não envia pra ele e a
            // tag `envio-brevo` o tira do segmento da diária no Kit. Desfaz a
            // movimentação: tira a tag (releitura confirma), desvincula da
            // lista Brevo e só então grava o store. Qualquer passo sem
            // confirmação ⇒ fica `in_brevo` e conta em `failed` (exit code);
            // a próxima rodada retenta (DELETE da tag já removida dá 404, a
            // releitura decide).
            kitSemAberturaPreexistingBlacklist++;
            log(
              `warn: ${contact.email}: emailBlacklisted na Brevo, origem kit-sem-abertura, mas sem evento de blacklist ` +
                `posterior à entrada (added_at=${contact.added_at}, último evento=${blockAt ?? "nenhum"}) — ` +
                `blacklist pré-existente: ${push ? "desfazendo a movimentação" : "a movimentação seria desfeita"} ` +
                `(tag ${KIT_ENVIO_BREVO_TAG_NAME} removida no Kit, nunca descadastro) (#10536, #10557).`,
            );
            if (!push) continue;
            const removed = await removeEnvioBrevoTag(kitSemAberturaId!);
            if (!removed.ok) {
              log(`warn: ${contact.email} — tag ${KIT_ENVIO_BREVO_TAG_NAME} NÃO removida no Kit (${removed.reason}) — mantendo in_brevo, retenta na próxima rodada (#10557).`);
              failed++;
              failedContacts.push({
                email: contact.email,
                reason: `blacklist pré-existente: remoção da tag ${KIT_ENVIO_BREVO_TAG_NAME} não confirmada: ${removed.reason}`,
              });
              continue;
            }
            try {
              await unlinkFromBrevoList(brevoApiKey, listId, contact.email);
            } catch (e) {
              log(
                `warn: ${contact.email} — tag ${KIT_ENVIO_BREVO_TAG_NAME} removida, mas desvincular da lista Brevo falhou ` +
                  `(${(e as Error).message}) — mantendo in_brevo, retenta na próxima rodada (#10557).`,
              );
              failed++;
              failedContacts.push({ email: contact.email, reason: `blacklist pré-existente: unlink da lista Brevo falhou: ${(e as Error).message}` });
              continue;
            }
            store = applyConvertedToKit(store, contact.email, new Date().toISOString(), "kit_sem_abertura_preexisting_blacklist");
            kitSemAberturaBlacklistReverted++;
            try {
              appendKitSemAberturaLog?.(
                formatKitSemAberturaLogLine({
                  ts: new Date().toISOString(),
                  event: "kit_tag_removed_preexisting_blacklist",
                  email: normalizeEmail(contact.email),
                  kit_subscriber_id: kitSemAberturaId!,
                  step: "evaluate",
                }),
              );
            } catch (e) {
              log(`aviso: ${contact.email} — falha ao gravar o log kit-sem-abertura (${(e as Error).message}); reversão já confirmada.`);
            }
            continue;
          }
          const exitReason = nativeBlacklistExitReason(
            reconfirmed ? { ...nativeState, userUnsubscribed: false, spamComplained: false } : nativeState,
          ); // #10666
          log(`${contact.email}: emailBlacklisted na Brevo (${exitReason}), origem kit-sem-abertura → saída nas duas bases (#10437).`);
          if (!push) {
            if (exitReason === "native_unsubscribe" || exitReason === "native_complaint") {
              dryRunRequestIds.push(kitSemAberturaId!);
              if (onlyIdsKitSemAbertura && !onlyIdsKitSemAbertura.has(kitSemAberturaId!)) continue;
            }
            if (exitReason === "native_unsubscribe") unsubscribedNative++;
            else if (exitReason === "native_complaint") complainedNative++;
            else bouncedNative++;
            continue;
          }
          // Escrita adiada pro fim do loop: o teto vale sobre o total (#16442).
          kitExits.push({ contact, subscriberId: kitSemAberturaId!, exitReason });
          continue;
        }
        if (blocked && isKitOrigin) {
          // #6340 item 4 fix B — contato de origem Kit NUNCA consulta nem
          // escreve na Beehiiv, nem aqui nem em nenhum outro ramo deste
          // bloco: a checagem "já confirmado?" que decide se um
          // `emailBlacklisted` é descadastro genuíno consulta o KIT em vez
          // da Beehiiv (mesmo racional do #4630 — nunca reverter um contato
          // já confirmado — só que pro backend certo desta origem).
          // `kitConfirmed` fica cacheado e é reusado pelo Passo 1 abaixo —
          // nunca 2 GETs ao Kit no mesmo run pro mesmo contato. `switch`
          // exaustivo sobre `"kit-malformed" | "kit-valid"` — o TS já prova
          // `"not-kit"` inalcançável aqui via narrowing de `isKitOrigin`
          // (`kitParseResult.kind !== "not-kit"`), então nem compila um
          // `case "not-kit"` (fix C).
          // #16421 — quem pediu pra sair sai sem consultar o Kit: o estado lá
          // não muda a decisão.
          if (!optedOut) switch (kitParseResult.kind) {
            case "kit-malformed":
              log(
                `warn: ${contact.email} tem beehiiv_subscription_id de origem Kit malformado ` +
                  `("${contact.beehiiv_subscription_id}") — não é possível decidir o Passo 0 (#6340 item 4 fix B).`,
              );
              failed++;
              failedContacts.push({ email: contact.email, reason: "beehiiv_subscription_id Kit malformado (Passo 0)" });
              continue;
            case "kit-valid":
              if (!kitApiKey) {
                log(
                  `${contact.email}: emailBlacklisted na Brevo, origem Kit, mas kitApiKey ausente — não dá pra ` +
                    "decidir se é descadastro genuíno ou ruído admin/bounce nesta rodada (#6340 item 4 fix B).",
                );
                kitAutoConfirmSkipped++;
                continue;
              }
              try {
                const kitSubscriber = await getSubscriberById(kitParseResult.id, { apiKey: kitApiKey });
                kitConfirmed = kitSubscriber.state === "active";
                kitSubscriberCreatedAt = kitSubscriber.created_at ?? null; // #6705
              } catch (e) {
                log(`warn: falha ao checar status Kit de ${contact.email} no Passo 0 (#6340 item 4 fix B): ${(e as Error).message}`);
                failed++;
                failedContacts.push({ email: contact.email, reason: `falha ao checar status Kit (Passo 0): ${(e as Error).message}`, kitRateLimited: isKitRateLimitError(e) });
                continue;
              }
              break;
          }

          if (kitConfirmed !== true) {
            if (nativeState.userUnsubscribed) {
              log(
                `${contact.email}: já descadastrado (emailBlacklisted + userUnsubscription confirmado) na Brevo, ` +
                  "origem Kit → saída nativa LOCAL, libera slot imediatamente (#6340 item 4 fix B — nunca propagado " +
                  "pra Beehiiv: não existe registro lá pra este e-mail; nunca propagado pro Kit: o contato já veio " +
                  "do cohort inactive de lá, sem assinatura ativa pra desativar).",
              );
              unsubscribedNative++;
              if (push) {
                await unlinkFromBrevoList(brevoApiKey, listId, contact.email);
                store = applyNativeUnsubscribe(store, contact.email, new Date().toISOString(), "native_unsubscribe_kit_origin");
              }
              continue;
            }
            // emailBlacklisted true mas nem já-ativo no Kit nem
            // userUnsubscription genuíno — ruído de adminUnsubscription/
            // bounce isolado, mesmo racional do caminho Beehiiv abaixo (mas
            // este ramo JÁ é 100% local — nunca chamou Beehiiv nem Kit pra
            // escrever, só leu o Kit pra decidir).
            const bounceReason = nativeBounceReason(nativeState); // #10666
            log(
              `${contact.email}: emailBlacklisted na Brevo sem userUnsubscription (${bounceReason}), origem Kit → ` +
                "marcado bounced localmente (zero chamada Beehiiv/Kit), libera slot.",
            );
            if (bounceReason === "native_complaint") complainedNative++;
            else bouncedNative++;
            if (push) {
              await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
              store = applyBrevoDiariaBounced(store, contact.email, bounceReason);
            }
            continue;
          }
          // kitConfirmed === true cai direto pro bloco compartilhado de
          // auto-confirmação (Passo 1) abaixo — nunca reverte um contato já
          // ativo no Kit.
        } else if (blocked && !isKitSemAberturaOrigin) {
          // #4630: `emailBlacklisted` sozinho mistura clique real de opt-out
          // (`userUnsubscription`) com qualquer ação admin-side/bounce
          // (`adminUnsubscription`) — e o bug original era nunca checar se a
          // pessoa já era assinante CONFIRMADO na Beehiiv antes de reverter.
          // Corrigido: busca o status Beehiiv primeiro; se já `active`, cai
          // no bloco compartilhado de auto-confirmação abaixo (nunca reverte
          // um assinante real) — só senão é que se decide entre descadastro
          // genuíno (`userUnsubscribed`) e ruído admin/bounce. Só se aplica a
          // contato de origem Beehiiv (`!isKitOrigin` — ver o `if` gêmeo
          // acima, #6340 item 4 fix B).
          // #16421 — quem pediu pra sair não consulta o status: cai nas saídas
          // abaixo mesmo com a Beehiiv (arquivo, pode estar velha) em `active`.
          if (!optedOut) {
            beehiivSubscription = await fetchBeehiivSubscription(publicationId, beehiivApiKey, contact.email).catch((e) => {
              log(`warn: falha ao checar status Beehiiv de ${contact.email}: ${(e as Error).message}`);
              statusCheckFailed = true;
              return undefined;
            });
            beehiivStatus = beehiivSubscription === undefined ? undefined : (beehiivSubscription?.status ?? null);
          }
          if (statusCheckFailed) {
            failed++;
            failedContacts.push({ email: contact.email, reason: "falha ao checar status Beehiiv (Passo 0)" });
            // Sem status Beehiiv confiável — não decide com dado incompleto
            // (mesmo racional do catch acima), tenta de novo na próxima rodada.
            continue;
          }

          if (beehiivStatus !== "active") {
            if (nativeState.userUnsubscribed) {
              log(
                `${contact.email}: já descadastrado (emailBlacklisted + userUnsubscription confirmado) na Brevo → ` +
                  "saída nativa, libera slot imediatamente.",
              );
              unsubscribedNative++;
              if (push) {
                // #4538: propaga o descadastro pra Beehiiv ANTES de tocar no
                // store/lista Brevo — write+reread, mesma disciplina de
                // `applyApoioTagEntry`. Fail-safe (exceto #4633, ver abaixo):
                // se a Beehiiv não confirmar `inactive`, o contato PERMANECE
                // `in_brevo` (nunca marcado `unsubscribed` sem confirmação) —
                // o descadastro NATIVO já feito na Brevo nunca é revertido
                // (não tocamos `emailBlacklisted` aqui, só lemos), então a
                // PRÓXIMA rodada detecta o mesmo `emailBlacklisted:true` de
                // novo e retenta sozinha, sem precisar de estado extra
                // persistido.
                let beehiivConfirmed = false;
                let permanentNotFound = false;
                try {
                  await unsubscribeInBeehiiv(publicationId, beehiivApiKey, contact.email);
                  beehiivConfirmed = await verifyUnsubscribedInBeehiiv(publicationId, beehiivApiKey, contact.email);
                } catch (e) {
                  if (e instanceof BeehiivHttpError && e.status === 404) {
                    // #4633: 404 é PERMANENTE — não existe (e nunca vai
                    // existir) registro Beehiiv pra este e-mail, então não há
                    // o que confirmar; retentar toda rodada só repetiria a
                    // mesma falha pra sempre. Marca `unsubscribed` direto,
                    // registrando a divergência em `resolution_reason` pra
                    // auditoria.
                    permanentNotFound = true;
                    log(
                      `${contact.email}: propagação do descadastro pra Beehiiv retornou 404 (sem registro Beehiiv ` +
                        "pra este e-mail) — falha PERMANENTE (#4633), marcando unsubscribed sem confirmação (nada a confirmar).",
                    );
                  } else {
                    log(`warn: falha ao propagar descadastro nativo de ${contact.email} pra Beehiiv: ${(e as Error).message}`);
                  }
                }
                if (permanentNotFound) {
                  await unlinkFromBrevoList(brevoApiKey, listId, contact.email);
                  store = applyNativeUnsubscribe(store, contact.email, new Date().toISOString(), "native_unsubscribe_beehiiv_404");
                  unsubscribedNativeBeehiivNotFound++;
                  continue;
                }
                if (!beehiivConfirmed) {
                  failed++;
                  failedContacts.push({ email: contact.email, reason: "propagação de descadastro não confirmada na Beehiiv" });
                  log(
                    `warn: ${contact.email} — propagação do descadastro pra Beehiiv NÃO confirmada (releitura não ` +
                      `mostrou "inactive") — mantendo in_brevo no store (fail-safe: o descadastro já feito na Brevo ` +
                      "nunca é revertido; retentado na próxima rodada).",
                  );
                  continue;
                }
                await unlinkFromBrevoList(brevoApiKey, listId, contact.email);
                store = applyNativeUnsubscribe(store, contact.email);
              }
              continue;
            }
            // emailBlacklisted true mas nem já-ativo na Beehiiv nem
            // userUnsubscription genuíno (#4630) — ruído de
            // adminUnsubscription/bounce isolado. Não propaga pra Beehiiv
            // (decisão do editor, #5351 Parte B) — sem clique do usuário
            // este contato nunca recebe outra campanha, então a avaliação
            // normal (que depende de `sends_count` crescer) nunca concluiria
            // nada pra ele. Saída terminal LOCAL dedicada em vez de "segue
            // avaliação normal" (comportamento antigo, #4630) — o contato
            // ficava preso `in_brevo` pra sempre.
            const bounceReason = nativeBounceReason(nativeState); // #10666
            log(
              `${contact.email}: emailBlacklisted na Brevo sem userUnsubscription (${bounceReason}) → NÃO ` +
                "propagado pra Beehiiv (#5351, decisão do editor), marcado bounced localmente, libera slot.",
            );
            if (bounceReason === "native_complaint") complainedNative++;
            else bouncedNative++;
            if (push) {
              await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
              store = applyBrevoDiariaBounced(store, contact.email, bounceReason);
            }
            continue;
          }
          // beehiivStatus === "active" cai direto pro bloco compartilhado de
          // auto-confirmação (passo 1) abaixo — nunca reverte um assinante já
          // confirmado, independente do emailBlacklisted (#4630).
        }
      }

      // 1) auto-confirmação — sempre checada, independente da taxa de
      // abertura. Roteada pela ORIGEM do contato (#6340 item 4): contato de
      // origem Kit (`beehiiv_subscription_id` prefixado `kit:...`, ver
      // `sync-kit-inactive-to-brevo.ts` #6340 item 3) confirma no KIT, não
      // na Beehiiv — o gap original (checar Beehiiv pra um contato que só
      // existe no Kit nunca resolve "active", deixando-o preso na fila do
      // Brevo mesmo depois de confirmar o double opt-in) é exatamente o
      // que este roteamento fecha. Os dois caminhos são MUTUAMENTE
      // EXCLUSIVOS por contato — nunca os dois GETs (Kit E Beehiiv) no
      // mesmo run pro mesmo contato. `isKitOrigin`/`kitParseResult` já
      // computados no topo da iteração (#6340 item 4 fix B) — reusados aqui,
      // não recalculados.
      if (isKitSemAberturaOrigin) {
        // #10437 (armadilha 5) — SEM auto-confirmação: este contato já era
        // `active` no Kit quando foi movido, então "ativo no Kit" não prova
        // nada. Volta pro Kit só pela abertura na Brevo (Passo 2, remove a
        // tag). Nenhuma leitura de Kit/Beehiiv aqui.
      } else if (isKitOrigin) {
        // Reusa `kitConfirmed` se o Passo 0 já buscou (contato
        // `emailBlacklisted`, origem Kit) — nunca um 2º GET ao Kit no mesmo
        // run pro mesmo contato.
        if (kitConfirmed === undefined) {
          // `switch` exaustivo sobre `"kit-malformed" | "kit-valid"` — o TS
          // prova `"not-kit"` inalcançável aqui via narrowing de
          // `isKitOrigin` (mesmo racional do Passo 0, fix C).
          switch (kitParseResult.kind) {
            case "kit-malformed":
              // Dado corrompido, não "não é Kit": conta como anomalia (mesmo
              // espírito de `statusCheckFailed` no caminho Beehiiv), nunca
              // lança, e o contato segue pra avaliação normal (Passo 2) como
              // qualquer outro não confirmado nesta rodada.
              log(
                `warn: ${contact.email} tem beehiiv_subscription_id de origem Kit malformado ` +
                  `("${contact.beehiiv_subscription_id}") — não é possível extrair o subscriber id; pulando checagem ` +
                  "de auto-confirmação Kit nesta rodada (#6340 item 4).",
              );
              failed++;
              failedContacts.push({ email: contact.email, reason: "beehiiv_subscription_id Kit malformado (Passo 1)" });
              break;
            case "kit-valid":
              if (!kitApiKey) {
                // Ausência de KIT_API_KEY nunca aborta `runEvaluation` em si
                // (dry-run local sem a env configurada) — degrada pra "ainda não confirmado
                // nesta rodada". NÃO conta como `failed` (não é falha
                // transitória de API nem dado corrompido) — conta em
                // `kitAutoConfirmSkipped` (fix A, review pós-merge): `main()`
                // exige `KIT_API_KEY` em todo `--push`, então este ramo só é
                // alcançado em dry-run/chamada direta sem a env — mas quando
                // é alcançado em `push` (chamador que ignora `main()`), o
                // contador dedicado garante que a lacuna fique visível, ver
                // docstring de `kitAutoConfirmSkipped`.
                log(
                  `${contact.email}: origem Kit mas kitApiKey ausente — pulando checagem de auto-confirmação Kit nesta ` +
                    "rodada (#6340 item 4); avaliado normalmente pela taxa de abertura enquanto isso.",
                );
                kitAutoConfirmSkipped++;
              } else {
                try {
                  const kitSubscriber = await getSubscriberById(kitParseResult.id, { apiKey: kitApiKey });
                  kitConfirmed = kitSubscriber.state === "active";
                  kitSubscriberCreatedAt = kitSubscriber.created_at ?? null; // #6705
                  // #8438 — lê o custom field `confirmou_via` escrito pelo worker
                  // `reativar` no instante do clique com token (#8194) e passa pra
                  // `applySelfConfirmed` como `via`: quando for
                  // `REATIVAR_CONFIRMOU_VIA_VALUE`, o `resolution_reason` vira
                  // `self_confirmed_kit_botao` — a confirmação é MEDÍVEL mesmo
                  // quando a origem de aquisição já estava preenchida (a UTM
                  // de reativação só carimba campos VAZIOS, #8235). Campo
                  // ausente (DOI, ou worker sem `KIT_CONFIRMOU_VIA_FIELD`) →
                  // `via` undefined → comportamento de hoje preservado.
                  confirmouVia = kitSubscriber.fields?.[REATIVAR_CONFIRMOU_VIA_FIELD_NAME];
                } catch (e) {
                  log(`warn: falha ao checar status Kit de ${contact.email} (subscriber id ${kitParseResult.id}): ${(e as Error).message}`);
                  failed++;
                  failedContacts.push({ email: contact.email, reason: `falha ao checar status Kit (Passo 1): ${(e as Error).message}`, kitRateLimited: isKitRateLimitError(e) });
                }
              }
              break;
          }
        }

        if (kitConfirmed === true) {
          log(`${contact.email}: já ativo no Kit (auto-confirmação #6340 item 4) → promovido, sem depender da taxa de abertura.`);
          selfConfirmed++;
          if (push) {
            // #6705 — instrumentação (medição, nunca correção) da janela de
            // duplicidade: esta detecção só acontece NESTA rodada, não no
            // instante real da confirmação do double opt-in no Kit.
            // Opcional/omitida em teste (ver docstring do parâmetro) — nunca
            // lança, nunca bloqueia a promoção em si (self-review: try/catch
            // dedicado — uma falha de disco na MEDIÇÃO não pode impedir a
            // promoção real que ela só está observando).
            try {
              appendDuplicateWindowLog?.(
                buildDuplicateWindowEntry({
                  email: contact.email,
                  kitSubscriberCreatedAt,
                  lastBrevoSendAt: nativeState?.last_messagesSent_at ?? null,
                  brevoSendsCount: nativeState?.sends_count ?? contact.sends_count,
                }),
              );
            } catch (logErr) {
              log(`${contact.email}: falha ao registrar instrumentação #6705 (não bloqueia a promoção) — ${(logErr as Error).message}`);
            }
            await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
            // #8438 — `confirmou_via` (lido acima no GET singular do Kit) é o
            // único sinal MEDÍVEL de "clicou no botão de confirmar" pra quem
            // entrou por origem já preenchida. Passado como `via` pra
            // `applySelfConfirmed`, que refinamento o `resolution_reason` pra
            // `self_confirmed_kit_botao` quando for
            // `REATIVAR_CONFIRMOU_VIA_VALUE`; ausente → comportamento de hoje.
            store = applySelfConfirmed(store, contact.email, undefined, confirmouVia);
          }
          continue;
        }
        // Ainda `inactive` no Kit (ou id malformado/key ausente/falha de
        // rede, tratados acima) — segue pra avaliação normal (Passo 2)
        // abaixo, igual a qualquer outro contato não confirmado. NUNCA cai
        // no bloco Beehiiv a seguir (`else`) — a origem já decidiu o
        // backend de checagem.
      } else {
        // Reusa `beehiivStatus` se o passo 0 já buscou (contato
        // `emailBlacklisted`) — nunca um 2º GET pro mesmo contato no mesmo
        // run.
        if (beehiivStatus === undefined) {
          let beehiivStatusError: string | undefined; // #12543
          beehiivSubscription = await fetchBeehiivSubscription(publicationId, beehiivApiKey, contact.email).catch((e) => {
            log(`warn: falha ao checar status Beehiiv de ${contact.email}: ${(e as Error).message}`);
            statusCheckFailed = true;
            beehiivStatusError = (e as Error).message;
            return undefined;
          });
          beehiivStatus = beehiivSubscription === undefined ? undefined : (beehiivSubscription?.status ?? null);
          if (statusCheckFailed) {
            // #12543 — AVISO, nunca `failed`: sem o status Beehiiv o único
            // efeito é adiar a auto-confirmação desta rodada (`beehiivStatus`
            // fica `undefined`, nunca "active"), e o contato segue pra
            // avaliação normal (Passo 2) igual a qualquer não confirmado.
            // Nenhuma decisão é tomada com dado incompleto, e a próxima
            // rodada retenta. Contar em `failed` fazia um 429 da Beehiiv
            // (só arquivo desde #11225) derrubar a unit com exit 3.
            beehiivStatusUnavailable.push({ email: contact.email, reason: beehiivStatusError ?? "erro desconhecido" });
          }
        }

        // #11225: contato de origem BEEHIIV que confirmou o double opt-in da
        // Beehiiv por conta própria. Ele é
        // escrito direto no Kit aqui (`promoteSelfConfirmedBeehiivToKit`)
        // ANTES de sair da fila Brevo (antes dependia da ponte
        // `sync-beehiiv-subscribers-kit.ts`, aposentada no #11225). Escrita
        // não confirmada ou Kit indisponível → `in_brevo` + `failed`, nunca
        // desvincula sem o Kit confirmar `active`. Já existente em estado
        // não-active (#8728) → segue pra avaliação normal, sem `failed`.
        let awaitingKitSelfConfirmation = false;
        if (beehiivStatus === "active" && push) {
          let kitFailure: { reason: string; rateLimited: boolean } | undefined;
          if (!kitApiKey) {
            kitFailure = { reason: "KIT_API_KEY ausente", rateLimited: false };
          } else {
            try {
              const attribution = beehiivSubscription ? resolveBeehiivAttribution(contact.email, beehiivSubscription) : undefined;
              const kitResult = await promoteSelfConfirmedBeehiivToKit(contact.email, kitApiKey, attribution);
              if (kitResult.outcome === "kept_non_active") {
                log(
                  `${contact.email}: ativo na Beehiiv, mas já existe no Kit como '${kitResult.state}' — não reativa (#8728); ` +
                    "segue pra avaliação normal (#11225).",
                );
                beehiivSelfConfirmedAwaitingKit++;
                awaitingKitSelfConfirmation = true;
              } else if (kitResult.outcome === "not_confirmed") {
                kitFailure = { reason: kitResult.reason, rateLimited: false };
              }
            } catch (e) {
              kitFailure = { reason: `falha no Kit: ${(e as Error).message}`, rateLimited: isKitRateLimitError(e) };
            }
          }
          if (kitFailure) {
            log(`warn: ${contact.email}: ativo na Beehiiv, mas a escrita no Kit não confirmou (${kitFailure.reason}) — mantendo in_brevo (#11225).`);
            failed++;
            failedContacts.push({
              email: contact.email,
              reason: `auto-confirmação Beehiiv não escrita no Kit: ${kitFailure.reason}`,
              kitRateLimited: kitFailure.rateLimited,
            });
            continue;
          }
        }
        if (beehiivStatus === "active" && !awaitingKitSelfConfirmation) {
          log(`${contact.email}: já ativo na Beehiiv (auto-confirmação) → promovido, sem depender da taxa de abertura.`);
          selfConfirmed++;
          if (push) {
            await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
            store = applySelfConfirmed(store, contact.email);
          }
          continue;
        }
      }

      // 2) taxa de abertura + piso de amostra (#4476 item 1), em 2 variantes
      // (instantânea pra promoção, madura >=48h pra supressão — #4476
      // "Janela de maturação"). Reusa `nativeState` (passo 0) quando
      // disponível — nunca um 2º GET pro mesmo contato no mesmo run.
      //
      // Fallback SEM `nativeState` (só ocorre com `brevoApiKey` ausente —
      // dry-run sem a key configurada; `--push` sempre exige a key, ver
      // main()): usa os contadores já persistidos no store pros dois papéis
      // (instant=mature) — limitação DOCUMENTADA e aceita, não um bug: sem
      // uma leitura fresca da Brevo não há timestamp por evento pra calcular
      // maturidade de verdade, e este caminho nunca aplica supressão de
      // qualquer forma (push sempre tem brevoApiKey). Só afeta o PREVIEW de
      // dry-run sem key configurada.
      const counts: EvaluateContactCounts = nativeState
        ? {
            instant: { opens_count: nativeState.opens_count, sends_count: nativeState.sends_count },
            mature: { opens_count: nativeState.mature_opens_count, sends_count: nativeState.mature_sends_count },
          }
        : {
            instant: { opens_count: contact.opens_count, sends_count: contact.sends_count },
            mature: { opens_count: contact.opens_count, sends_count: contact.sends_count },
          };
      const baseEval = evaluateContact(counts);
      // #11226 — "abriu alguma vez" persistente: a estatística da Brevo cobre
      // só 90 dias, então o marcador `ever_opened` do store é a memória.
      const openedNow = (nativeState?.semanal?.everOpened ?? false) || counts.instant.opens_count > 0;
      if (openedNow) store = applyEverOpened(store, contact.email);
      // #11226 — regime semanal: a decisão sai do score por semanal (clique
      // promove na hora; supressão por 12/4 semanais seguidas sem sinal).
      // Sem `nativeState` (dry-run sem a key) não há estatística por
      // campanha: mantém (nunca decide supressão com o contador do store).
      const semanalAction =
        semanalDesdeMs !== undefined
          ? nativeState?.semanal
            ? classifyBrevoDiariaSemanalAction({
                ...nativeState.semanal,
                everOpened: openedNow || contact.ever_opened === true || contact.opens_count > 0,
              })
            : "keep"
          : undefined;
      const clickPromotion = semanalAction === "promote_by_click";
      const evalResult: ReturnType<typeof evaluateContact> = {
        ...baseEval,
        action: semanalAction === undefined ? baseEval.action : clickPromotion ? "promote_to_beehiiv" : (semanalAction as BrevoDiariaAction),
      };
      // #16244 — apoiador ativo (ou apoios indisponíveis) nunca sai por score.
      const protecao =
        evalResult.action === "suppress" ? motivoProtecaoApoio(params.apoiadores, contact.email) : null;
      if (protecao) {
        evalResult.action = "keep";
        if (protecao === "apoiador_ativo") keptApoiador++;
        else keptApoiosIndisponiveis++;
      }
      log(
        `${contact.email}: openRate=${(evalResult.open_rate * 100).toFixed(1)}% ` +
          `(${counts.instant.opens_count} aberto(s)/${counts.instant.sends_count} enviado(s), ` +
          `${counts.mature.opens_count}/${counts.mature.sends_count} maduro(s) p/ supressão)` +
          (semanalAction !== undefined
            ? ` [semanal: ${nativeState?.semanal?.semanais.length ?? 0} semanal(is), ${semanalAction}]`
            : "") +
          ` → ${evalResult.action}` +
          (protecao ? ` (supressão bloqueada: ${protecao}, #16244)` : ""),
      );
      if (clickPromotion) promotedByClick++;

      if (evalResult.action === "promote_to_beehiiv") promoted++;
      else if (evalResult.action === "suppress") suppressed++;
      else kept++;

      if (!push) continue;

      if (evalResult.action === "promote_to_beehiiv" && isKitSemAberturaOrigin) {
        // #10437 — a pessoa nunca saiu do Kit (`active` com a tag de
        // exclusão). Promover = remover a tag `envio-brevo` (releitura
        // confirma) e desvincular da lista Brevo, sem DOI nem POST de
        // assinante. O contato fica `promoted_beehiiv` no store, e o
        // seletor (`selectKitSemAbertura`) exclui quem já passou pelo store
        // — por isso ele não volta pra Brevo na rodada seguinte, mesmo com
        // 0 aberturas no Kit (armadilha 6).
        const removed = await removeEnvioBrevoTag(kitSemAberturaId!);
        if (!removed.ok) {
          log(`warn: ${contact.email} — tag ${KIT_ENVIO_BREVO_TAG_NAME} NÃO removida no Kit (${removed.reason}) — mantendo in_brevo (#10437).`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `remoção da tag ${KIT_ENVIO_BREVO_TAG_NAME} não confirmada: ${removed.reason}` });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        try {
          await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
        } catch (e) {
          // Tag já removida e confirmada; só a Brevo falhou. Fica `in_brevo`:
          // a próxima rodada promove de novo, o DELETE da tag dá 404 ("já
          // removida", a releitura confirma) e o unlink é retentado. Até lá a
          // pessoa recebe pelos dois canais, nunca por nenhum.
          log(
            `warn: ${contact.email} — tag ${KIT_ENVIO_BREVO_TAG_NAME} removida, mas desvincular da lista Brevo falhou ` +
              `(${(e as Error).message}) — mantendo in_brevo, retenta na próxima rodada (#10437).`,
          );
          failed++;
          failedContacts.push({ email: contact.email, reason: `unlink da lista Brevo após remover a tag falhou: ${(e as Error).message}` });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        store = applyEvaluation(store, contact.email, {
          ...counts.instant,
          open_rate: evalResult.open_rate,
          action: "promote_to_beehiiv",
          resolutionReason: "score_threshold_kit_tag_removed",
        });
      } else if (evalResult.action === "promote_to_beehiiv") {
        // #6339: promoção por score escreve direto no Kit (ver docstring de
        // `promoteKitSubscription`).
        let confirmed: boolean;
        if (!kitApiKey) {
          throw new Error(`kitApiKey ausente — necessário pra promover ${contact.email} (#6339).`);
        }
        // #8728 — antes de promover, checar se o contato já existe no Kit
        // em estado NÃO-`active`: promover sem essa checagem é exatamente
        // o bug (POST com state=active aceito com 200 mas ignorado pra
        // quem já está inactive/cancelled/bounced/complained — releitura
        // nunca confirma, e o `failed` resultante bloqueava o dispatch da
        // edição inteira). Ver docstring de `decideKitPromotionAction`.
        let existingKitSubscriber: Awaited<ReturnType<typeof getKitSubscriberByEmail>>;
        try {
          existingKitSubscriber = await getKitSubscriberByEmail(contact.email, { apiKey: kitApiKey });
        } catch (e) {
          log(`warn: falha ao checar estado Kit de ${contact.email} antes de promover (#8728): ${(e as Error).message}`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `falha ao checar estado Kit antes de promover: ${(e as Error).message}`, kitRateLimited: isKitRateLimitError(e) });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        const kitPromotionAction = decideKitPromotionAction(
          existingKitSubscriber ? { state: existingKitSubscriber.state } : null,
        );
        if (
          kitPromotionAction === "await_self_confirmation" &&
          clickPromotion &&
          existingKitSubscriber!.state === "inactive" &&
          kitActivateFormId === undefined &&
          !warnedMissingActivateForm
        ) {
          warnedMissingActivateForm = true;
          log(
            "warn: clique na Brevo de quem está inactive no Kit, mas kit.activateFormId ausente/inválido — " +
              "cai no reenvio do DOI de sempre (aviso único por rodada, #11226).",
          );
        }
        if (
          kitPromotionAction === "await_self_confirmation" &&
          clickPromotion &&
          existingKitSubscriber!.state === "inactive" &&
          kitActivateFormId !== undefined
        ) {
          // #11226 — CLIQUE na Brevo (botão "Confirmar e receber a diária"
          // ou qualquer link) é consentimento explícito: ativa direto pelo
          // form de sistema (mesmo efeito do clique com token no worker
          // `reativar`, #8194). Só `inactive` (nunca confirmou); quem
          // cancelou/bounced/complained no Kit nunca é reativado aqui.
          // #16499: quem pediu exclusão também não, e isso não é falha da rodada.
          // Registro ilegível não ativa nem derruba a rodada (o store dela se perderia).
          let forgotten: boolean;
          try {
            forgotten = (params.forgetGuard ?? loadForgetGuard)().isForgotten(contact.email);
          } catch (e) {
            log(`warn: registro de exclusões ilegível (${(e as Error).message}) — ninguém ativado pelo clique.`);
            failed++;
            failedContacts.push({ email: contact.email, reason: "registro de exclusões (LGPD) ilegível" });
            store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
            continue;
          }
          if (forgotten) {
            log("1 pulado por LGPD: clique na Brevo não ativa no Kit.");
            store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
            continue;
          }
          let activated = false;
          try {
            await activateKitViaForm(kitActivateFormId, existingKitSubscriber!.id, kitApiKey);
            activated = await verifyPromotedToKit(existingKitSubscriber!.id, kitApiKey);
          } catch (e) {
            log(`warn: ${contact.email} — ativação no Kit pelo clique falhou (${(e as Error).message}) — mantendo in_brevo (#11226).`);
          }
          if (!activated) {
            failed++;
            failedContacts.push({ email: contact.email, reason: "ativação no Kit pelo clique não confirmada (#11226)" });
            store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
            continue;
          }
          log(`${contact.email}: clicou na Brevo → ativado no Kit pelo form ${kitActivateFormId} (releitura confirma active, #11226).`);
          await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
          store = applyEvaluation(store, contact.email, {
            ...counts.instant,
            open_rate: evalResult.open_rate,
            action: "promote_to_beehiiv",
            resolutionReason: "click_kit_activated",
          });
          continue;
        }
        if (kitPromotionAction === "await_self_confirmation") {
          log(
            `${contact.email}: já existe no Kit como '${existingKitSubscriber!.state}' — promoção por API não reativa ` +
              "(aguarda auto-confirmação; #8728).",
          );
          awaitingKitConfirmation++;
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          store = markAwaitingKitConfirmation(store, contact.email); // #8753
          // #9835 — reenvia o double opt-in pra quem qualifica por abertura
          // e está `inactive` (sem cancelamento), no máximo 1 TENTATIVA a
          // cada DOI_RESEND_INTERVAL_DAYS. #9986 — só o 201 envia e-mail;
          // depois do 1º 201 (ou pra quem entrou pelo mesmo form nos
          // workers) toda tentativa responde 200 e nada sai, então o
          // esperado (não medido, #10023) é uma vez na vida. Nunca mexe em `state`: quem ativa é a
          // pessoa clicando, e o Passo 1 converte na rodada seguinte.
          // Só roda em push (este ramo já está depois do `if (!push)`).
          const storedContact = findContact(store, contact.email) ?? contact;
          // #16560: nem quando a retirada da fila acima não rodou.
          const botSignup = isBotWindowSignup(existingKitSubscriber!);
          const resendAllowed =
            !botSignup &&
            doiFormForResend !== undefined &&
            shouldResendKitDoi({
              qualifiesByOpenRate: evalResult.action === "promote_to_beehiiv",
              kitState: existingKitSubscriber!.state,
              contact: storedContact,
            });
          if (doiFormForResend !== undefined && !resendAllowed) {
            log(
              `${contact.email}: double opt-in NÃO reenviado (#9835) — ` +
                (botSignup
                  ? "cadastro automático, não escrevemos (#16560)."
                  : existingKitSubscriber!.state !== "inactive"
                  ? `estado '${existingKitSubscriber!.state}' no Kit nunca recebe reenvio.`
                  : storedContact.doi_resend_exhausted_at
                    ? `vinculado aos dois forms de DOI desde ${storedContact.doi_resend_exhausted_at}, reenvio encerrado (#9986).`
                    : `última tentativa em ${lastDoiResendAttemptAt(storedContact)} (intervalo ${DOI_RESEND_INTERVAL_DAYS}d).`),
            );
          }
          if (resendAllowed) {
            // #16499: quem pediu exclusão não recebe o reenvio; registro
            // ilegível não envia nada.
            let forgotten: boolean;
            try {
              forgotten = (params.forgetGuard ?? loadForgetGuard)().isForgotten(contact.email);
            } catch (e) {
              log(`warn: registro de exclusões ilegível (${(e as Error).message}) — double opt-in não reenviado.`);
              failed++;
              failedContacts.push({ email: contact.email, reason: "registro de exclusões (LGPD) ilegível" });
              continue;
            }
            if (forgotten) {
              log("1 pulado por LGPD: double opt-in do Kit não reenviado.");
              continue;
            }
            const subscriberId = existingKitSubscriber!.id;
            // Uma tentativa num form de DOI; contabiliza e devolve o desfecho.
            const attempt = async (formId: string, target: DoiResendTarget): Promise<"sent" | "noop" | "failed"> => {
              let resend: Awaited<ReturnType<typeof resendKitDoi>>;
              try {
                resend = await resendKitDoi({ subscriberId, apiKey: kitApiKey, formId });
              } catch (e) {
                resend = { ok: false, reason: (e as Error).message };
              }
              // #10023 — 2xx prova que o form existe (contado por form, #9986).
              if (resend.ok) doiResendAttempts2xx.set(formId, (doiResendAttempts2xx.get(formId) ?? 0) + 1);
              // #9986 — premissa NÃO medida: 201 no 2º form conta como e-mail
              // enviado porque o form 10062841 tem "Send confirmation email"
              // ligado (cópia do Cadastro). Se o Kit só mandar o Incentive
              // Email pra quem é novo NA CONTA (e não só no form), este
              // contador infla sem e-mail — conferir na 1ª rodada real.
              if (resend.ok && isKitDoiResendCounted(resend.status)) {
                log(
                  `${contact.email}: double opt-in do Kit reenviado (form ${formId}` +
                    (target === "resend" ? ", 2º form de DOI, #9986" : "") +
                    `, HTTP ${resend.status}, #9835).`,
                );
                doiResent++;
                if (target === "resend") doiResentViaResendForm++;
                store = markDoiResent(store, contact.email);
                return "sent";
              }
              if (resend.ok) {
                // #9945 — 2xx que não é 201 (na prática 200, "já vinculado ao
                // form"): o Kit não reenvia o e-mail. Não conta como reenvio
                // nem grava `doi_resent_at` (decisão do editor: só 201 conta).
                // Também não é falha.
                if (target === "primary") {
                  // #9979 — grava `doi_resend_noop_at` pro intervalo valer
                  // também aqui; #9986 — é ele que manda o contato pro 2º form.
                  store = markDoiResendNoop(store, contact.email);
                  doiResendNoop++; // #9986
                } else {
                  // #9986 — 200 também no 2º form: vinculado aos dois, terminal.
                  store = markDoiResendExhausted(store, contact.email);
                  doiResendExhausted++;
                }
                log(
                  `${contact.email}: double opt-in NÃO reenviado (#9945) — Kit respondeu HTTP ${resend.status} ` +
                    `(já vinculado ao form ${formId}, nenhum e-mail sai); não conta como reenvio.` +
                    (target === "resend" ? " Vinculado aos dois forms de DOI: reenvio encerrado para este contato (#9986)." : ""),
                );
                return "noop";
              }
              // #9986 — falha permanente (404/422) grava o marcador de
              // backoff: o contato só volta a ser tentado depois de
              // DOI_RESEND_INTERVAL_DAYS, em vez de failed++ + warn em toda
              // rodada. Transitória (5xx, 408, 429, rede) e de
              // credencial/config (401/403) não gravam. #10023 — o marcador
              // só é gravado no fim da rodada, depois de descartar falha
              // global do form (`decideDoiPermanentFailureScope`).
              const permanent = isPermanentKitDoiFailure(resend.status);
              if (permanent) pendingDoiPermanentFailures.push({ email: contact.email, status: resend.status!, formId });
              log(
                `warn: falha ao reenviar double opt-in do Kit pra ${contact.email} (form ${formId}, #9835): ${resend.reason}` +
                  (permanent ? ` — possível falha permanente (HTTP ${resend.status}); backoff decidido no fim da rodada (#9986/#10023)` : ""),
              );
              failed++;
              failedContacts.push({
                email: contact.email,
                reason: `falha ao reenviar double opt-in do Kit: ${resend.reason}`,
                kitRateLimited: resend.status === 429, // #9291 — 429 sem decisão volta na próxima rodada
              });
              return "failed";
            };
            // #9986 — quem já respondeu 200 no principal vai direto pro 2º
            // form; quem responde 200 no principal NESTA rodada segue pro 2º
            // na mesma rodada (sem esperar outros DOI_RESEND_INTERVAL_DAYS).
            // Escolha de desenho: dobra as chamadas ao Kit só pra esses
            // contatos (dezenas); 429 já é transitório (#9291).
            const target = doiResendTargetForm(storedContact, doiResendFormForNoop !== undefined);
            if (target === "resend") {
              await attempt(doiResendFormForNoop!, "resend");
            } else {
              const outcome = await attempt(doiFormForResend!, "primary");
              if (outcome === "noop" && doiResendFormForNoop !== undefined) {
                await attempt(doiResendFormForNoop, "resend");
              }
            }
          }
          continue;
        }
        const { id } = await promoteKitSubscription(contact.email, kitApiKey);
        confirmed = await verifyPromotedToKit(id, kitApiKey);
        if (!confirmed) {
          log(`warn: ${contact.email} continua não confirmado como ativo no Kit após promoção — mantendo in_brevo (fail-safe).`);
          failed++;
          failedContacts.push({ email: contact.email, reason: "promoção não confirmada (ativo no Kit)" });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
        store = applyEvaluation(store, contact.email, {
          ...counts.instant,
          open_rate: evalResult.open_rate,
          action: "promote_to_beehiiv",
          resolutionReason: "score_threshold_kit",
        });
      } else if (evalResult.action === "suppress" && isKitSemAberturaOrigin && !kitFrioFullyOn) {
        // #11221, premissa B do review — frio ainda não plenamente ligado:
        // sai SÓ da lista Brevo (sem blacklist: o Passo 0 leria o nosso
        // blacklist como saída e descadastraria no Kit). No Kit fica `active`
        // com `envio-brevo` (fora da diária pelo segmento); o
        // `restore-kit-sem-abertura-frio.ts` o devolve com `frio` depois.
        try {
          await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
        } catch (e) {
          log(`warn: ${contact.email} — desvincular da lista Brevo falhou (${(e as Error).message}) — mantendo in_brevo, retenta na próxima rodada.`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `unlink da lista Brevo (kit-sem-abertura aguardando frio) falhou: ${(e as Error).message}` });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        // #11294 item 3 — 2xx não é prova: relê antes de gravar `suppressed`
        // (status terminal que o loop nunca reavalia). Ainda na lista ⇒ fica
        // in_brevo e o unlink é retentado na próxima rodada.
        if (!(await verifyUnlinkedFromBrevoList(brevoApiKey!, listId, contact.email))) {
          log(`warn: ${contact.email} — desvinculação da lista Brevo não confirmada na releitura — mantendo in_brevo (#11294).`);
          failed++;
          failedContacts.push({ email: contact.email, reason: "unlink da lista Brevo (kit-sem-abertura aguardando frio) não confirmado na releitura" });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        log(`${contact.email}: kit-sem-abertura suprimido só na Brevo — segue active no Kit com ${KIT_ENVIO_BREVO_TAG_NAME}, aguardando o frio (#11221).`);
        store = applyEvaluation(store, contact.email, {
          ...counts.instant,
          open_rate: evalResult.open_rate,
          action: "suppress",
          resolutionReason: "kit_sem_abertura_aguardando_frio",
        });
        kitSemAberturaAwaitingFrio++;
      } else if (evalResult.action === "suppress" && isKitSemAberturaOrigin) {
        // #11221 — supressão por score/inatividade de um `kit-sem-abertura:`
        // NUNCA descadastra no Kit (silêncio não é descadastro; revisa o "sai
        // das duas bases" do #10437). A pessoa volta pro Kit com a tag `frio`
        // (recebe a semanal de segunda) e sai da lista Brevo sem blacklist.
        const back = await returnKitSemAberturaToFrio({
          subscriberId: kitSemAberturaId!,
          kitApiKey,
          frioFullyOn: kitFrioFullyOn,
          frioDeps: kitFrioTagDeps,
          removeEnvioBrevoTag,
        });
        if (!back.ok) {
          log(`warn: ${contact.email} — devolução ao Kit com a tag ${KIT_FRIO_TAG_NAME} NÃO confirmada (${back.reason}) — mantendo in_brevo (#11221).`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `devolução ao Kit (frio) não confirmada: ${back.reason}` });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        try {
          await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
        } catch (e) {
          log(`warn: ${contact.email} — já com ${KIT_FRIO_TAG_NAME} no Kit, mas desvincular da lista Brevo falhou (${(e as Error).message}) — retenta na próxima rodada.`);
          failed++;
          failedContacts.push({ email: contact.email, reason: `unlink da lista Brevo após devolver ao Kit (frio) falhou: ${(e as Error).message}` });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        store = applyConvertedToKit(store, contact.email, new Date().toISOString(), "kit_sem_abertura_frio");
        kitSemAberturaReturnedToFrio++;
        try {
          appendKitSemAberturaLog?.(
            formatKitSemAberturaLogLine({
              ts: new Date().toISOString(),
              event: "kit_returned_frio",
              email: normalizeEmail(contact.email),
              kit_subscriber_id: kitSemAberturaId!,
              step: "evaluate",
            }),
          );
        } catch (e) {
          log(`aviso: ${contact.email} — falha ao gravar o log kit-sem-abertura (${(e as Error).message}); devolução já confirmada.`);
        }
      } else if (evalResult.action === "suppress") {
        await suppressInBrevo(brevoApiKey!, contact.email);
        await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
        const suppressConfirmed = await verifySuppressedInBrevo(brevoApiKey!, listId, contact.email);
        if (!suppressConfirmed) {
          log(`warn: ${contact.email} supressão/desvinculação não confirmada na Brevo — mantendo in_brevo (fail-safe).`);
          failed++;
          failedContacts.push({ email: contact.email, reason: "supressão/desvinculação não confirmada na Brevo" });
          store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
          continue;
        }
        store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "suppress" });
      } else {
        store = applyEvaluation(store, contact.email, { ...counts.instant, open_rate: evalResult.open_rate, action: "keep" });
      }
    } catch (e) {
      // #4398 review (fix 1): falha transitória de API num contato NUNCA
      // aborta o run inteiro — segue pro próximo, progresso já acumulado em
      // `store` (contatos processados com sucesso antes deste) persiste no
      // `writeStore()` final, mesmo padrão de `sync-pending-to-brevo.ts`.
      failed++;
      failedContacts.push({ email: contact.email, reason: (e as Error).message, kitRateLimited: isKitRateLimitError(e) });
      log(`FALHA em ${contact.email}: ${(e as Error).message}`);
    }
  }

  // Só pedido da pessoa conta no teto: bounce e bloqueio administrativo seguem.
  const isRequest = (x: (typeof kitExits)[number]) => x.exitReason === "native_unsubscribe" || x.exitReason === "native_complaint";
  const requests = kitExits.filter(isRequest);
  const retencao = { store: retencaoDescadastro, push };
  const selection = selectExits(requests, (x) => x.subscriberId, maxUnsubs, onlyIdsKitSemAbertura, retencao);
  if (onlyIdsKitSemAbertura) {
    const queueIds = push ? requests.map((x) => x.subscriberId) : dryRunRequestIds;
    log(`kit-sem-abertura: ${onlyIdsMessage(queueIds, onlyIdsKitSemAbertura, "only-ids-kit-sem-abertura", push)}`);
  }
  // Dry-run não enfileira em `requests`: a consulta da retenção usa a fila simulada.
  const retidos = push || onlyIdsKitSemAbertura
    ? selection.retidos
    : selectExits(dryRunRequestIds, (id) => id, maxUnsubs, undefined, retencao).retidos;
  if (retidos.length > 0) log(`warn (kit-sem-abertura): ${retidosMessage(retidos, "evaluate-brevo-diaria.ts", "only-ids-kit-sem-abertura")}`);
  if (selection.erroRetencao || selection.capExceeded) {
    log(`ERRO (kit-sem-abertura): ${selection.erroRetencao ?? capExceededMessage(selection.eligible.map((x) => x.subscriberId), maxUnsubs, "evaluate-brevo-diaria.ts", "only-ids-kit-sem-abertura")}`);
    const reason = selection.erroRetencao ? "retenção de descadastros indisponível" : `teto de ${maxUnsubs} descadastros por execução excedido`;
    for (const { contact } of selection.eligible) {
      failed++;
      failedContacts.push({ email: contact.email, reason });
    }
  }
  const released = new Set(selection.release);
  kitExits.splice(0, kitExits.length, ...kitExits.filter((x) => !isRequest(x) || released.has(x)));
  for (const { contact, subscriberId, exitReason } of kitExits) {
    try {
      const kitExit = await propagateKitSemAberturaExit(contact.email, subscriberId, exitReason);
      if (!kitExit.ok) {
        log(`warn: ${contact.email} — saída NÃO propagada pro Kit (${kitExit.reason}) — mantendo in_brevo, retenta na próxima rodada.`);
        failed++;
        failedContacts.push({ email: contact.email, reason: `descadastro no Kit não confirmado: ${kitExit.reason}` });
        continue;
      }
      await unlinkFromBrevoList(brevoApiKey!, listId, contact.email);
      if (exitReason === "native_unsubscribe") {
        unsubscribedNative++;
        store = applyNativeUnsubscribe(store, contact.email, new Date().toISOString(), "native_unsubscribe_kit_sem_abertura");
      } else {
        if (exitReason === "native_complaint") complainedNative++;
        else bouncedNative++;
        store = applyBrevoDiariaBounced(store, contact.email, exitReason);
      }
    } catch (e) {
      log(`warn: falha ao concluir a saída de ${contact.email}: ${(e as Error).message}`);
      failed++;
      failedContacts.push({ email: contact.email, reason: `saída kit-sem-abertura: ${(e as Error).message}` });
    }
  }

  // #10023 — aplica (ou descarta) o backoff das falhas permanentes do reenvio
  // DOI agora que a rodada inteira é conhecida.
  // #9986 — decidido POR FORM: com 2 forms de DOI, falha global de um
  // (apagado/ID errado) não pode ser deduzida das tentativas no outro.
  const pendingByForm = new Map<string, { email: string; status: number }[]>();
  for (const f of pendingDoiPermanentFailures) {
    const list = pendingByForm.get(f.formId) ?? [];
    list.push({ email: f.email, status: f.status });
    pendingByForm.set(f.formId, list);
  }
  for (const [formId, pending] of pendingByForm) {
    const permanentFailureStatuses = pending.map((f) => f.status);
    const successes = doiResendAttempts2xx.get(formId) ?? 0;
    const isResendForm = formId === doiResendFormForNoop;
    let scope = decideDoiPermanentFailureScope({ permanentFailureStatuses, successes });
    if (scope === "global" && kitApiKey) {
      // #10051 — antes de declarar o form inexistente, confirma: 1 GET por
      // rodada (por form), só neste caso. Form existe → as falhas são dos contatos.
      const formExists = await probeKitDoiFormExists({ formId, apiKey: kitApiKey });
      scope = decideDoiPermanentFailureScope({ permanentFailureStatuses, successes, formExists });
      if (scope === "per_contact") {
        log(
          `reenvio DOI: ${pending.length} falha(s) HTTP ${pending[0]!.status} sem nenhum 2xx, ` +
            `mas o form ${formId} existe (GET /forms/{id}/subscribers 2xx) — falhas dos contatos, backoff por contato (#10051).`,
        );
      } else if (formExists === "unknown") {
        log(`warn: não deu pra confirmar a existência do form DOI ${formId} (probe sem resposta conclusiva) — mantida a heurística do #10023 (#10051).`);
      }
    }
    if (scope === "global") {
      log(
        `warn: reenvio do double opt-in falhou com HTTP ${pending[0]!.status} em TODAS as ` +
          `${pending.length} tentativa(s) da rodada, sem nenhum 2xx — provável form DOI inexistente ` +
          `ou ID errado (${isResendForm ? "kit.doiResendFormId" : "kit.doiFormId"}=${formId}). Tratado como falha GLOBAL de config: nenhum contato entra ` +
          `no backoff de ${DOI_RESEND_INTERVAL_DAYS}d; confira ${isResendForm ? "kit.doiResendFormId no platform.config.json" : "KIT_DOI_FORM_ID"} (#10023).`,
      );
    } else {
      for (const f of pending) {
        store = markDoiResendFailed(store, f.email);
        log(`${f.email}: falha permanente do reenvio DOI (form ${formId}, HTTP ${f.status}), próxima tentativa em ${DOI_RESEND_INTERVAL_DAYS}d (#9986).`);
      }
    }
  }

  return {
    store,
    unsubscribedNative,
    unsubscribedNativeBeehiivNotFound,
    bouncedNative,
    complainedNative,
    selfConfirmed,
    promoted,
    suppressed,
    keptApoiador,
    keptApoiosIndisponiveis,
    kept,
    failed,
    kitAutoConfirmSkipped,
    kitSemAberturaPreexistingBlacklist,
    kitSemAberturaBlacklistReverted,
    kitSemAberturaOptOutAmbiguous,
    kitSemAberturaBlacklistUndated,
    awaitingKitConfirmation,
    beehiivSelfConfirmedAwaitingKit,
    doiResent,
    doiResendNoop,
    doiResentViaResendForm,
    doiResendExhausted,
    doiResendFormActive: doiResendFormForNoop !== undefined, // #9986
    staleAwaitingKitConfirmation: findStaleAwaitingKitConfirmation(store), // #8753
    failedContacts,
    beehiivStatusUnavailable, // #12543
    kitRateLimited: failedContacts.filter((f) => f.kitRateLimited).length, // #9291
    promotedByClick,
    kitSemAberturaReturnedToFrio,
    kitSemAberturaAwaitingFrio,
  };
}

// ── cadastros automáticos (#16560) ───────────────────────────────────────

/**
 * Tira da lista Brevo os cadastros automáticos que nunca confirmaram
 * (`selectBotWindowQueueExits`), antes da avaliação. Só desvincula: nada de
 * blacklist (o Passo 0 a leria como pedido de saída) e nada escrito no Kit.
 * `excluded` não vai pra avaliação nem quando a desvinculação falha; a falha
 * fica `in_brevo` e é retentada. Listagem do Kit indisponível conta 1 falha e,
 * se a retirada nunca rodou, liga `blockDispatch` (`botStopExitCode`).
 */
export async function stopBotWindowSends(params: {
  store: BrevoDiariaStore;
  push: boolean;
  listKitSubscribers: () => Promise<KitSubscriberSummary[]>;
  unlink: (email: string) => Promise<void>;
  verifyUnlinked: (email: string) => Promise<boolean>;
  log: (msg: string) => void;
}): Promise<BotStopResult> {
  let store = params.store;
  const excluded = new Set<string>();
  const failedContacts: BotStopResult["failedContacts"] = [];
  let stopped = 0;
  let failed = 0;
  let blockDispatch = false;
  const done = () => ({ store, excluded, stopped, failed, failedContacts, blockDispatch });
  const inBrevo = store.contacts.filter((c) => c.status === "in_brevo");
  if (!inBrevo.some((c) => parseKitSubscriberId(c.beehiiv_subscription_id).kind === "kit-valid")) {
    return done();
  }
  let subs: KitSubscriberSummary[];
  try {
    subs = await params.listKitSubscribers();
  } catch (e) {
    params.log(`warn: listagem do Kit falhou (${(e as Error).message}) — cadastros automáticos NÃO retirados da fila nesta rodada (#16560).`);
    failed = 1;
    // O sync do Kit já barra a janela na entrada: feita a retirada uma vez, a
    // fila não ganha gente nova da coorte e a falha não precisa segurar nada.
    const retiredBefore = store.contacts.some((c) => c.resolution_reason === "bot_window_signup");
    const fromMs = Date.parse(BOT_SIGNUP_WINDOW.fromIso);
    blockDispatch =
      params.push &&
      !retiredBefore &&
      inBrevo.some(
        (c) => parseKitSubscriberId(c.beehiiv_subscription_id).kind === "kit-valid" && !(Date.parse(c.added_at) < fromMs),
      );
    return done();
  }
  for (const contact of selectBotWindowQueueExits(inBrevo, subs)) {
    excluded.add(contact.email);
    if (!params.push) continue;
    // A releitura decide: o PUT pode falhar em quem já saiu da lista.
    try {
      await params.unlink(contact.email);
    } catch (e) {
      params.log(`warn: cadastro automático — desvincular da lista Brevo lançou (${(e as Error).message.replaceAll(contact.email, "<e-mail>")}).`);
    }
    let gone = false;
    try {
      gone = await params.verifyUnlinked(contact.email);
    } catch (e) {
      params.log(`warn: cadastro automático — releitura da lista Brevo falhou (${(e as Error).message.replaceAll(contact.email, "<e-mail>")}).`);
    }
    if (!gone) {
      failed++;
      failedContacts.push({ email: contact.email, reason: "cadastro automático: saída da lista Brevo não confirmada" });
      continue;
    }
    store = applyBotWindowSuppression(store, contact.email);
    stopped++;
  }
  if (excluded.size > 0) {
    params.log(
      params.push
        ? `${stopped} cadastro(s) automático(s) fora da reativação (#16560), ${failed} não confirmado(s) (retentam na próxima rodada).`
        : `${excluded.size} cadastro(s) automático(s) SAIRIA(M) da reativação (#16560, dry-run).`,
    );
  }
  return done();
}

interface BotStopResult {
  store: BrevoDiariaStore;
  excluded: Set<string>;
  stopped: number;
  failed: number;
  failedContacts: { email: string; reason: string }[];
  blockDispatch: boolean;
}

/**
 * `1` (fatal pro `brevo-diaria-run.ts`: a campanha do dia não sai) quando a
 * retirada do #16560 nunca pôde ser conferida; senão o código normal. A
 * mensagem do erro vai no log acima, onde o retry por rede a enxerga.
 */
export function botStopExitCode(blockDispatch: boolean, code: number, log: (msg: string) => void): number {
  if (!blockDispatch) return code;
  log("ERRO: retirada dos cadastros automáticos nunca conferida — campanha do dia segurada (#16560). Rode de novo com o Kit de volta.");
  return 1;
}

// ── main ─────────────────────────────────────────────────────────────────

export async function main(): Promise<number> {
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const push = hasFlag(argv, "push");
  const log = (msg: string) => process.stderr.write(`[evaluate-brevo-diaria] ${msg}\n`);
  let maxUnsubs: number;
  let onlyIds: Partial<Record<"only-ids-transacionais" | "only-ids-kit-sem-abertura", Set<number>>>;
  try {
    const onlyIdsFlags = ["only-ids-transacionais", "only-ids-kit-sem-abertura"] as const;
    maxUnsubs = parseMaxUnsubs(argv, onlyIdsFlags);
    onlyIds = parseOnlyIds(argv, onlyIdsFlags);
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    return 2;
  }

  // #9911: toda saída de main() devolve o código e `runCli` grava
  // `process.exitCode`. Até aqui os guards pré-await (exit 2) usavam
  // `process.exit(2)` — seguro só por não haver fetch antes deles (#4651);
  // trocados por `return 2` para o guard de CI do #9911 cobrir o script
  // inteiro sem exceção.
  const platformConfig = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as PlatformConfig;
  const brevoDiaria = platformConfig.brevo_diaria;
  if (!brevoDiaria || brevoDiaria.list_id == null) {
    log("ERRO: brevo_diaria não configurado (ou list_id ausente) em platform.config.json.");
    return 2;
  }
  // #11226 — regime semanal (config inválida aborta antes de qualquer rede:
  // nunca decide supressão com um corte de semanais implícito).
  const semanal = parseBrevoDiariaSemanal(platformConfig.brevo_diaria?.semanal);
  if ("error" in semanal) {
    log(`ERRO: ${semanal.error}`);
    return 2;
  }
  // #11221 — flags do frio (mesmo parser do sync/publisher/restore). Inválido
  // ⇒ tratado como desligado (premissa B: nunca `frio`, nunca descadastro).
  const frioFlags = parseKitFrio(platformConfig.kit);
  if ("error" in frioFlags) log(`warn: ${frioFlags.error} — supressão de kit-sem-abertura segue a premissa B (sem frio) (#11221).`);
  const kitFrioFullyOn = !("error" in frioFlags) && frioFlags.fullyOn;
  if (!kitFrioFullyOn) log(`kit.frio não plenamente ligado (${kitFrioNotFullyOnReason(frioFlags)}): kit-sem-abertura suprimido sai só da Brevo (#11221).`);
  const { apiKey: beehiivApiKey, publicationId } = loadBeehiivConfig("[evaluate-brevo-diaria]");
  const brevoApiKey = process.env[brevoDiaria.api_key_env];
  if (push && !brevoApiKey) {
    log(`ERRO: ${brevoDiaria.api_key_env} não definido no ambiente (necessário pra --push).`);
    return 2;
  }

  const kitApiKey = process.env.KIT_API_KEY;

  // readStore/filter são I/O local síncrono (mesma classe do
  // platformConfig acima) — seguro fazer ANTES do guard de KIT_API_KEY
  // abaixo, que ainda precisa rodar antes do 1º await de rede (#4651, ver
  // comentário no topo de main()).
  const store = readStore(DEFAULT_STORE_PATH);
  const inBrevo: BrevoDiariaContact[] = store.contacts.filter((c) => c.status === "in_brevo");

  // #6339 + #6340 item 4 fix A + #10437: promoção por score, Passo 0/1 de
  // contatos de origem Kit e promoção de `kit-sem-abertura:` escrevem no Kit.
  // `--push` sem a key abortaria tudo isso contato a contato; aborta antes.
  if (push && !kitApiKey) {
    log("ERRO: KIT_API_KEY não definido no ambiente (necessário pra --push, #6339).");
    return 2;
  }

  // #4579: reconciliação de órfãos — roda SEMPRE (mesmo em dry-run, é
  // read-only) quando a chave Brevo está disponível; NUNCA aborta o run
  // principal se falhar (best-effort, mesmo espírito do try/catch por
  // contato do loop abaixo). Um contato vinculado à lista Brevo mas ausente
  // do store nunca é avaliado por `runEvaluation` (que só itera
  // `status === "in_brevo"`) — sem este guard, ele continua recebendo
  // envios indefinidamente sem que ninguém saiba que existe (achado
  // original da issue, ver docstring do módulo).
  if (brevoApiKey) {
    try {
      await reconcileStoreWithBrevoList({ brevoApiKey, listId: brevoDiaria.list_id as number, store, log });
    } catch (e) {
      log(`warn: reconciliação de órfãos (#4579) falhou: ${(e as Error).message} — avaliação prossegue normalmente.`);
    }
  } else {
    log(`reconciliação de órfãos (#4579) pulada — ${brevoDiaria.api_key_env} ausente no ambiente.`);
  }

  if (push && !platformConfig.kit?.doiFormId) {
    log("warn: platform.config.json > kit.doiFormId ausente — reenvio do double opt-in (#9835) desligado; contatos inactive no Kit só aguardam.");
  }
  log(`${inBrevo.length} contato(s) in_brevo a avaliar.`);
  const apoiadores = loadApoiadoresAtivos(ROOT); // #16244
  if (!apoiadores.ok) log(avisoApoiosIndisponiveis(apoiadores.reason));
  if (push) reconciliarAlarmeApoios(apoiadores, { rootDir: ROOT, log }); // #16268

  // #16560: antes da avaliação, pra que ninguém da coorte receba reenvio de DOI.
  const botStop =
    brevoApiKey || !push
      ? await stopBotWindowSends({
          store,
          push,
          listKitSubscribers: async () => {
            if (!kitApiKey) throw new Error("KIT_API_KEY ausente");
            return listAllKitSubscribers({ apiKey: kitApiKey }, { status: "all" });
          },
          unlink: (email) => unlinkFromBrevoList(brevoApiKey!, brevoDiaria.list_id as number, email),
          verifyUnlinked: (email) => verifyUnlinkedFromBrevoList(brevoApiKey!, brevoDiaria.list_id as number, email),
          log,
        })
      : { store, excluded: new Set<string>(), stopped: 0, failed: 0, failedContacts: [], blockDispatch: false };
  // Gravado já: a desvinculação é real mesmo se a avaliação abortar depois.
  if (botStop.stopped > 0) writeStore(botStop.store, DEFAULT_STORE_PATH);

  const result = await runEvaluation({
    contacts: inBrevo.filter((c) => !botStop.excluded.has(c.email)),
    store: botStop.store,
    push,
    publicationId,
    beehiivApiKey,
    brevoApiKey,
    listId: brevoDiaria.list_id as number,
    log,
    kitApiKey,
    appendDuplicateWindowLog: appendBrevoKitDuplicateWindowLog, // #6705
    appendKitSemAberturaLog: (line) => appendFileWithRetry(DEFAULT_KIT_SEM_ABERTURA_LOG_PATH, line), // #10437
    registrarKitAmbiguo: (id, motivo) => registrarEAvisarAmbiguo("evaluate", id, motivo), // #16442
    maxUnsubs,
    onlyIdsKitSemAbertura: onlyIds["only-ids-kit-sem-abertura"],
    retencaoDescadastro: retencaoStore(), // #17284
    kitDoiFormId: platformConfig.kit?.doiFormId, // #9835
    kitDoiResendFormId: platformConfig.kit?.doiResendFormId, // #9986
    semanalDesdeMs: evaluateSemanalDesdeMs(semanal, store.contacts, log), // #11226
    semanalTercaCampaignIds: semanal.enabled ? collectTercaCampaignIds(resolve(ROOT, "data", "editions"), log) : undefined, // #11420
    kitActivateFormId: platformConfig.kit?.activateFormId, // #11226
    kitFrioFullyOn, // #11221
    apoiadores, // #16244
  });
  result.failed += botStop.failed;
  result.failedContacts.push(...botStop.failedContacts);
  if (result.keptApoiador > 0 || result.keptApoiosIndisponiveis > 0) {
    log(
      `supressão por score bloqueada (#16244): ${result.keptApoiador} por apoiador ativo, ` +
        `${result.keptApoiosIndisponiveis} por apoios indisponíveis (mantidos).`,
    );
  }
  if (semanal.enabled) {
    log(`regime semanal ligado desde ${semanal.desde} (#11226): ${result.promotedByClick} promovido(s) por clique.`);
  }
  if (result.kitSemAberturaAwaitingFrio > 0) {
    log(`${result.kitSemAberturaAwaitingFrio} kit-sem-abertura suprimido(s) só na Brevo, aguardando o frio (restore-kit-sem-abertura-frio.ts, #11221).`);
  }
  if (result.kitSemAberturaOptOutAmbiguous > 0) {
    log(`${result.kitSemAberturaOptOutAmbiguous} kit-sem-abertura sem como decidir — nada escrito, ver data/brevo-diaria/reinscricao-ambigua.jsonl (#16442).`);
  }
  if (result.kitSemAberturaReturnedToFrio > 0) {
    log(`${result.kitSemAberturaReturnedToFrio} kit-sem-abertura devolvido(s) ao Kit com a tag ${KIT_FRIO_TAG_NAME} (sem descadastro, #11221).`);
  }

  log(
    `resumo: ${result.unsubscribedNative} descadastrado(s) nativamente ` +
      `(${result.unsubscribedNativeBeehiivNotFound} via 404 permanente Beehiiv, ver resolution_reason), ` +
      `${result.bouncedNative} bounced (bounce/ação admin, #5351 — NUNCA propagado pra Beehiiv), ` +
      `${result.complainedNative} reclamação(ões) de spam (bounced, native_complaint, #10666), ` +
      `${result.selfConfirmed} auto-confirmado(s), ` +
      `${result.promoted} promovido(s) por taxa de abertura, ${result.suppressed} suprimido(s), ` +
      `${result.kept} mantido(s), ${result.failed} falha(s), ` +
      `${result.beehiivStatusUnavailable.length} sem status Beehiiv no Passo 1 (aviso, #12543), ` +
      `${result.kitAutoConfirmSkipped} pulado(s) por KIT_API_KEY ausente (#6340 item 4 fix A), ` +
      `${result.kitSemAberturaPreexistingBlacklist} kit-sem-abertura com blacklist anterior à entrada ` +
      `(${result.kitSemAberturaBlacklistReverted} devolvido(s) ao Kit, tag ${KIT_ENVIO_BREVO_TAG_NAME} removida, #10536/#10557), ` +
      `${result.kitSemAberturaBlacklistUndated} kit-sem-abertura com blacklist sem data (intocado(s), checar à mão, #10568), ` +
      `${result.awaitingKitConfirmation} aguardando auto-confirmação no Kit (já inactive/cancelled/bounced/complained, #8728), ` +
      `${result.beehiivSelfConfirmedAwaitingKit} confirmado(s) na Beehiiv mas não-active no Kit (não reativado(s), #11225), ` +
      `${result.doiResent} com double opt-in do Kit reenviado (#9835), ` +
      `${result.doiResendNoop} tentativa(s) de reenvio sem e-mail (Kit respondeu 200, já vinculado ao form, #9986), ` +
      `${result.doiResentViaResendForm} reenviado(s) pelo 2º form de DOI (subconjunto dos reenviados, #9986), ` +
      `${result.doiResendExhausted} esgotado(s) (200 nos dois forms de DOI, reenvio encerrado, #9986).`,
  );
  // #11294 item 4 — o estoque INTEIRO da premissa B (não só a rodada), perto
  // do fim do run pra cair no tail que o `brevo-diaria-run.ts` leva ao resumo
  // da Etapa 5; acima dos tetos, alarme (só com --push).
  const awaitingFrio = summarizeAwaitingFrioBacklog(result.store.contacts, Date.now());
  if (awaitingFrio.count > 0) {
    log(
      `${awaitingFrio.alarmReasons.length > 0 ? "warn: " : ""}${awaitingFrio.count} kit-sem-abertura aguardando o frio no total, ` +
        `sem edição nenhuma até o restore (mais antigo: ${awaitingFrio.oldestDays ?? "?"} dia(s); #11294).`,
    );
    if (push && awaitingFrio.alarmReasons.length > 0) {
      try {
        raiseKitFrioAlarm({
          check: "kit-sem-abertura-aguardando-frio",
          fingerprintSuffix: "estoque",
          title: "Kit-sem-abertura aguardando o frio sem edição nenhuma (#11294)",
          body:
            "Contatos `kit-sem-abertura:` suprimidos por score saíram da lista Brevo e seguem fora da diária do Kit " +
            "(tag `envio-brevo`) até o frio ficar plenamente ligado e o `restore-kit-sem-abertura-frio.ts --apply` rodar (#11221, premissa B):\n\n" +
            awaitingFrio.alarmReasons.map((r) => `- ${r}`).join("\n") +
            "\n\nLigar `kit.frio` (com o segmento da diária confirmado) e rodar o restore devolve essas pessoas ao Kit com a tag `frio`.",
        });
      } catch (e) {
        log(`aviso: issue de alarme do estoque aguardando o frio não aberta (${(e as Error).message}).`);
      }
    }
  }
  // #9986 — relink inviável na API do Kit. Com o 2º form de DOI ATIVO nesta
  // rodada (validado, não só configurado), os noops do principal seguem pra
  // ele e o aviso passa a ser só sobre quem esgotou os dois forms.
  const doiNoopMsg = mensagemDoiNoopResumo(result);
  if (doiNoopMsg) log(doiNoopMsg);
  // #8724 — impresso logo após o resumo, DE PROPÓSITO perto do fim do run
  // (só "dry-run"/"push concluído" seguem depois): com muitos contatos, o
  // warn individual de cada falha pode ficar fora da janela de tail que
  // `brevo-diaria-run.ts` (`step()`, últimas 8 linhas de stderr) e
  // `brevo-diaria-stage5-dispatch.ts` (`tailReason()`, últimas 4) capturam
  // quando este passo aborta — sem isto, "2 falha(s)" aparece no resumo sem
  // nenhum e-mail/motivo correlacionável no output truncado que o caller vê.
  // Se um novo log() for adicionado DEPOIS deste bloco, mover pra manter a
  // proximidade com o fim do run (senão o corte de tail volta a valer).
  // #8753 — mesmo motivo de proximidade com o fim do run que o bloco abaixo.
  if (result.staleAwaitingKitConfirmation.length > 0) {
    log(
      `warn: ${result.staleAwaitingKitConfirmation.length} contato(s) aguardando auto-confirmação no Kit há mais de ` +
        `${AWAITING_KIT_CONFIRMATION_STALE_DAYS} dias e seguem recebendo pela Brevo (#8753): ` +
        result.staleAwaitingKitConfirmation.map((c) => `${c.email} [desde ${c.since.slice(0, 10)}, ${c.days}d]`).join(" | "),
    );
  }
  if (result.kitRateLimited > 0) {
    log(
      `warn: ${result.kitRateLimited} falha(s) por 429 esgotado da Kit API (#9291) — contato(s) mantido(s) in_brevo, ` +
        `reavaliado(s) na próxima rodada` +
        (result.kitRateLimited > KIT_RATE_LIMIT_TOLERATED_MAX
          ? ` (acima do teto ${KIT_RATE_LIMIT_TOLERATED_MAX} — sinaliza exit ${PARTIAL_FAILURE_EXIT_CODE}).`
          : ` (até ${KIT_RATE_LIMIT_TOLERATED_MAX} não derruba a unit).`),
    );
  }
  if (result.beehiivStatusUnavailable.length > 0) {
    log(beehiivStatusUnavailableMessage(result.beehiivStatusUnavailable));
  }
  if (result.failedContacts.length > 0) {
    log(
      `detalhe das falhas:${result.failedContacts.map((f) => `${f.email} [${f.reason}]`).join(" | ")}`,
    );
  }

  // #15789: lista transacional é independente de emailBlacklisted e do store.
  // Roda mesmo com inBrevo vazio; depois da avaliação para não reativar alguém
  // que acabamos de cancelar. Falhas entram no exit parcial existente.
  if (brevoApiKey && kitApiKey) {
    try {
      const sync = await syncTransactionalUnsubs({
        push,
        senders: [platformConfig.onboarding?.sender_email, brevoDiaria.sender_email]
          .filter((sender): sender is string => typeof sender === "string" && sender.length > 0),
        log,
        deps: transactionalUnsubDeps(brevoApiKey, kitApiKey),
        maxUnsubs,
        onlyIds: onlyIds["only-ids-transacionais"],
      });
      result.failed += sync.failed;
    } catch {
      result.failed++;
      log("warn: leitura transacional Brevo→Kit indisponível (#15789); nenhuma sincronização aplicada.");
    }
  } else {
    result.failed++;
    log("warn: sincronização transacional Brevo→Kit pulada por falta de credencial (#15789).");
  }

  // Windows fix (#4651, mesma classe do #4638/#1401): tanto o branch
  // dry-run quanto o --push chegam aqui só depois de `await runEvaluation`
  // que, no caminho normal com `brevoApiKey` presente e contato(s) in_brevo
  // pra avaliar, já fez await fetch (reconcileStoreWithBrevoList — condicional
  // a `brevoApiKey` — e o loop por contato dentro de runEvaluation) — mas
  // devolver o código (gravado em process.exitCode por runCli) é seguro de qualquer forma, com ou sem fetch
  // prévio, evitando o crash libuv (UV_HANDLE_CLOSING) com sockets
  // keep-alive ainda abertos.
  if (!push) {
    log("dry-run (default) — NENHUMA mutação aplicada. Use --push para gravar.");
    // #6340 item 4 fix A — `kitAutoConfirmSkipped > 0` sinaliza saída
    // não-zero no MESMO caminho de `failed > 0`: não é falha transitória de
    // contato, é "algo não pôde ser confirmado por falta de credencial", e
    // precisa aparecer em cron (ver docstring de `kitAutoConfirmSkipped`).
    // #8686: `PARTIAL_FAILURE_EXIT_CODE` (3), NUNCA `1` — ver docstring de
    // `resolveEvaluateExitCode` pro porquê da distinção.
    return resolveEvaluateExitCode(result);
  }
  writeStore(result.store, DEFAULT_STORE_PATH);
  log("push concluído — store atualizado.");
  // #8686: idem — `writeStore()` já rodou, então falha/skip por contato
  // aqui NUNCA significa "o push falhou" (o store já reflete o progresso
  // real desta rodada); `resolveEvaluateExitCode` sinaliza isso com
  // `PARTIAL_FAILURE_EXIT_CODE`, distinto do `exit(1)` fatal.
  // Exceção (#16560): `botStopExitCode`.
  if (botStop.blockDispatch) return botStopExitCode(true, resolveEvaluateExitCode(result), log);
  return resolveEvaluateExitCode(result);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "evaluate-brevo-diaria.ts", ["push"])) process.exitCode = 2; // #17730 (sem process.exit: #9911)
else if (isMainModule(import.meta.url)) {
  // Windows fix (#4651/#9911): main() pode lançar depois de já ter feito
  // await fetch — runCli grava process.exitCode (1 no erro fatal), nunca
  // process.exit().
  runCli(main, {
    onError: (e) => process.stderr.write(`[evaluate-brevo-diaria] erro fatal: ${(e as Error).message}\n`),
  });
}
