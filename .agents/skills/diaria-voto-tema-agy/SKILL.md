---
name: diaria-voto-tema-agy
description: "Votação do tema do mês (vira o Manual de Bolso e a Hora Prática) pelos apoiadores Conselho e Núcleo (#8371) — 1 clique, link único por pessoa, resultado parcial visível. Substitui o voto manual por e-mail. Uso — `/diaria-voto-tema-agy abrir|enviar|placar|lembrete|fechar --ciclo AAMM [--dry-run|--push] [...]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-voto-tema-agy

Versão de `diaria-voto-tema` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-voto-tema/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- `abrir`, `enviar`, `lembrete` e caixa de divulgação, Clarice: grave o texto num arquivo e rode `npx tsx scripts/clarice-correct.ts --in ARQ --out {S}.json --retry`, depois o `clarice-filter.ts` do playbook. Saída diferente de 0, inclusive a 6 (Clarice fora do ar), é o halt do playbook: não rode `voto-tema-marcar-revisado.ts` com `--clarice` nem siga para o `--push`.
- Teste da merge tag (`publish-voto-tema-kit.ts --test-send --push`): sem navegador e sem conector do Gmail, o clique é do editor. Peça que ele abra o e-mail `[TESTE]`, clique numa opção e diga o endereço que abriu e a mensagem da tela, e compare com o esperado no playbook. Avise antes que, se o endereço dele for de um eleitor, o clique vota de verdade. Sem essa resposta, o teste não conta como feito e o envio não segue.
- `enviar` e `lembrete`, gate: só `ask_question` ou resposta em texto do editor aprova. Falha ao perguntar é parada. O teste visual, o clique de teste e o disparo são do editor no painel do Kit: entregue o id do broadcast, o assunto e a audiência.
- Caixa de divulgação: publique só depois de o editor dizer que disparou o e-mail. Rascunho criado não é envio.
- Link individual para apoiador novo: não busque nem escreva na conversa o e-mail ou o `voto_token` de ninguém, porque iriam para o modelo do Google e o token vota no lugar da pessoa. Entregue ao editor o texto com `{{ subscriber.voto_token }}` no lugar do token; destinatário, conferência e envio são dele, no painel do Kit, só para os apoiadores novos e depois do `--incremental --push`. Fora de um broadcast do Kit a tag sai literal e o link quebra.
