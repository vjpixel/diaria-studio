# Selo "Plano gratuito" (#14538)

Selo das recompensas de apoio que diz, por item, se a novidade ou o guia funciona
no plano gratuito da ferramenta. Responde à dificuldade mais citada no formulário
de audiência (39 de 97 respostas: "a versão gratuita não dá conta, e a paga é
cara"). Decisão do editor no briefing overnight 261201b.

## Formato

Texto curto, sempre igual:

- `Plano gratuito: sim`
- no lugar de "não", os planos em que o recurso vale (#15399 no Claude em Dia
  e no Atualiza AI, #15501 no Manual de Bolso): `Planos: Pro, Max, Ultra e Team`, `Planos: Team e Enterprise`,
  `Plano: Enterprise` (um só). A lista mostra onde o recurso funciona; "Plano
  gratuito: não" dizia só o que o leitor não tem. Os planos saem na ordem de
  preço (Plus, Pro, Premium, Max, Ultra, Team, Business, Enterprise), seja qual
  for a ordem da fonte.
- `Plano gratuito: não` não sai mais em nenhum dos três canais: no Manual de
  Bolso a linha antiga é recusada pelo lint (#15501).

Sem seta, sem emoji, sem parênteses, sem adjetivo ("funciona até no gratuito!").
Item sem informação da fonte fica **sem selo**: a ausência não quer dizer "não".

## Quando entra

Só quando a fonte oficial disser, nunca suposto. "Fonte oficial" é a página do
fabricante (blog, changelog, docs, central de ajuda, página de preços). Notícia de
imprensa, post de comunidade e dedução ("é recurso novo, então deve ser pago") não
contam.

- **sim**: a fonte cita o plano gratuito ("Free", "gratuito", "de graça", "sem
  custo", "todos os planos", "all users", "all Claude plans") como incluído.
  Entre "all"/"every" e "plans"/"users" cabe uma palavra de marca (#15397), nunca
  "paid" nem nome de plano pago ("all Pro users" não é gratuito). "Sem custo
  adicional/extra" é o pago sem cobrança a mais, não o gratuito (#15386). Não sustentam "sim": frase que exclui o gratuito,
  com a negação antes ("not available on the Free plan") ou depois ("Free plan
  users cannot access", "Free users lose access", "Free users must upgrade",
  "no longer available to free users"); gratuito no futuro ou condicional
  ("coming soon to Free", "usuários gratuitos terão acesso em breve", "can
  join the waitlist", "can upgrade"); teste grátis de plano pago ("Start a
  free trial of Claude Max"); "todos os planos pagos"/"all users on paid plans".
- **não**: a fonte restringe a planos pagos ("Pro, Max, Team e Enterprise",
  "paid plans"; nome de plano com maiúscula, ou "plano Pro"). Frase que inclui
  o gratuito ("Available on Free, Pro and Max plans") não sustenta "não";
  gratuito só no futuro ou condicional ("coming soon to Free") não atrapalha.
  Nos três canais o "não" leva a lista dos planos que o trecho NOMEIA (#15399;
  no guia, a própria linha `Planos: …`, #15501): cada plano da lista tem de estar escrito no trecho
  (com maiúscula, ou "plano Pro"/"Pro plan"), e nome fora da lista conhecida é
  recusado. Trecho que só diz "paid plans"/"planos pagos", sem nomear os
  planos, fica **sem selo** (premissa da rodada 261212: sem os nomes, não há
  lista para mostrar, e "Planos pagos" não diria onde o recurso vale).

As duas recusas valem nos três canais (a conferência é a mesma,
`planoGratuitoSeloProblems` em `scripts/lib/plano-gratuito-selo.ts`).

## Por canal

| Canal | Onde o selo vive | Quem confere |
|---|---|---|
| Claude em Dia (`/diaria-claude-semanal`) | campo `plano_gratuito: { "valor": "sim" \| "nao", "trecho": "…", "planos": ["Pro", "Max"] }` do item (`planos` só com "nao", obrigatório) em `02-draft.json` (agente `claude-semanal-writer`) | `claudeSemanalDraftProblems` (`scripts/lib/claude-semanal.ts`), no dry-run da prévia e no `--send` de `publish-claude-semanal-kit.ts`: o trecho tem de estar literal no título ou no resumo do candidato |
| Atualiza AI (e-mail da Stack, `/diaria-stack`) | campo `planoGratuito: { "valor", "trecho", "planos" }` da nota (`planos` só com "nao", obrigatório) do item em `circle-stack-copy.json` (agente `stack-writer`), aplicado na seleção | `parseStackCopy` (`scripts/lib/circle-stack-copy.ts`) e a leitura da seleção em `publish-circle-stack.ts`: o trecho tem de estar literal no título, no corpo ou no "por que importa" do item, e o link tem de ser oficial |
| Manual de Bolso (`/diaria-manual-bolso`, guia mensal em HTML + PDF) | linha `Plano gratuito: sim` ou `Planos: Pro e Max` (#15501) no topo do guia `{slug}.md` e, nos passos que pedem plano pago, a linha `Alternativa gratuita: …` com o próprio selo; link oficial e trecho entre aspas na mesma linha ou numa linha `Fonte:` logo abaixo (formato abaixo) | `npx tsx scripts/check-plano-gratuito-selo.ts --file {guia}.md` durante a escrita (Passo 2 da skill) e, como gate mecânico, `publish-manual-de-bolso.ts` no dry-run e no `--push` (Passo 5.2): busca a página de cada fonte, confere o trecho contra ela e recusa (exit 2, nada no KV) selo sem fonte, fonte que não abre, trecho fora da página ou HTML cujos selos (com a lista de planos) não batem com os do `.md` |

Nos dois e-mails o selo sai pelo render, nunca escrito no texto corrido: "Plano
gratuito:" dentro do resumo, do "como usar" ou da descrição é recusado, porque
passaria por fora da conferência da fonte.

## Manual de Bolso: formato no guia

O guia não tem campo estruturado: o selo é uma linha do `.md` que É o selo
(começa com `Plano gratuito:`, aceitando `>`, marcador de lista e negrito, e
termina no valor, na pontuação, em `Fonte` ou no link). Frase corrida como "No
plano gratuito: não há Projects" não é selo. "Plano gratuito: sim/não" fora de
linha própria (meio de frase, heading, célula de tabela, `código`) é recusado,
no `.md` e no HTML: o lint não conferiria a fonte dele. `Fonte:` é a próxima linha não
vazia depois do selo (aceita `- Fonte:` e `**Fonte:**`). O trecho vai entre
aspas (retas ou tipográficas) na linha `Fonte:` ou, na linha do selo, depois do
link: aspas antes do link são texto do guia (nome de botão, prompt) e não
contam.

```
Plano gratuito: sim
Fonte: https://{página oficial} — "{frase literal da página que cita o plano gratuito}"
```

No lugar de "não" (#15501), os planos que a frase da fonte nomeia, em ordem
de preço, com `Plano:` no singular quando é um só:

```
Planos: Pro e Max
Fonte: https://{página oficial} — "{frase literal que nomeia Pro e Max}"
```

A linha da lista segue a mesma regra de linha própria do selo e só aceita
planos conhecidos (Plus, Pro, Premium, Max, Ultra, Team, Business,
Enterprise): "Plano: assinar o Pro" é texto, não selo. Ordem ou rótulo fora
da forma canônica (`Planos: Max e Pro`, `Planos: Enterprise`) é recusado com a
forma certa na mensagem. A linha antiga `Plano gratuito: não` é recusada.

- **Topo do guia** (antes da primeira seção `##`): diz se o guia inteiro roda
  no plano gratuito. **Só quando o guia usa uma única ferramenta e a frase da
  fonte cobre todos os passos** (ex.: o recurso que o guia ensina está no
  plano gratuito). Guia com várias ferramentas, ou com passo que a frase não
  cobre: sem selo no topo, e selo por passo. Sem fonte oficial que confirme, o
  guia sai sem selo (o lint só avisa, não recusa).
- **Afirmação sobre plano gratuito só no formato do selo.** Nada de "funciona
  no gratuito", "dá para fazer sem pagar" ou "só no Pro" no texto corrido do
  guia: o gate não vê a paráfrase, só a linha do selo com a fonte. Se a fonte
  sustenta, vira selo; se não sustenta, sai do texto.
- **Alternativa gratuita de um passo**: quando o passo pede recurso pago e
  existe um caminho gratuito, `Alternativa gratuita: {o que fazer}. Plano
  gratuito: sim`, com a sua própria `Fonte:`. Linha que começa com
  "Alternativa gratuita:" sem o selo "sim" no fim é recusada: a alternativa
  também é afirmação sobre plano gratuito. Sem fonte para a alternativa, o
  passo fica sem ela.
- O lint busca a página de cada link oficial (link não oficial é recusado sem
  busca) e procura o trecho nela. Página que não abre por GET (só renderiza
  com JavaScript, 403 a cliente automatizado, fora do ar) é recusada com a URL
  e o motivo: troque por outra página oficial que traga a frase (a central de
  ajuda costuma abrir), ou tire o selo. Com dois links no selo, basta a frase
  estar num dos que abriram.
- **A URL fixa o idioma da frase copiada (#14679 item 3).** A busca pede
  `accept-language: en,pt-BR`, então página que troca de idioma pelo cabeçalho
  (central de ajuda do Google sem `hl=`, por exemplo) volta em inglês, e um
  trecho copiado da versão em português não é achado. Copie o trecho da
  versão que a URL entrega sem cabeçalho de idioma, ou use a URL que fixa o
  idioma do trecho: `?hl=pt-BR` no Google, `/pt-BR/` ou `/pt/` no caminho
  quando o site tiver.
- **A fonte é do fabricante da ferramenta daquele passo (#14679 item 4).** O
  lint aceita a página oficial de qualquer fabricante da lista
  (`isPlanoGratuitoSourceUrl`): um selo do Gemini com fonte em `claude.com`
  passa nele. Essa conferência é humana, no gate do Passo 4 da skill.
- No gate da publicação, o HTML gerado tem de trazer a MESMA sequência de
  selos que o `.md`, com o texto que o leitor lê (`Plano gratuito: sim`,
  `Planos: Pro e Max`): selo a mais, trocado ou com outra lista no HTML foi
  escrito à mão, por fora do lint.

## Por que o trecho literal

O `trecho` é a frase da fonte copiada como está. É ele que transforma "só com a
fonte oficial" em regra que um script confere: trecho ausente é selo sem fonte,
trecho que não aparece no texto da fonte é suposição. Os dois são recusados e o
item não sai até o selo ser corrigido ou apagado.
