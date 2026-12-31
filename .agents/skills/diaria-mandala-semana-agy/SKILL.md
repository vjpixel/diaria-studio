---
name: diaria-mandala-semana-agy
description: "Preenche o formulário semanal (Tally, janela de 24h) do Desafio Mandala Mão na Massa para @diar.ia.br — monta os links dos posts do dia, extras, novos seguidores e planilha, mostra ao editor e preenche pelo Claude in Chrome, parando antes de enviar. Uso — `/diaria-mandala-semana-agy <url-tally> [--semana N]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-mandala-semana-agy

Versão de `diaria-mandala-semana` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-mandala-semana/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Contato (Passos 1 e 4): o guard nega ler ou gravar `~/.config/diaria/mandala-contato.json`. Não peça os valores no chat nem os grave em `data/`: o editor digita e-mail e telefone direto no formulário. O `mandala-semana.ts` roda igual, porque o plano só diz se cada campo existe.
- Passo 1, prints de Insights: peça ao editor, com o período exato da semana, e a pasta `data/desafio-mandala/semana{N}-prints/`. Confira cada print com `read_file`: período errado não serve.
- Exit 2 do script: não há navegador para ler o formulário. Peça ao editor o texto das perguntas e as datas, relate que o Tally mudou e pare sem montar resposta.
- Passo 4: o preenchimento é do editor. Depois do "sim" do Passo 3, entregue o link do formulário e uma lista na ordem das perguntas, com o texto pronto de cada resposta, os extras um por linha e os caminhos absolutos dos arquivos a anexar. Lembre a hora em que a janela de 24h fecha e que na tela final Enter envia: só avançar depois de revisar tudo. Link com `verified: false` só entra depois de ele confirmar aquele dia.
- Relate como enviado só quando o editor disser que enviou. Até lá, o status é "pronto para preencher".
