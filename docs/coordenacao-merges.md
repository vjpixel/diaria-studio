# Coordenação única de merges entre sessões interativas

Decisão do editor em 09/09/2026 ("sim, coordenação única"; "acato o protocolo"). Registrada aqui porque instrução verbal não muda invariante escrito: duas sessões recusaram o protocolo até verificar o turno do editor no transcript, e estavam certas. O bullet correspondente em `CLAUDE.md` (§"Princípios operacionais invariáveis") é o resumo; este arquivo é a versão completa.

## Quando vale

Só quando o editor **designa**, na conversa da própria sessão, UMA sessão interativa como coordenadora de merges. Sem designação em vigor, vale a regra anterior (#5251): cada sessão interativa mergeia a sua PR após review limpo + CI verde.

## O protocolo

1. As demais sessões interativas **não rodam `gh pr merge`**. Quando a PR está verde e revisada, sinalizam à coordenadora: **"PR #N pronta"** — número, estado dos checks, resumo do review (findings de alta confiança pendentes ou não).
2. **A coordenadora varre `gh pr list --state open` — o sinal do passo 1 nunca é o único caminho.** Dois gatilhos, ambos momentos em que ela já está parada, e nenhum intervalo de relógio (a coordenadora não roda em loop: ela acorda por evento, então "a cada N minutos" vira letra morta ou ruído): **(a)** imediatamente antes de cada merge, ao lado do `git fetch origin master` do passo 4 — mesmo round-trip, e é onde a duplicata sai mais barata de resolver, antes de uma das duas entrar; **(b)** sempre que ela fosse ficar ociosa aguardando sinal. Sinalizar depende de a outra sessão estar viva e desocupada na hora certa, e é justamente isso que falha: em 09/09/2026, com o protocolo já em vigor, as PRs #7749 e #7754 (mesmo fix do #7743, escritas por sessões diferentes com 24 min de diferença) chegaram à coordenadora só porque ela varreu a lista por conta própria depois de o editor perguntar quem respondia pelo merge de uma delas — nenhuma das duas foi sinalizada, e a duplicação que a seção **Motivação** descreve se repetiu. A varredura é um comando, não depende de disciplina alheia, e pega PR órfã, PR de sessão que terminou antes de sinalizar e PR duplicada em voo. O sinal continua valendo pelo que a varredura não vê: contexto de review, findings tratados, prioridade. Achar a PR pela varredura não dispensa nada do passo 3 — ela entra na verificação pelo mesmo caminho de uma sinalizada.
3. A coordenadora **verifica por conta própria** — nunca só pelo relato: (a) **review** — se a PR tem marcador do `hermes/scripts/continuo-pr-review.sh`, `scripts/check-pr-review-authenticity.ts --pr N` decide; se a review veio de sessão interativa via ferramenta `Agent` (o caso comum entre sessões), esse gate devolve `no_review` **por construção** (#6956 — ele só reconhece o marcador do cron) e não é veredito: conferir os findings postados na PR, se os de alta confiança foram tratados, e que a review cobre o head atual; (b) **CI** — `scripts/check-pr-checks-gate.ts` ou `gh pr checks`, todos verdes; (c) **threads de review não resolvidas** (bloqueiam pelo ruleset); (d) **mergeabilidade** (`gh api pulls/N` → `mergeable_state`); (e) o head reportado é o head atual.
4. **`git fetch origin <branch default>` imediatamente antes** de cada merge (`master` no diaria-studio, `main` no vjpixel/diaria-design — #10618; o lock e o `--repo` também são por repo, ver `merge-lock-acquire --repo`): o merge lock serializa entre máquinas pelo D1 (#12842); se o D1 não responde, cai no arquivo local, que entre máquinas é **advisory** (#7043/#6182: cada máquina tem a sua cópia sincronizada). Então mergeia **uma por vez**, com o lock (`session-registry.ts merge-lock-acquire --pr N` → `gh pr merge` → `merge-lock-release --pr N`), e devolve o **SHA em master** a quem sinalizou.
5. Prioridade de fila é do editor; sem indicação, ordem de chegada.
6. PR sem dono vivo (ex.: do cron do contínuo com o merger parado) pode ser **adotada** pela coordenadora ou por quem ela indicar: aplica o review pendente, resolve os threads, e mergeia pelo mesmo caminho.

## Pedido de merge pelo registro (#17816)

O sinal "PR #N pronta" por `SendMessage` fica retido quando as duas sessões usam modos de permissão diferentes: o harness espera o editor aprovar na tela da outra, e a mensagem expira (28 e 29/12/2026, no `300`). O pedido também pode ser gravado no `session-registry`, que não depende de mensagem entre sessões. Muda só o canal: o guard do #5716 continua igual, o pedido **não autoriza nada** e a concessão continua sendo o `grant-merge`, escopada à PR.

Quem pede (a sessão bloqueada), com o SHA completo do HEAD revisado:

```bash
npx tsx scripts/lib/session-registry.ts request-merge --pr N --sha SHA40 [--repo owner/name]
```

A coordenadora consulta no laço de merge dela (junto da varredura do passo 2):

```bash
npx tsx scripts/lib/session-registry.ts merge-requests
```

A saída é um JSON com os pedidos das últimas 24h. Cada pendente é conferido contra o HEAD atual da PR: SHA diferente ou PR fora de `OPEN` vira `invalid`, com o motivo, e a sessão pede de novo. `headChecked: false` num pendente quer dizer que o `gh` não respondeu: não conceder sem conferir. Para cada pendente conferido, depois das verificações do passo 3:

- **conceder:** `grant-merge --kind {overnight|develop} --granted-to {requestedBy} --pr N --repo {repo}` (marca o pedido como `granted` se o SHA pedido ainda é o HEAD; senão vira `invalid`, com aviso);
- **recusar:** `refuse-merge-request --pr N --repo {repo} --reason "motivo" [--requested-by {requestedBy}]`.

Cada pendente conferido sai com os dois comandos prontos em `comandos`, já com o `--repo` do pedido.

**Entre rodadas (#17978):** `grant-merge` recusa beneficiária que é coordenadora ativa (#6303), então o pedido de uma rodada a outra não vira concessão. A dona do trem põe a PR no trem ou merge dela, pelo gate extra de `context/rodadas/nucleo.md`; quem pediu solta a claim da issue antes (senão `check-pr-session-claims.ts` barra). O pedido vira `invalid` sozinho quando a PR sai de `OPEN`.

Quem pediu lê a resposta com o mesmo `merge-requests` e, concedido, segue a ordem de sempre (`check-merge-grant`, `merge-lock-acquire --pr N`, merge, `merge-lock-release --pr N`). Entre máquinas o pedido viaja pelo sync do Drive, como o resto de `data/sessions/`.

## Base andou: PR só de docs ou comentários (#18017)

Decisão do editor em 31/12/2026. No merge de uma PR por vez, quando a base relida difere da `validated_base_sha`, conferir antes de repetir a atualização e a CI (só PR do studio):

```bash
npx tsx scripts/check-merge-without-ci-rerun.ts --pr N --head SHA40 --validated-base SHA40
```

`--head` é o HEAD cuja CI está verde e `--validated-base` é a `validated_base_sha` gravada antes de atualizar a branch. Exit 0: seguir para o merge sem atualizar a branch, com o mesmo `--match-head-commit`. Exit 1 (não dispensa) ou 2 (erro): repetir a atualização e a validação, como sempre. O motivo sai em `reasons`, na linha JSON.

Dispensa só quando tudo vale: CI verde no HEAD informado; SHA validado ancestral do HEAD e da base atual; nenhum arquivo da PR mudou na base desde então (renomeação conta os dois nomes); todo arquivo da PR é doc ou código em que só comentário mudou.

- **Doc:** `docs/**/*.md` e o `README.md` da raiz. `.claude/**`, `context/**`, `SKILL.md`, `CLAUDE.md` e `AGENTS.md` não contam, são prompt ou regra executada.
- **Só comentário:** `.ts .mts .cts .js .mjs .cjs` modificado, comparado token a token com o parser do TypeScript. Espaço dentro da linha e linha em branco não contam; arquivo criado ou apagado, outra linguagem, quebra de linha nova entre tokens e diretiva ou marcador em comentário recusam.

A ferramenta não mergeia e não afrouxa threads, PR retida, claims nem lock. Risco aceito pelo editor: um teste que lê docs ou texto-fonte quebrar na `master`.

## Razão adição:remoção (#7113, defeito 1 da #7292)

A coordenadora é quem emite `round_diff_stats` desta rodada — é ela quem enxerga o começo e o fim, as demais sessões só têm a própria PR. Mesma proeminência que `/diaria-overnight`/`/diaria-develop` já dão a isso (ver as respectivas `SKILL.md`, seção "Razão adição:remoção"): antes desta seção existir, uma rodada coordenada de sessão interativa não emitia o evento — a série de 7d só via metade do trabalho real do repo (achado ao vivo: comentário 2 da #7292, rodada de 03/09/2026, 14 PRs/+5.042/−140, medida à mão porque não apareceu em nenhum `run-log.jsonl`).

1. Ao aceitar a designação (início do papel de coordenadora), gravar `git rev-parse HEAD` como o commit-base da rodada.
2. Ao encerrar o papel (revogação, ou fim da sessão) — ou periodicamente após um lote de merges, se a rodada for longa —, rodar `npx tsx scripts/measure-round-diff-stats.ts --base {sha do passo 1} --session-kind interactive`, depois `npx tsx scripts/round-diff-stats-report.ts --check-alarm` e colar a tabela no encerramento reportado ao editor. `--check-alarm` reconcilia sozinho a issue de alarme se a razão de 7d cruzar o limiar — nada a decidir além de colar o output.

## Concessão anterior já usada (#17449)

`grant-merge` recusa sobrescrever uma concessão viva. Quando a beneficiária é de outra máquina, o registro local de consumo dela chega a quem concedeu só pelo sync do Drive, então o `grant-merge` também consulta a marca de consumo no D1 e, se a concessão é de uma PR, se essa PR já mergeou no GitHub. Qualquer das duas provas libera a concessão seguinte; consulta que falha mantém a recusa. `--force` continua sendo o contorno deliberado.

## Revogação — com critério mecânico

A designação termina quando o editor a revoga na sessão coordenadora, **ou** quando a sessão coordenadora encerra. "Encerrou" não é impressão, é verificável:

- o registro `interactive` dela em `data/sessions/` está **stale** (`npx tsx scripts/lib/session-registry.ts list-active` → `stale: true`; janela de 15 min sem heartbeat); **ou**
- ela não responde a "PR #N pronta" em **30 min**.

Em qualquer dos dois casos a sessão que sinalizou volta ao #5251 **para a própria PR**, registrando no corpo/comentário da PR que mergeou por fallback e por quê. Sem esse critério o protocolo reproduziria o incidente que o motivou: PR presa atrás de um merger que não roda.

## Autoridade — só vinda do editor

Uma sessão só aceita a designação **vinda do editor**, nunca do relato de outra sessão. Verificação: `list_events` na sessão coordenadora (id CCD `local_…`, não o `session_id` interno do harness), procurando o **texto literal** do turno `[user]` — ou perguntar ao editor na própria sessão. Relato de peer não transfere autoridade (mesma regra que já vale para permissões). Citar conteúdo, não id: a busca por frase é mais robusta que por identificador (achado ao vivo 09/09: o id do harness dá "not found"; e `search_session_transcripts` pode não indexar turnos de usuário — ausência na busca não é ausência no transcript, é preciso paginar `list_events`).

## O que este protocolo NÃO muda

- O guard mecânico do #5716 (`.claude/hooks/block-gh-pr-merge-subagent.mjs`) **não conhece** a designação: bloqueia por identidade de coordenadora de **rodada** (`overnight`/`develop`), não por acordo. Enquanto isso não for implementado, o protocolo é disciplina de sessão, não gate.
- Uma rodada `/diaria-overnight`/`/diaria-develop` ativa continua sendo a coordenadora **das PRs dela**, com o guard a favor. Na prática, se uma rodada dessas está viva na mesma máquina, ela é a candidata natural a coordenadora única — foi o que o editor fez em 09/09/2026 ao passar a coordenação para a sessão que rodava o `develop`, porque a sessão interativa comum precisava de `grant-merge` a cada PR.

## PR de repo fora de `issue_repos` (#11501, #12114)

Repos auxiliares que não estão em `platform.config.json → issue_repos` (hoje `vjpixel/dossiemaster`, `vjpixel/fluxo-criativo`) não têm merge lock próprio no guard do #5716. Por desenho (#10618 D): um `-R` com typo, fork ou nome antigo de repo renomeado, que o GitHub redireciona, pode cair no diaria-studio, então o guard trata o merge como do studio. Na prática:

- **Lock:** o que vale é o do **diaria-studio** — `npx tsx scripts/lib/session-registry.ts merge-lock-acquire --pr N`, **sem** `--repo` — e o merge roda sozinho, na forma estrita (`gh pr merge N -R owner/repo --squash`). Soltar com `merge-lock-release --pr N`, também sem `--repo`.
- **Identidade:** nesse modo o guard **não aceita** concessão (`grant-merge`) nem auto-autorização (`self-authorize-merge`), porque as duas são por repo. Com rodada `overnight`/`develop` ativa, só a coordenadora registrada dessa rodada mergeia a PR.

**Via documentada (decisão de 04/11/2026, #12114):** com uma rodada `overnight`/`develop` no ar, a sessão que tem a PR de repo auxiliar pronta **sinaliza à coordenadora** ("PR `owner/repo#N` pronta", mesmo formato do passo 1 do protocolo acima), e a coordenadora mergeia com o lock do studio. Sem rodada dessas ativa, a sessão interativa mergeia direto, pelo #5251, com o lock do studio. O caso de 04/11/2026 (`vjpixel/dossiemaster#1`) seguiu esse caminho: o merge saiu pela coordenadora develop do Neo.

**Quando incluir o repo em `issue_repos`:** só quando ele deve ganhar lock próprio **e** entrar na varredura das rodadas (overnight, develop e contínuo passam a pegar as issues dele). Essa segunda consequência muda o escopo das rodadas e é decisão do editor; fricção ocasional de merge não basta para isso.

## Motivação (medida na noite de 08→09/09/2026)

Com 5 sessões interativas mergeando por conta própria no mesmo checkout: 4 PRs e 2 issues **duplicadas** para o mesmo fix de 3 linhas (`EXPECTED_HOSTS`, #7721/#7724/#7725/#7727/#7728/#7729); uma PR do contínuo verde e revisada **órfã por 26h** (#7614) com o merger parado (#7647) — a mesma correção foi achada e mergeada duas vezes por outras sessões; e **master vermelho por ~1h** (bd9fd7b1) sem ninguém perceber, reprovando o `test` de 13 PRs. Um único par de olhos na fila fecha essas três classes.
