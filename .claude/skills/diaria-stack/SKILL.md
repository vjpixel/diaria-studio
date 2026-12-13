---
name: diaria-stack
description: Escreve o texto PRÓPRIO do post semanal do Radar de Notícias Stack na comunidade Circle (#11184) — abertura e descrição dos itens de Lançamentos, Use melhor e Radar, no ângulo de quem constrói. Termina APROVANDO o ciclo, com confirmação do editor, para o envio automático de segunda 06:00 BRT; `--publish` envia na hora (sai publicado). Uso — `/diaria-stack [AAMMDD-da-segunda] [--publish] [--reselect]`.
disable-model-invocation: true
---

# /diaria-stack

Post semanal da diar.ia.br no espaço "Radar de Notícias Stack" da comunidade
Circle da Stack (`plataforma.stack.com.br/c/radar-de-noticias-stack`). O
transporte já existe (#10904): `scripts/publish-circle-stack.ts` monta a
seleção da semana a partir das edições diárias, renderiza a prévia e, só com
`--publish`, envia ao webhook n8n da Stack. A task de sábado 09:25 BRT
`Diaria-Circle-Stack-Weekly-Preview` (servidor `300`) roda esse publicador em
dry-run para a próxima segunda e abre uma issue `bloqueio-execucao` avisando
que a prévia está pronta. A task de segunda 06:00 BRT
`Diaria-Circle-Stack-Weekly-Publish` (#11778) envia o ciclo, mas só se ele foi
aprovado nesta skill (Passo 6), e manda e-mail ao editor com o resultado em
todos os casos. O e-mail aos apoiadores Clube+ sai antes, no sábado 12:00
BRT, agendado pela própria aprovação (#15391).

Esta skill escreve o que faltava (decisão do editor de 22/10/2026 na #10904:
o público da Stack é específico e o conteúdo é **próprio, diferente do
LinkedIn**):

- a **abertura** do post, para quem constrói (vence o resumo automático com a
  1ª frase de cada destaque, #11186);
- a **descrição** de cada item de Lançamentos, Use melhor e Radar
  (`stackNote`, substitui o texto da newsletter na lista).

Os **destaques não mudam**: título e 1º parágrafo do corpo saem iguais aos da
diária, sem "Por que isso importa" (pedido do editor de 23/10/2026, poupa
revisão; recorte do #14420). No Circle nenhum título linka a fonte: a linha
"Edição de DD/MM" leva à edição da diar.ia.br; o e-mail aos apoiadores mantém
o link da fonte nos títulos (#14420). O render ignora
`stackNote` em destaque, e o agente nem recebe destaque como item a escrever.

Peças: `.claude/agents/stack-writer.md` (escrita), `scripts/circle-stack-copy.ts`
(insumo do agente, validação, gravação na seleção; lógica pura em
`scripts/lib/circle-stack-copy.ts`), `scripts/publish-circle-stack.ts` (seleção,
prévia, envio).

## Argumentos

- `AAMMDD` (opcional) — a **segunda-feira de publicação** (a semana de
  conteúdo é a de segunda a sexta anteriores). Omitido: resolver com
  `npx tsx scripts/publish-circle-stack.ts --resolve-skill-default-monday`
  (só lê o state local, não grava nada) e usar o `publishMonday` do JSON. A
  regra parte da segunda de hoje ou da anterior, como o publicador (de
  segunda a quinta); de sexta a domingo assume sempre a segunda seguinte,
  publicado ou não o ciclo anterior (#11784, #11868): a task de segunda só
  envia o ciclo da própria segunda, então aprovar a segunda vencida não
  serviria para nada. Envio atrasado do ciclo anterior só com `AAMMDD`
  explícito e `--publish`. Imprimir o `banner` do JSON, que diz por que
  pulou. Nunca parar para confirmar a data. Como a skill
  roda no fim de semana, antes do envio de segunda 06:00 (#11778), o caso
  normal é cair na próxima segunda (a semana anterior já saiu pela task); na
  própria segunda antes das 06:00, cai na data de hoje. Na segunda a partir
  das 06:00 e de terça a quinta, o JSON vem com `scheduledRunPast: true`
  (#11877): a task deste ciclo já rodou e não roda de novo, então o Passo 6
  não se aplica (o `--approve` recusa) e o ciclo só sai com `--publish`;
  sem a flag, a skill termina na prévia do Passo 5 e diz isso ao editor. O publicador, chamado
  sem `--publish-monday`, segue com a regra antiga: o catch-up do timer
  depende dela.
- `--publish` — depois da prévia e da confirmação do editor (Passo 7), envia
  o post NA HORA. Sem a flag, a skill termina na aprovação do Passo 6 e o
  envio fica para a task de segunda 06:00.
- `--reselect` — refaz a seleção da semana do zero (repassado ao Passo 1).
  Apaga os ajustes manuais da seleção anterior, inclusive o texto desta skill.

## Guard de execução

- **Nunca** rodar o Passo 7 sem `--publish` passado pelo editor NESTA
  invocação, e nunca rodar o Passo 6 nem o 7 dentro de `/diaria-overnight`,
  `/diaria-continuo` ou `/diaria-develop`: o webhook publica na hora numa
  comunidade de terceiro e não há como apagar pela API, e a aprovação do
  Passo 6 autoriza esse envio na segunda. Rodadas autônomas podem mexer no
  código desta skill, nunca aprovar nem executar o envio.
- Os Passos 1 a 4 só leem e gravam arquivos locais do ciclo
  (`data/weekly/{cycle}/`); o dry-run do publicador não chama a rede além do
  agente de tradução de títulos (#11005). O Passo 5 publica um Artifact, que é
  rede: só a sessão top-level tem a ferramenta, e rodada autônoma sem ela segue
  o fallback do Passo 5. O Artifact nunca envia nada à Stack.

<!-- anchor: passo-1 -->
## Passo 1 — Seleção e prévia de partida (dry-run)

```bash
npx tsx scripts/publish-circle-stack.ts --publish-monday {AAMMDD}
```

(com `--reselect` se a skill recebeu a flag). Monta ou reusa
`data/weekly/{cycle}/_internal/circle-stack-selection.json`, traduz títulos em
inglês (o editor revisa na seleção) e grava a prévia. Os avisos (`⚠`) que ele
imprime entram no resumo do Passo 5. Eles são recalculados a cada execução
sobre a seleção atual (#12553): título reescrito à mão deixa de ser "traduzido
— revisar", e dia sem diretório de edição (feriado) não conta como edição
faltando.

Item que o editor tira da semana vai para o campo `excluded` da seleção
(`[{ "title": "...", "note": "..." }]`, ou `url`; #12557), nunca só apagado da
seção: assim ele não volta em "Outros destaques da semana" e sobrevive ao
`--reselect`. Gravar o `title` (a entrada só por `url` não alcança "Outros
destaques" depois que o item sai da seção).

Comandos para não editar o JSON à mão (#15396, mesmas restrições do `--swap
URL_SAI --with URL_ENTRA` do #14851: sem `--publish`, sem `--reselect`, uma
mudança por vez):

- `npx tsx scripts/publish-circle-stack.ts --publish-monday {AAMMDD} --remove URL`
  tira o item, grava `{url, title}` em `excluded` e apaga a nota dele de
  `circle-stack-copy.json` (senão o `--apply` do Passo 4 acusa nota órfã);
- `npx tsx scripts/publish-circle-stack.ts --publish-monday {AAMMDD} --add URL --section lancamentos|radar|useMelhor`
  acrescenta um candidato da semana no fim da seção, até o teto dela
  (`DEFAULT_CAPS`; seção cheia pede `--swap`). O item entra sem `stackNote`:
  voltar ao Passo 2.

Os dois avisam quando a abertura escrita cita o item que mudou.

Seleção com título sem sinal de português ainda não revisado (#11161) não
impede esta skill de escrever; só bloqueia o `--publish` lá na frente.

## Passo 2 — Texto próprio (agente `stack-writer`)

```bash
npx tsx scripts/circle-stack-copy.ts --publish-monday {AAMMDD} --manifest > {scratchpad}/stack-manifest-{cycle}.json
```

```
Agent(subagent_type="stack-writer", prompt="Manifest: {scratchpad}/stack-manifest-{cycle}.json")
```

O agente grava `data/weekly/{cycle}/_internal/circle-stack-copy.json` com
`{cycle, opening, notes: [{url, stackNote}], videoDescription}`. Os itens com `tool` no manifest
vêm das fontes oficiais das ferramentas dos cursos (#10952) e ganham o ângulo
de uso daquela ferramenta. `videoDescription` (#12549 item 6, decisão do editor
de 10/11/2026) só existe quando o manifest traz `video`: a descrição do principal
vídeo da semana (#13023; a seleção segue sendo o mais visto), escrita só com os fatos do destaque que ele comenta
(o D1 da edição do vídeo, lido da seleção ou do `02-reviewed.md`). O `--apply`
grava em `video.description`.

<!-- anchor: passo-3 -->
## Passo 3 — Humanizador e Clarice

Na ordem da diária. `{C}` = o `circle-stack-copy.json`.

1. Humanizador, passe completo, sobre os textos:
   ```
   Skill("humanizador", "Leia {C}, humanize SÓ os campos opening, notes[].stackNote e videoDescription (se existir) (passe completo), calibrando a voz com data/past-editions-recent.md, e salve no mesmo arquivo sem tocar cycle, url nem notes[].planoGratuito (o selo de plano gratuito, cujo trecho é cópia literal da fonte, #14538). Tetos: opening curta, alvo ~200 e no máximo 280 caracteres, uma ideia por frase e sem aposto longo; cada stackNote 240 caracteres e no máximo 2 frases; videoDescription 280 caracteres, sem fato novo. Sem markdown, sem URL, sem emoji, sem seta, sem conselho ao leitor (deveria/vale/precisa).")
   ```
2. Clarice: `mcp__clarice__correct_text` sobre a abertura, sobre cada
   `stackNote` e sobre a `videoDescription`, uma chamada por vez (serial, #4952). Mais uma chamada, a
   sonda de erro conhecido (#15042, regra do #14849): mandar pelo MCP o texto de
   `npx tsx scripts/clarice-filter.ts --probe-text` e gravar o array devolvido em `{P}.json`. Filtrar as sugestões com
   `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json --probe {P}.json` (ruído do MCP, #11798) e aplicar as filtradas
   (aceitar as sugestões da Clarice é o padrão do projeto) e regravar `{C}`.
   Exit 3 do filtro = a sonda voltou com 0 sugestões, a Clarice respondeu sem revisar: é Clarice indisponível.
   Clarice indisponível = halt banner (#738), nunca seguir em silêncio.

<!-- anchor: passo-4 -->
## Passo 4 — Validar e gravar na seleção

```bash
npx tsx scripts/circle-stack-copy.ts --publish-monday {AAMMDD} --apply
```

Valida o arquivo inteiro contra a seleção (um texto para cada item de lista,
nenhuma URL a mais, mesmo ciclo, tetos, sem markdown/URL/emoji/seta,
"agêntico", sem conselho ao leitor, #12549; descrição do vídeo presente
quando há vídeo e sem número fora do destaque comentado) e só então grava
`opening`, `stackNote` e `video.description` na seleção. `exit 1`
lista os problemas e não aplica nada: corrigir `{C}` (à mão para ajuste
pontual, ou de volta ao Passo 2 com os problemas no prompt do agente) e
rodar de novo. Nunca editar a seleção direto para contornar a validação.

<!-- anchor: passo-5 -->
## Passo 5 — Prévia final em Artifact (#11769)

```bash
npx tsx scripts/publish-circle-stack.ts --publish-monday {AAMMDD}
```

Re-renderiza com o texto novo (a seleção é reusada). Rodar também o dry-run do
e-mail aos apoiadores Clube+ (#12538, #12613), que grava
`_internal/circle-stack-email-preview.html` e não chama o Kit:

```bash
npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday {AAMMDD}
```

O e-mail é o mesmo post (sem a linha "Assine a diar.ia.br", com UTM
`stack-email`), então não tem texto próprio a revisar: o resumo do Passo 5 só
cita o assunto que o dry-run imprimiu. A prévia vai SEMPRE para
um Artifact, com ou sem `--publish`; o chat leva só o link e um resumo de
uma linha (título e estado do ciclo), nunca o post inteiro.

1. **HTML** em `data/weekly/{cycle}/_internal/circle-stack-preview.html`,
   GERADO pelo dry-run acima (`renderCircleStackPreviewHtml`,
   `scripts/lib/circle-stack-preview-html.ts`, #12555) a partir da mesma
   seleção e do payload. Nunca escrever nem editar o HTML à mão: ajuste
   (vídeo, Radar, título) vai na seleção e o dry-run regrava a prévia. Ele traz:
   - o post inteiro, com os links, e o texto escrito para a Stack (abertura e
     `stackNote`) em destaque visual;
   - o título que vai ao webhook (`payload.titulo` em
     `_internal/circle-stack-payload.json`; a prévia já usa esse título, #11237)
     e o estado do ciclo na Stack (`draft`/`published`/`unknown`);
   - os avisos da seleção: títulos traduzidos com o original ao lado
     (`titleOriginal`), título sem sinal de português não revisado (bloqueia o
     `--publish`), link fora das regras, edição faltando;
   - o comando de envio e o aviso de que `--publish` publica o post NA HORA, sem
     rascunho.
2. **Publicar**, na ordem: ler `data/weekly/{cycle}/_internal/circle-stack-artifact.txt`
   ANTES de criar qualquer coisa (é o que vale em sessão nova ou rerrodada).
   - **Com URL gravada e não vazia (#11878):** ler o artefato primeiro,
     `Artifact(action: "read", url: "{URL do .txt}")` (publicar num artefato
     que a sessão não leu é recusado), e então republicar no mesmo endereço:
     `Artifact(file_path: "{caminho absoluto do HTML}", url: "{URL do .txt}", description: "Prévia do post semanal da Stack")`,
     sem `icon` (o artefato mantém o que já tem).
   - **Sem arquivo, com URL vazia, ou se a LEITURA falhar** (artefato apagado
     ou inacessível): criar um novo,
     `Artifact(file_path: "{caminho absoluto do HTML}", title: "Stack {cycle}", description: "Prévia do post semanal da Stack", icon: "news")`,
     e sobrescrever o `.txt` com a URL retornada.
   - **Leitura ok e republicação falhando:** não criar outro artefato (o
     primeiro ainda existe e ficariam dois vivos para o mesmo ciclo); seguir o
     fallback do item 3.
3. **Fallback:** `Artifact` indisponível ou falhando (inclusive em sessão sem a
   ferramenta) é warning-only: avisar o editor, mostrar a prévia no chat (caminho
   do `.md` e o post inteiro) e seguir para o Passo 6 (ou 7). A confirmação continua
   sendo do editor, nunca é pulada.
4. Apresentar o link do artefato ao editor ANTES do Passo 6 e do Passo 7.
   Rodar a skill sem `--publish` termina, depois do Passo 6, com esse link.

<!-- anchor: passo-6 -->
## Passo 6 — Aprovação para o envio de segunda 06:00 (#11778)

A aprovação autoriza um envio irreversível para terceiros (critério 1 de
"Perguntar é exceção"), então a skill para UMA vez: `AskUserQuestion` com a
prévia do Passo 5 à mão — "Aprovar o ciclo {cycle} para o envio automático de
segunda {AAMMDD} às 06:00?" (opções: aprovar / não aprovar). Com `--publish`,
pular este passo e ir ao Passo 7. `AskUserQuestion` falhando = halt banner
(#3938), nunca aprovar sem a resposta. Com o "aprovar":

```bash
npx tsx scripts/publish-circle-stack-scheduled.ts --approve --publish-monday {AAMMDD}
```

Grava `data/weekly/{cycle}/_internal/circle-stack-approval.json` com o sha256
da seleção atual. Recusa seleção com link fora das regras do canal ou título
sem sinal de português não revisado, ciclo já publicado, segunda que já
passou (#11868: a task nunca a enviaria) e a segunda de hoje a partir das
06:00 (#11877: a execução do dia já saiu e o timer não roda de novo). Com
`scheduledRunPast: true` na data resolvida, pular este passo: dizer ao editor
que o envio agendado já passou e que o ciclo só sai com `/diaria-stack
{AAMMDD} --publish`. Editar a seleção
depois da aprovação a invalida (a task não envia e manda "Não enviado"):
aprovar de novo. Desfazer: `--revoke --publish-monday {AAMMDD}`.

O mesmo `--approve` agenda o e-mail aos apoiadores Clube+ pelo Kit (#15391,
#12538, tag `kit_stack.audience_tag`) para o **sábado 12:00 BRT** do ciclo, ou
para daqui a 5 min se a aprovação veio depois desse horário, com a seleção
aprovada e as mesmas travas do envio (conteúdo, audiência, releitura). A saída
diz o horário ("agendado para DD/MM HH:MM BRT"); levar a linha ao editor.
Re-aprovar com a seleção editada cancela o agendado (exclusão conferida) e
recria; com o e-mail já saído, a nova seleção vale só para o Circle. O
`--revoke` cancela o e-mail que ainda não saiu. Aprovando na própria segunda
(antes das 06:00), o e-mail não é agendado: a task das 06:00 o envia, para
que só uma máquina crie o broadcast do ciclo (#15492). E-mail recusado ou com
incidente sai `exit 1` com a aprovação do Circle gravada: levar o motivo
literal ao editor.

Na segunda às 06:00 a task envia ao Circle (o e-mail já foi agendado na
aprovação: ela só registra "já agendado", e envia ela mesma só se o ciclo não
tiver registro do e-mail) e manda e-mail ao editor com o resultado:
Publicado, Ambíguo (conferir no Radar), Falhou (erro literal) ou Não enviado
(sem aprovação, fora da segunda ou trava da seleção). Ela nunca repete o envio
nem usa `--force`.

## Passo 7 — Envio na hora (só com `--publish`)

Publicar é irreversível para terceiros (critério 1 de "Perguntar é exceção"),
então a skill para UMA vez: `AskUserQuestion` com a prévia do Passo 5 à mão —
"Publicar agora no Radar de Notícias Stack e enviar o e-mail aos apoiadores
do Clube para cima?" (opções: publicar / não publicar). `AskUserQuestion` falhando = halt banner (#3938), nunca publicar
sem a resposta. Com o "publicar":

```bash
npx tsx scripts/publish-circle-stack.ts --publish-monday {AAMMDD} --publish
```

Depois, o e-mail aos apoiadores Clube+ (#12538), mesmo se o envio ao Circle
falhar por erro de entrega (a confirmação do editor cobre os dois). Ele
reaplica as travas de conteúdo do Circle (`circle_stack.enabled`, link fora das
regras, título não revisado): se o Circle recusou o conteúdo, o e-mail recusa
igual, então corrigir a seleção e rodar os dois de novo.

```bash
npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday {AAMMDD} --send
```

Ele agenda o broadcast no Kit para daqui a 5 minutos (o "enviar agora" da
API). Ciclo já enviado (`_internal/circle-stack-email-published.json` com
`status: sent`) sai com exit 0 sem reenviar. Recusa tag ausente ou vazia e
travas de conteúdo (exit 2, guard: nada criado nem pendente, corrigir e rodar
de novo). Registro ambíguo (tentativa anterior sem confirmação) ou lock que
sobrou são incidente (exit 1), e o broadcast é cancelado sozinho, com a
exclusão conferida, se a releitura não confirmar audiência e agendamento.
Incidente: levar o erro literal ao editor e não reexecutar antes de conferir o
Kit (o `--force` cria um broadcast novo).

O publicador recusa sozinho ciclo já publicado ou ambíguo (só `--force`,
que esta skill nunca passa sem pedido explícito do editor), link não oficial
em Lançamentos/Use melhor e título sem sinal de português não revisado. Erro
dele vai literal ao editor. Depois do envio, conferir o estado com o resolver
determinístico (#573) antes de dizer "publicado":
`_internal/circle-stack-published.json` com `published_at` = confirmado pelo
webhook; sem `published_at` = ambíguo, conferir no Radar.

Link do post (#12556): o `--publish` imprime `Link do post: ...`. O webhook da
Stack devolve hoje só `{"ok": true}`, sem a URL; nesse caso a linha aponta o
espaço (`plataforma.stack.com.br/c/radar-de-noticias-stack`) e o título, e o
editor acha o post pelo título lá. Se a Stack passar a devolver a URL
(`url`/`post_url`/`link`), ela é gravada em `post_url` no state, sai no
`--publish`, no e-mail da task de segunda e na prévia HTML.

## Fora de escopo

- Formato do corpo aceito pela Stack e tratamento do `titulo` no n8n (#11237
  item 1): dependem de resposta da Stack.
- Capa por destaque: o webhook não aceita imagem no texto (#11186).
- Publicação sem aprovação do editor: a task de segunda só envia ciclo aprovado (#11778).
