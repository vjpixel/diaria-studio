# Selo "Plano gratuito" (#14538)

Selo das recompensas de apoio que diz, por item, se a novidade ou o guia funciona
no plano gratuito da ferramenta. Responde à dificuldade mais citada no formulário
de audiência (39 de 97 respostas: "a versão gratuita não dá conta, e a paga é
cara"). Decisão do editor no briefing overnight 261201b.

## Formato

Texto curto, sempre igual:

- `Plano gratuito: sim`
- `Plano gratuito: não`

Sem seta, sem emoji, sem parênteses, sem adjetivo ("funciona até no gratuito!").
Item sem informação da fonte fica **sem selo**: a ausência não quer dizer "não".

## Quando entra

Só quando a fonte oficial disser, nunca suposto. "Fonte oficial" é a página do
fabricante (blog, changelog, docs, central de ajuda, página de preços). Notícia de
imprensa, post de comunidade e dedução ("é recurso novo, então deve ser pago") não
contam.

- **sim**: a fonte cita o plano gratuito ("Free", "gratuito", "todos os planos",
  "all users") como incluído. Frase que exclui o gratuito ("not available on the
  Free plan") não sustenta "sim".
- **não**: a fonte restringe a planos pagos ("Pro, Max, Team e Enterprise",
  "paid plans").

## Por canal

| Canal | Onde o selo vive | Quem confere |
|---|---|---|
| Claude em Dia (`/diaria-claude-semanal`) | campo `plano_gratuito: { "valor": "sim" \| "nao", "trecho": "…" }` do item em `02-draft.json` (agente `claude-semanal-writer`) | `claudeSemanalDraftProblems` (`scripts/lib/claude-semanal.ts`), no dry-run da prévia e no `--send` de `publish-claude-semanal-kit.ts`: o trecho tem de estar literal no título ou no resumo do candidato |
| Atualiza AI (e-mail da Stack, `/diaria-stack`) | campo `planoGratuito: { "valor", "trecho" }` da nota do item em `circle-stack-copy.json` (agente `stack-writer`), aplicado na seleção | `parseStackCopy` (`scripts/lib/circle-stack-copy.ts`) e a leitura da seleção em `publish-circle-stack.ts`: o trecho tem de estar literal no título, no corpo ou no "por que importa" do item, e o link tem de ser oficial |
| Manual de Bolso (`/diaria-manual-bolso`, guia mensal em HTML + PDF) | linha `Plano gratuito: sim` ou `Plano gratuito: não` no topo do guia `{slug}.md` e, nos passos que pedem plano pago, a linha `Alternativa gratuita: …` com o próprio selo; link oficial e trecho entre aspas na mesma linha ou numa linha `Fonte:` logo abaixo (formato abaixo) | `npx tsx scripts/check-plano-gratuito-selo.ts --file {guia}.md` durante a escrita (Passo 2 da skill) e, como gate mecânico, `publish-manual-de-bolso.ts` no dry-run e no `--push` (Passo 5.2): busca a página de cada fonte, confere o trecho contra ela e recusa (exit 2, nada no KV) selo sem fonte, trecho fora da página ou HTML com selo que o `.md` não tem |

Nos dois e-mails o selo sai pelo render, nunca escrito no texto corrido: "Plano
gratuito:" dentro do resumo, do "como usar" ou da descrição é recusado, porque
passaria por fora da conferência da fonte.

## Manual de Bolso: formato no guia

O guia não tem campo estruturado: o selo é uma linha do `.md`, e o trecho vai
entre aspas (retas ou tipográficas) na própria linha ou na linha `Fonte:` logo
abaixo.

```
Plano gratuito: sim
Fonte: https://claude.com/pricing — "frase literal da página que cita o plano gratuito"
```

- **Topo do guia** (antes da primeira seção `##`): diz se o guia inteiro roda
  no plano gratuito. Sem fonte oficial que confirme, o guia sai sem selo (o
  lint só avisa, não recusa).
- **Alternativa gratuita de um passo**: quando o passo pede recurso pago e
  existe um caminho gratuito, `Alternativa gratuita: {o que fazer}. Plano
  gratuito: sim`, com a sua própria `Fonte:`. A linha "Alternativa gratuita"
  sem o selo "sim" e a fonte é recusada: a alternativa também é afirmação
  sobre plano gratuito. Sem fonte para a alternativa, o passo fica sem ela.
- O lint busca a página de cada link e procura o trecho nela. Página que não
  abre por GET (só renderiza com JavaScript, ou fora do ar) deixa o selo sem
  fonte verificável: troque por outra página oficial que traga a frase (a
  central de ajuda costuma abrir), ou tire o selo.

## Por que o trecho literal

O `trecho` é a frase da fonte copiada como está. É ele que transforma "só com a
fonte oficial" em regra que um script confere: trecho ausente é selo sem fonte,
trecho que não aparece no texto da fonte é suposição. Os dois são recusados e o
item não sai até o selo ser corrigido ou apagado.
