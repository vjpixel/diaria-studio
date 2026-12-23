---
name: diaria-voto-tema
description: Votação do tema do mês (vira o Manual de Bolso e a Hora Prática) pelos apoiadores Conselho e Núcleo (#8371) — 1 clique, link único por pessoa, resultado parcial visível. Substitui o voto manual por e-mail. Uso — `/diaria-voto-tema abrir|enviar|placar|lembrete|fechar --ciclo AAMM [--dry-run|--push] [...]`.
---

# /diaria-voto-tema

Fecha a recompensa "voto no tema do mês" do nível Conselho (e do Núcleo,
que inclui o Conselho). **Desde 01/12/2026 (#14533, decisão do editor) o
voto escolhe o tema do mês, que define o Manual de Bolso e a Hora Prática
(#14545)**, não mais o tema do próximo Artigo Especial, que saiu dos níveis
de apoio (#12613) e cuja skill `/diaria-artigo-especial` foi desligada. A
sugestão de temas pelo Núcleo também saiu. Mecânica, eleitorado (tag
`apoio-voto-tema`, Conselho + Núcleo) e scripts seguem os mesmos; os paths
`data/artigo-especial/votacao/` e as rotas `especial.diar.ia.br/votacao/`
ficam com o nome antigo (renomear quebraria links e ciclos já gravados).

Histórico: a recompensa nasceu como "voto no tema do próximo Artigo
Especial" (antiga página `/apoiar`, removida no #8498; a campanha do
Apoia.se é a fonte) e só foi implementada na #8371 — até ali o editor
coletava votos por e-mail (BCC + resposta), com 1-2 votos em 5-10
destinatários nas duas rodadas que existiram.

**Requer a máquina com credenciais Cloudflare (`CLOUDFLARE_ACCOUNT_ID`/
`CLOUDFLARE_WORKERS_TOKEN`) e Kit (`KIT_API_KEY`)** — nenhum passo usa
navegador. Roda tanto no `300` (overnight/develop) quanto na máquina do
editor.

## Decisões já tomadas (editor, 18/09/2026 — não reabrir, issue #8371)

| Pergunta | Decisão |
|---|---|
| Eleitorado | Conselho + Núcleo (sem preço na copy, decisão #11200), tag Kit `apoio-voto-tema` (`platform.config.json` → `kit_votacao.audience_tag`) |
| Mecanismo | 1 clique, link único por pessoa (token opaco, mesmo formato do "É IA?") |
| Cédula | O editor propõe os N candidatos (sem rodada prévia de coleta) — `data/artigo-especial/votacao/{aamm}/ballot.json` |
| Destino do clique | Página do apoiador (`apoiador.diar.ia.br`, desde 22/12/2026, #15950): vota e já vê o placar. Quem não tem `apoiador_token` no Kit cai na página antiga de resultado parcial, com o `voto_token` |
| Troca de voto | Permitida — último clique vence |
| Visibilidade do placar | Contagem pública, nunca quem votou |
| Empate | NÃO resolvido automaticamente — `voto-tema-close.ts` recusa declarar vencedor e sai com exit 3; decisão editorial via `--forcar-vencedor N` |
| Ciclo | `AAMM` (mês do tema votado, o do Manual de Bolso, desde #14533; antes, mês de publicação do artigo) — formato de 4 dígitos, nunca `AAMMDD` (diária) nem `YYMM-MM` (mensal) |

Arquitetura completa (KV, rotas do worker, diagrama): corpo da issue #8371 e
docstrings de `workers/artigos/src/voto-tema-core.ts`/`voto-tema.ts`.

## Comandos

### `abrir --ciclo AAMM`

Escreve `data/artigo-especial/votacao/{aamm}/ballot.json` (título + `prazo` +
opções; `prazo` é obrigatório desde #9260, ISO 8601 com fuso, ex.
`"2026-09-27T09:00:00-03:00"` — aparece no e-mail e no placar, e o worker
recusa voto depois dele mesmo sem `voto-tema-close.ts`) **antes** de rodar — é o editor quem escreve a cédula, a skill só valida.
Roda `voto-tema-open.ts`: resolve o eleitorado (tag Kit), calcula 1 token
por pessoa, grava a tabela reversa `polltoken:{token} -> email` no KV,
patcha o custom field `voto_token` no Kit, e grava
`tema:ballot:{aamm}` (com `eleitores[]` como hash, nunca e-mail cru).

**Revisão de texto ANTES do `--push` (#11199, sempre, sem perguntar).** A
cédula vai pro KV no `abrir`; corrigir depois exige `voto-tema-open.ts --force`
e regravar o broadcast (foi o que aconteceu no ciclo 2611):

1. Passar `Skill("humanizador", ...)` (rubric completo) no `titulo` da votação
   e no `titulo`/`descricao` de cada opção de `ballot.json`, aplicando o que ele
   apontar.
2. Passar `mcp__clarice__correct_text(...)` no mesmo texto, aceitando as
   sugestões, depois de salvar as sugestões em `{S}.json` (array `[{from,to,...}]`), rodar `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json` e aplicar só o filtrado (ruído do MCP, #11798; exit ≠ 0 = não aplicar, avisar o editor) (#4514). Preservar `n`, `prazo` e `proponente`.
3. Gravar o resultado em `ballot.json` e marcar a revisão:
   `npx tsx scripts/voto-tema-marcar-revisado.ts --ciclo AAMM --humanizador --clarice`.
   O marcador guarda o hash do texto: qualquer edição posterior da cédula o
   invalida, e `publish-voto-tema-kit.ts --push` recusa criar o rascunho
   (eleitorado e lembrete) sem marcador válido ou com o KV diferente da cédula
   revisada. `voto-tema-open.ts` só avisa; o bloqueio é no envio.

Clarice indisponível = halt banner (#738), nunca marcar sem a passada.

```
npx tsx scripts/sync-apoio-nivel-kit.ts --push          # se a base de apoio mudou desde o último sync
npx tsx scripts/sync-apoio-voto-tema-tag-kit.ts --push   # projeta apoio_nivel → tag apoio-voto-tema
npx tsx scripts/voto-tema-marcar-revisado.ts --ciclo AAMM --humanizador --clarice  # depois das 2 passadas
npx tsx scripts/voto-tema-open.ts --ciclo AAMM --dry-run
npx tsx scripts/voto-tema-open.ts --ciclo AAMM --push
```

**Antes do 1º uso real, rodar o teste decisivo da merge tag** — desde #9261
automatizado: `npx tsx scripts/publish-voto-tema-kit.ts --ciclo AAMM --test-send --push`
(tokens para os membros de `diaria-test-email`, broadcast `[TESTE]` filtrado,
releitura do filtro, agendado +2 min; recusa antes de gravar se os custom fields
do apoiador não existirem no Kit). Ao clicar, conferir primeiro que o endereço é
`apoiador.diar.ia.br`: a página antiga (`especial.diar.ia.br`) também recusa quem
não é eleitor, e nela o link novo não foi testado. Na página certa, o esperado é
"Seu voto não foi registrado", nunca "Não foi possível abrir sua página"; se o
endereço de teste for de um eleitor, o clique vota de verdade. Procedimento manual original (corpo da
#8371 — a #8371 não confirmou isto ao vivo, é o único desconhecido de
plataforma do plano): criar o custom field `voto_token` no Kit (se ainda
não existir), popular o do próprio editor, mandar um broadcast de teste
escopado à tag `diaria-test-email` com o link montado, e ler o e-mail
recebido (Gmail MCP) pra confirmar que `{{ subscriber.voto_token }}`
substituiu. Se NÃO substituir, o transporte precisa trocar pra Brevo
transacional (`sendTransactionalEmail`) — mudança de 1 script só
(`publish-voto-tema-kit.ts`), o resto do desenho (worker, cédula, apuração)
não muda.

### `enviar --ciclo AAMM [--audience eleitorado|pendentes]`

Roda `publish-voto-tema-kit.ts`: cria o broadcast **sempre como rascunho**
(`send_at: null`, `public: false`). **Gate humano obrigatório antes de
qualquer disparo real** (`AskUserQuestion` — irreversível para terceiros,
critério 1 de "Perguntar é exceção" no `CLAUDE.md`): test-send pra
`diaria-test-email`, conferência visual + clique real de teste, e só então
o editor dispara manualmente no painel do Kit.

Antes do `--push` (#11199): passar Humanizador e depois Clarice no texto
COMPLETO do e-mail (intro fixa + assunto + cédula; o `--dry-run` mostra o
assunto). Ajuste na cédula → gravar em `ballot.json`, rodar de novo
`voto-tema-marcar-revisado.ts` e regravar o KV com `voto-tema-open.ts --push
--force`. Ajuste na intro ou no assunto (copy fixa) → corrigir também o
template (`renderVotoTemaEmailHtml` e os assuntos em `publish-voto-tema-kit.ts`)
antes de criar o rascunho. O `--push` recusa sem marcador válido; o `--dry-run`
avisa.

```
npx tsx scripts/voto-tema-marcar-revisado.ts --ciclo AAMM --check
npx tsx scripts/publish-voto-tema-kit.ts --ciclo AAMM --dry-run
npx tsx scripts/publish-voto-tema-kit.ts --ciclo AAMM --push
```

### Caixa de divulgação após o envio (#11200)

Depois que o editor confirmar o disparo do e-mail, adaptar a caixa aos temas
EXATOS de `data/artigo-especial/votacao/{AAMM}/ballot.json`. Não enviar o
broadcast para executar este passo. Em `abrir`, apenas preparar a copy;
no `enviar`, publicar a caixa após o disparo confirmado, inclusive em resume.

1. Gerar a proposta sem escritas editoriais:
   `npx tsx scripts/update-voto-tema-box.ts --ciclo AAMM --dry-run`.
2. Passar o CORPO por `Skill("humanizador", ...)` e
   `mcp__clarice__correct_text(...)`, aplicando as sugestões, depois de salvar as sugestões em `{S}.json` (array `[{from,to,...}]`), rodar `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json` e aplicar só o filtrado (ruído do MCP, #11798; exit ≠ 0 = não aplicar, avisar o editor) (#4514).
   Preservar títulos das opções, prazo e URL UTM. Salvar a copy revisada em
   `data/artigo-especial/votacao/{AAMM}/divulgacao-revisada.md`.
3. Publicar no arquivo único `data/snippets/voto-tema-divulgacao.md`:
   `npx tsx scripts/update-voto-tema-box.ts --ciclo AAMM --copy data/artigo-especial/votacao/AAMM/divulgacao-revisada.md --push`.
   O script valida Conselho e Núcleo e recusa preços em reais/nomes antigos.
   Nunca criar arquivo ativo por ciclo. Slot 1 é pinado via `box-slot-pin.ts`;
   o claim `data/artigo-especial/votacao/divulgacao-claim.json` impede outro
   ciclo de sobrescrever caixa ativa e guarda o fallback para o fechamento.
   Lock existente é bloqueio real: investigar o processo dono; nunca apagar
   lock ou claim para contornar uma execução em curso.

**Pin de recompensa no mesmo slot (#16279):** o `scheduled_pins` das caixas do
Manual de Bolso e da Hora Prática vence o pin da votação. Se o script imprimir
`AVISO: ... o pin de recompensa vence nela`, repetir o aviso ao editor e, depois
do `--push` da caixa, re-rodar o Passo 8b de `/diaria-manual-bolso`, que pula as
datas já ocupadas.

**Prazo e promessa de participação:** abaixo de 48h o script avisa que pode
não haver tempo para confirmar apoio, sincronizar e entregar o link. Não
estender `ballot.prazo`, nem prometer voto neste ciclo sem conferir essa
cadeia. A copy explicita a dependência de confirmação e entrega antes do
prazo. `expires:` é o dia ANTERIOR ao prazo em Brasília: como o header tem
precisão diária e inclusiva, não anunciamos aquisição no dia do fechamento.
A seleção diária desativa o pin vencido e volta ao ranking automaticamente
(#10174), mesmo sem executar `fechar`; o config persistido só é restaurado
no arquivamento. Não remover expires para satisfazer avisos do Stage 4.

**Ciclo 2611:** preservar pin manual da #11202 e seu revert (slot 1
`amazon-loja-divulgacao.md`, sem pin, após 27/10). Não adotar esse pin manual
como claim automático nem alterar cédula/prazo para encaixar a divulgação.

### Novos apoiadores durante a votação

Enquanto o prazo estiver aberto, reexecutar a sequência quando houver novo
apoio confirmado (antes dos lembretes e em cada execução desta skill):

```
npx tsx scripts/sync-apoio-nivel-kit.ts --push
npx tsx scripts/sync-apoio-voto-tema-tag-kit.ts --push
npx tsx scripts/voto-tema-open.ts --ciclo AAMM --incremental --push
```

`--incremental` lê a cédula do KV, recusa ciclo fechado/vencido e só adiciona
hashes após preparar KV + `voto_token` no Kit. Nunca usar `--force` para
incluir apoiador novo: opções, prazo, abertura e votos devem permanecer.
Executar operações de escrita do MESMO ciclo em série e numa única máquina;
o lock local não coordena duas máquinas e o KV não oferece compare-and-swap.
Depois, preparar o link individual para cada novo apoiador a partir de seu
`voto_token` no Kit (um link por opção N da cédula:
`https://especial.diar.ia.br/votacao/AAMM/N?t=TOKEN`).
Conferir destinatário e token; apresentar rascunho ao editor e entregar pelo
Kit somente após o gate humano. Não reenviar o broadcast antigo para toda a
tag nem afirmar que o sync sozinho entregou o link. Nenhum envio automático
novo está autorizado por este passo.

### `placar --ciclo AAMM`

Só leitura — `voto-tema-stats.ts`, sem gate. `--json` para consumo
programático.

```
npx tsx scripts/voto-tema-stats.ts --ciclo AAMM
```

### `lembrete --ciclo AAMM`

Marca quem ainda não votou com a tag `voto-tema-pendente`
(`voto-tema-lembrete.ts`), depois `enviar --audience pendentes` pra criar o
rascunho do 2º broadcast (mesmo gate humano do `enviar` acima antes de
disparar). O lembrete tem assunto próprio: passar Humanizador + Clarice nele
também, e o guard do marcador `revisado` vale igual (#11199).

```
npx tsx scripts/voto-tema-lembrete.ts --ciclo AAMM --push
npx tsx scripts/publish-voto-tema-kit.ts --ciclo AAMM --audience pendentes --push
```

### `fechar --ciclo AAMM [--forcar-vencedor N]`

Apura o resultado final e grava `tema:result:{aamm}` (congela o placar; o
worker passa a recusar novos votos). Empate → exit 3, sem gravar nada;
rodar de novo com `--forcar-vencedor N` depois da decisão editorial.

```
npx tsx scripts/voto-tema-close.ts --ciclo AAMM --dry-run
npx tsx scripts/voto-tema-close.ts --ciclo AAMM --push
```

Depois do fechamento confirmado (também no resume de ciclo já fechado),
arquivar a caixa e restaurar o slot anterior, respeitando troca manual:

```
npx tsx scripts/update-voto-tema-box.ts --ciclo AAMM --archive --dry-run
npx tsx scripts/update-voto-tema-box.ts --ciclo AAMM --archive --push
```

O arquivo vai para `data/snippets/_arquivo/{AAMM}-voto-tema-divulgacao.md`.
Claim de outro ciclo recusa o arquivamento. Sem claim, não tocar caixa manual.

## Guard de publicação

Nenhum destes scripts dispara e-mail sozinho — `publish-voto-tema-kit.ts`
só cria RASCUNHO. Disparar (`send_at`, ou apertar "Send" no painel do Kit)
é sempre ação humana, fora desta skill.
