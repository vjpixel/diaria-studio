---
name: diaria-encerra
description: Encerra uma sessão interativa verificando achados sem issue e pendências da sessão. Use para “esquecemos alguma issue?” e “posso encerrar esta sessão?”.
---

# /diaria-encerra

Execute as duas etapas na ordem. Standalone: não encadeie outra skill ou stage.

## 1. Issues esquecidas

Releia a sessão inteira disponível (incluindo resumos de contexto e resultados de
tasks): bugs vistos de passagem, “depois a gente vê”, workarounds sem registro,
promessas não cumpridas e follow-ups de PRs mergeadas. Monte uma lista com a
evidência de cada achado. Se o histórico estiver incompleto, declare o limite;
não afirme que revisou trechos indisponíveis.

Deduplicate cada candidato no GitHub antes de criar: `gh issue list --state all
--search '<termos específicos>' --json number,title,state,url`, variando os termos
e lendo corpo/comentários relevantes dos resultados. Consulte abertas e fechadas
recentes; uma issue fechada só cobre o achado se sua resolução também o cobrir.
Se a consulta falhar, registre a checagem como inconclusiva e não crie duplicatas
às cegas. Crie as faltantes diretamente, sem perguntar, com tipo e exatamente uma
prioridade P0/P1/P2/P3, justificativa da prioridade e evidência no corpo.
Achado vira issue e para ali: não implemente o backlog encontrado.

Mostre número + título das criadas, as já cobertas, ou “nenhuma faltando” com o
que foi conferido. Prossiga para a segunda etapa mesmo se houver checagem inconclusiva.

## 2. Pode encerrar?

Rode no repositório, como comando standalone (sem `&&`, `;`, pipe ou heredoc):
o hook `inject-session-id.mjs` injeta o `--session-id` real desta sessão
(#13444). Não escreva nem invente o ID; encadeado, o hook nega o comando:
`npx tsx scripts/session-close-check.ts`.

No elo Codex do contínuo, o script aceita `DIARIA_INJECTED_SESSION_ID` sem flag.
O script lê o registry e verifica claims locais/estrangeiras, worktrees atribuídos,
mudanças locais, commits à frente do upstream atualizado, PRs abertas das branches
e stashes desde o início. É somente leitura exceto pelo fetch de refs remotas.
Worktrees usados nesta sessão que não constem no registry devem ser conferidos
também: repita com `--worktree '<caminho>'` para cada um, inclusive o checkout
atual se foi usado. Não use `known_worktrees` como prova de autoria: é mapa global.
Sessão fora do registry (#15199): passe `--worktree` para cada checkout usado
(a flag repete). Sai um aviso em `warnings` e valem só as checagens mecânicas
desses caminhos, mais os claims `diaria-claim` da sessão nos comentários do
GitHub (últimos 7 dias); sem `--worktree`, continua bloqueando.
Erro, identidade ausente ou resultado incompleto impedem atestar encerramento;
não trate falha do GitHub como “nenhuma PR”. Branch sem upstream (ou com o
upstream apagado do remoto) entra em `pending` quando tem commits que não estão
em nenhum remoto (#13991): commitada e nunca enviada, ela também não tem PR.
Branch atrás do upstream sai em `warnings`, sem bloquear `canClose`; cite no resumo.
Arquivo modificado só no fim de linha (CRLF/LF, sem diferença de conteúdo com
`--ignore-space-at-eol`) e snapshots de audiência rotineiros
(`context/audience-profile.md`, `docs/audience-history/*.md`) saem em `ignored`,
sem bloquear `canClose` (#11733): são sujeira pré-existente de terceiros, não
pendência da sessão. Cite-os no resumo, mas não os limpe.
Sujeira que já estava no checkout quando a sessão começou sai em `preExisting`,
sem bloquear `canClose` (#11785). A atribuição vem da foto que o hook
`session-start-dirty-snapshot.mjs` tira no início da sessão (caminho, código de
status e hash de cada entrada suja): só bloqueia o que apareceu ou mudou de hash
depois dela, inclusive edição num arquivo que já estava sujo e `git add` num
arquivo alheio. Sem foto (sessão anterior ao hook, `resume` depois de reboot,
hook que falhou), o script usa o mtime e diz isso em `attribution`; repasse essa
limitação no resumo. Sujeira que apareceu DURANTE a sessão, mas com autoria
alheia, sai em `foreign`, sem bloquear `canClose` (#14743): o caminho não está
no beacon desta sessão (`touched_paths`/`dirty_paths`) e outra sessão ativa na
máquina o declarou no beacon dela, ou (sem dono declarado) esta sessão tem
beacon, a entrada não está staged e há outra sessão ativa. O resto continua
bloqueando. O beacon não vê escrita feita por script via Bash: se algum item de
`foreign` foi gerado por esta sessão, trate-o como próprio. Liste o
`preExisting` e o `foreign` numa linha do resumo ("sujeira de outra sessão"),
sem limpar nada (sujeira órfã não pode sumir de vista).

Confira explicitamente as `manualChecks`: tasks e agents disparados pela sessão
nas ferramentas do runtime (não pelo PID efêmero do registry), promessas feitas,
trabalho ainda em curso e follow-ups no transcript. Stashes desde o início são
candidatos: confirme autoria pelo histórico, preservando os de terceiros.

Resolva o que estiver ao alcance dentro da autorização existente: finalize e
verifique trabalho já pedido, commite só arquivos próprios, envie commits,
aguarde/finalize tasks próprias e recupere stashes próprios antes de removê-los.
Não descarte mudanças nem encerre processos de terceiros. PR aberta precisa de
review/CI conforme a política da sessão; respeite proibição de merge ou coordenação
externa, registrando o handoff como pendência em vez de mergear.
Libere claims desta sessão quando não houver mais implementação local pendente,
usando `session-registry.ts unclaim-issue --issue ... --kind ...` como comando
standalone, sem inventar `--session-id` (injeção do runtime). Inclua claims de
outros repos com a referência canônica. Não encerre o registro do tick delegado.

Repita a checagem após resolver as pendências. Responda **“pode encerrar”** só
quando as duas etapas forem conclusivas, `canClose=true` e as checagens manuais
estiverem livres. Caso contrário, **“ainda não”** com o que falta e quem está
responsável. Não peça confirmação pós-sucesso nem encadeie implementação de issues.

## Migração da memória após merge (#11524)

Depois de confirmar que a PR desta skill foi mergeada, substitua a entrada local
`feedback_frases-de-encerramento-de-sessao.md` por um ponteiro para esta skill e
ajuste a linha correspondente no `MEMORY.md` do projeto. Localize a memória real
da máquina, preserve outras entradas e não crie uma cópia versionada da memória.
Se não houver acesso à memória na máquina do editor, registre essa pendência no
handoff pós-merge; não declare a migração feita. Antes do merge, preserve a memória.
