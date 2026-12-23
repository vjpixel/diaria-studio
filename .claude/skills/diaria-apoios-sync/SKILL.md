---
name: diaria-apoios-sync
description: Sincroniza o nível de recompensa de apoio (apoia.se) com o custom field `apoio_nivel` no Kit, projeta as cinco tags de audiência, as duas allowlists e os tokens de apoio e atualiza os caches do painel Apoios. Dry-run por padrão; `--push` grava de verdade. Não precisa de navegador. Uso — `/diaria-apoios-sync [--push] [--allow-partial] [--force-blast-radius]`.
---

# /diaria-apoios-sync

Fecha o loop entre o CRM de Apoios (apoia.se) e o Kit: escreve o nível de
recompensa (Amigo/Apoiador/Mantenedor/Patrono) no custom field `apoio_nivel` de
cada assinante apoiador. Sem argumento de data: roda sobre o estado atual.

Até o #11225 a skill gravava na Beehiiv e corrigia segmentos pelo Chrome. A
Beehiiv virou só arquivo: o script, o drift check e o refresh dos segmentos
saíram. No Kit, a audiência de envio é tag, nunca segmento (ver
`.claude/skills/diaria-mensal-apoiadores/SKILL.md`, "Audiência é TAG").

## Passo 1 — dry-run

```
npx tsx scripts/sync-apoio-nivel-kit.ts --show-emails
```

Os syncs mascaram o e-mail no log por padrão (#16392); `--show-emails` mostra o
endereço completo, necessário para o editor conferir o diff (vale também para as
projeções de tag do Passo 4).

Sem `--push`, nada é escrito no Kit. Pode escrever LOCALMENTE
(`contacts.jsonl`, `pending-promises.jsonl`), porque roda antes dois mecanismos
automáticos (#4490): reconsulta entradas do mês com mais de 8h e reconcilia
promessas pendentes, promovendo a contato quem confirmou pagamento. Falha nessa
reconciliação é aviso, exceto chave apoia.se rejeitada, que aborta.

Apresentar ao editor o diff impresso em stderr:
- adições e trocas de nível (`toApply`);
- remoções (`toRemove`), e se estão bloqueadas por dados parciais;
- contatos `sem_dados` pulados (nível desconhecido, nunca "sem apoio");
- apoiadores que não casaram por e-mail exato, com candidatos heurísticos;
- o veredito do guard de blast radius (limiar de 30%).

## Passo 2 — gate de decisão

**Mantido pelo #5321 ("Perguntar é exceção"), critério 1: escreve em massa em
assinantes reais, sem staging reversível equivalente a rascunho.** Perguntar ao
editor se aplica. Opções:
- **Aplicar** → rodar o nível com `--push` e, depois do Passo 3, o Passo 4 também
  com `--push`: esta resposta é a decisão explícita que grava nível, tags,
  allowlists e tokens (#16085), com ou sem `--push` na invocação da skill.
- **Só projeções** → nenhum `apoio_nivel` é escrito no Kit, e o Passo 4 roda com
  `--push` (o Passo 3 é pulado). Serve para corrigir tags, allowlists e tokens
  com o nível já certo ou com a remoção de nível bloqueada.
- **Não aplicar** → nenhum `apoio_nivel` é escrito no Kit, mas isso NÃO pula o
  Passo 4 (tags, allowlists e tokens, #16080): seguir para o Passo 3 (pulado, nada
  foi gravado), depois o Passo 4 em dry-run, sem `--push`, e então o Passo 5, que
  atualiza o painel. O diff de nível vazio segue o mesmo caminho: "nada a aplicar"
  não é "Não aplicar", e o Passo 4 roda do mesmo jeito, mas o gate oferece só
  "Só projeções" ou "Não aplicar" (dry-run das projeções).
- Guard de blast radius "EXCEDIDO": avisar que ele recusa o `--push` inteiro,
  adições inclusive, e que só `--force-blast-radius` passa. Perguntar se é isso
  mesmo.
- `sem_dados` bloqueando remoções: avisar que `--allow-partial` as força, e que
  sem a flag as adições e trocas são aplicadas e só as remoções ficam pendentes.

```
npx tsx scripts/sync-apoio-nivel-kit.ts --push [--allow-partial] [--force-blast-radius]
```

Nunca rodar `--push` sem o editor ter visto o diff do Passo 1. O `--push` da
invocação da skill não substitui este gate nem o dispensa: a autorização de
gravar vem só da resposta ao gate ("Aplicar" ou "Só projeções").

## Passo 3 — esperar o nível convergir

A releitura de `--push` confere cada escrita pelo GET singular, mas o endpoint de
lista do Kit serve `fields` defasado por um tempo, e os syncs de tag leem essa
lista. Projetar antes de convergir usa o nível antigo.

Repetir o dry-run do Passo 1 até os e-mails gravados saírem do diff. Enquanto
não saem, não reaplicar: esperar minutos e rodar de novo. Pulado se nada foi
gravado.

## Passo 4 — projetar tags, allowlists e tokens

Ramo próprio, independente do resultado do Passo 2 (#16080): roda depois de
"Aplicar" (após a convergência do Passo 3), depois de "Não aplicar" e quando o
diff de nível está vazio. Executar TODAS as projeções abaixo, inclusive nesses
dois últimos casos: um apoiador corrigido pode ter nível certo e recompensas
incompletas, e a recusa do blast radius no nível não tem relação com elas.
O `--push` deste passo vem da resposta ao gate do Passo 2, nunca da flag da
invocação: com "Aplicar" ou "Só projeções", mostrar primeiro o
dry-run de cada comando e então repetir com `--push`, depois de o editor ver o dry-run
(a resposta ao gate é a autorização, sem nova pergunta, salvo recusa de guard);
com "Não aplicar", executar todos os comandos no default (dry-run) e relatar o que
ficou pendente.
Nunca propagar automaticamente `--allow-partial` ou `--force-blast-radius`: cada
recusa exige mostrar o motivo e confirmação específica, como no Passo 2.

As cinco tags de audiência são projeção de `apoio_nivel`:

```
npx tsx scripts/sync-apoio-mensal-tag-kit.ts [--push]
npx tsx scripts/sync-apoio-voto-tema-tag-kit.ts [--push]
npx tsx scripts/sync-apoio-stack-tag-kit.ts [--push]
npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia [--push]
npx tsx scripts/sync-apoio-claude-semanal-tag-kit.ts [--push]
```

A tag `apoio-stack` é a audiência do e-mail do post semanal da Stack (Clube e acima desde o #12613; era só Núcleo, #12538).
A do voto (`apoio-voto-tema`, Conselho + Núcleo) é o eleitorado do tema do mês
(Manual de Bolso e Hora Prática, #14533).

O Manual usa `apoio-manual-de-bolso` (público `guia`) e o Claude em Dia usa
`apoio-claude-semanal`. Preservar as preferências/opt-outs que os scripts aplicam.

Regravar as duas allowlists de acesso, depois das tags:

```
npx tsx scripts/build-apoiador-allowlist.ts [--push]
npx tsx scripts/build-apoiador-allowlist.ts --manual-de-bolso [--push]
```

O default é a Retrospectiva (chave `emails`); `--manual-de-bolso` grava
`emails-manual-de-bolso`. O dry-run calcula a lista; a comparação com o KV e os
guards de dados parciais/blast radius ocorrem no `--push`. Nunca contornar uma
recusa nem considerar a projeção concluída se algum comando falhar.

Por último, preencher os tokens dos públicos elegíveis (idempotente):

```
npx tsx scripts/apoio-gate-tokens.ts [--push]
npx tsx scripts/apoio-preferencias-tokens.ts [--push]
```

O primeiro preenche `apoio_token` e a entrada reversa do link mágico; o segundo,
`pref_token` e sua entrada reversa. Respeitar `apoio_preferencias.enabled` e
`piloto_niveis`: campo vazio fora do piloto não é falha a corrigir ampliando o
público. Não criar campos, alterar config nem usar `--test-send` nesta skill.

Depois deles, a página `apoiador.diar.ia.br` (ligada em 22/12/2026, #16343):

```
npx tsx scripts/apoiador-tokens.ts [--push]
npx tsx scripts/apoiador-nucleo-desde.ts [--push]
```

O primeiro preenche `apoiador_token` e `apoiador_conteudo_token` (todos os
níveis) e as entradas KV dos dois; sem eles a pessoa recebe os links antigos. O
token sai do e-mail, então rodar de novo não troca o de quem já tem. Também não
apaga token de quem deixou de apoiar: o link segue abrindo, mas a página não
mostra bônus nem voto depois que o sync do nível tira a pessoa (exceção: pelo
botão do e-mail da votação, quem está no eleitorado da cédula aberta ainda
vota). O segundo grava
o início no Núcleo (contagem da caneca) a partir do `contacts.jsonl`; só
adiciona e sobrescreve.

Os três geradores de tokens renovam a validade das entradas KV (730 dias) a cada
`--push` (#16386). Revogar o link de uma pessoa, ou o segredo próprio
`APOIADOR_TOKEN_SECRET`: `docs/runbooks/poll-secret-rotation.md`.

Falha de config, campo ou segredo deve aparecer como pendência; não disparar
e-mail para validar. Em caso de falha, atualizar o painel no Passo 5 e relatar
a projeção incompleta, sem anunciar sucesso integral.

`sync-apoio-especial-tag-kit.ts` (tag `apoio-especial`) saiu deste passo em
01/12/2026 (#14533): o Artigo Especial deixou os níveis de apoio e o script
recusa com exit 2. A tag fica parada no Kit, sem nenhum envio que a use.

## Passo 5 — atualizar o painel Apoios

Roda sempre, também no ramo "Não aplicar", e depois da convergência:

```
npx tsx scripts/sync-apoio-segments-kit.ts
```

Só lê do Kit e grava `data/apoia-se/kit-segments.json` e
`data/apoia-se/kit-vinculo.json`. Leitura vazia sai não-zero sem sobrescrever.

## Passo 6 — relatório final

Apresentar ao editor:
- Resultado de cada uma das cinco tags, duas allowlists, três geradores de
  tokens e do início no Núcleo: aplicado, já em dia, dry-run ou pendente por
  guard/erro. Não imprimir
  valores de tokens no relatório.
- Quantas mutações foram aplicadas e quantas falharam, em cada sync.
- Apoiadores que **não casaram por e-mail exato** (`diff.notSubscribed`, #4490
  causa 3): pagam, mas o e-mail da apoia.se não bate com nenhum assinante ativo.
  **Não é necessariamente "não assina a newsletter"**, pode assinar com outro
  endereço. Cada entrada traz `candidates`
  (`scripts/lib/apoio-email-heuristics.ts`) para confirmação manual; **nunca casar
  um e-mail sozinho** a partir de um candidato.
- Promessas promovidas a contato nesta rodada (#4490 causa 4), se houver.

## Regras invioláveis desta skill

- **Dry-run é o default.** `--push` é sempre explícito, nunca implícito por
  contexto ("roda de novo" não vira `--push`). Ele vem da resposta ao gate do
  Passo 2 ("Aplicar" ou "Só projeções"), nunca só da flag da invocação.
- **Carência de 1 mês e guards são do código** (`scripts/lib/apoio-nivel-sync.ts`).
  Esta skill só invoca, apresenta o resultado e faz o gate humano.
- **Nunca usar `--force-blast-radius` ou `--allow-partial` sem confirmação
  explícita do editor.**

## Cadência (#4485 item 2)

Invocação manual. A task `Diaria-Apoios-Diff-Alarm` (systemd,
`scripts/lib/scheduled-tasks.ts`) roda todo dia só o DRY-RUN contra o Kit
(`scripts/apoios-diff-alarm.ts`) e manda e-mail ao editor quando há diff pendente.
Nunca dá `--push`: o gate do Passo 2 é a única forma de gravar.

### Por que a allowlist da Retrospectiva defasou (#16068)

A rotina responsável por regravá-la é `build-apoiador-allowlist.ts --push`.
O Passo 4 desta skill chamava só três syncs de tag, sem regravar o KV: atualizar
`apoio_nivel` ou `apoio-retrospectiva` não atualiza a chave `emails`. A skill
mensal documentava a população da allowlist, mas isso não garantia refresh a
cada entrada/correção de apoiador. O alarme diário só detecta diff de nível,
não aplica projeções nem regrava allowlists. O refresh agora faz parte de toda
execução em que o editor responde "Aplicar" ou "Só projeções" no gate do Passo 2,
mesmo sem mudança de nível (#16085); com "Não aplicar" as projeções rodam só em dry-run.
