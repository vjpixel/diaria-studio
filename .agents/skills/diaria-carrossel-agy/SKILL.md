---
name: diaria-carrossel-agy
description: "Aprova o carrossel ilustrado e o vídeo único da edição no teste de formatos do Instagram (#16273) — mostra a prévia que a Etapa 4 mandou produzir em segundo plano, sobe os aprovados antes da Etapa 5 e imprime a comparação de engajamento. Também retoma a produção que falhou. Uso — `/diaria-carrossel-agy AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-carrossel-agy

Versão de `diaria-carrossel` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-carrossel/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Prévia (#18036): não há ferramenta de artefato, então não publique nem envie os `arquivos` do JSON. Entregue ao editor o link `file://` de `embedded.url`, gravado pelo próprio `previa`. A cada prévia refeita, entregue o link de novo.
- `embedded_falhou` no JSON (no lugar de `embedded`): a prévia não foi entregue. Diga o erro, não mande link `file://` (um arquivo que exista ali é de uma prévia anterior), não peça aprovação e rode `previa` de novo.
- `embedded.ausentes` ou `fora_da_previa` preenchido: a prévia está incompleta. Diga o que falta e não peça aprovação desse item.
- `embedded.videos_fora`: esses vídeos não tocam no arquivo, que mostra só o quadro parado. Diga quais são, com o link `file://` de cada um na pasta `previa/`. Passe também `api_paga`, se vier.
- Gate: só `ask_question` ou resposta em texto do editor aprova. Falha ao perguntar é parada.
