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
| Manual de Bolso (guia mensal em PDF) | linha `Plano gratuito: sim` ou `Plano gratuito: não` no topo do guia (e, quando houver, ao lado da alternativa gratuita de cada passo), com o link oficial na mesma linha ou numa linha `Fonte:` logo abaixo | `npx tsx scripts/check-plano-gratuito-selo.ts --file {guia}.md`, antes de gerar o PDF (a rotina mensal é a #14545) |

Nos dois e-mails o selo sai pelo render, nunca escrito no texto corrido: "Plano
gratuito:" dentro do resumo, do "como usar" ou da descrição é recusado, porque
passaria por fora da conferência da fonte.

## Por que o trecho literal

O `trecho` é a frase da fonte copiada como está. É ele que transforma "só com a
fonte oficial" em regra que um script confere: trecho ausente é selo sem fonte,
trecho que não aparece no texto da fonte é suposição. Os dois são recusados e o
item não sai até o selo ser corrigido ou apagado.
