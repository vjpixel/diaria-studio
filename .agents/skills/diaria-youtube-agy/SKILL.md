---
name: diaria-youtube-agy
description: "Alias de `/diaria-publica-agy AAMMDD --so horizontal` (#11209) — só o vídeo horizontal da edição no YouTube (@diariabr), com metadados, capa, upload pela API com a legenda e link no D1. O fluxo inteiro vive em `.claude/skills/diaria-publica-agy/SKILL.md`. Uso — `/diaria-youtube-agy AAMMDD [--video-url URL]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-youtube-agy

Versão de `diaria-youtube` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-youtube/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Alias: execute `.agents/skills/diaria-publica-agy/SKILL.md` com `--so horizontal`, o `AAMMDD` e o `--video-url` recebidos. As notas de lá valem aqui.
- O "pode publicar" explícito do editor sobre o plano continua obrigatório. Invocar o alias não é esse pedido.
