---
name: diaria-publica-video-agy
description: "Alias de `/diaria-publica-agy AAMMDD` (#12620) — o nome antigo da skill que publica os dois vídeos da edição e, entre eles, as Etapas 5 e 6 (#12591). O fluxo inteiro vive em `.claude/skills/diaria-publica-agy/SKILL.md`. Uso — `/diaria-publica-video-agy AAMMDD [--so horizontal|vertical] [--sem-publicacao] [--skip canal[,canal...]] [--video-url URL]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-publica-video-agy

Versão de `diaria-publica-video` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-publica-video/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Alias: execute `.agents/skills/diaria-publica-agy/SKILL.md` com todos os argumentos recebidos, sem acrescentar nem tirar nada. As notas de lá valem aqui.
- O "pode publicar" explícito do editor sobre o plano continua obrigatório. Invocar o alias não é esse pedido.
- `short-related-task.md` e `youtube-pin-comment-task.md` são roteiros de tasks do app do Claude no Neo: não os execute aqui.
