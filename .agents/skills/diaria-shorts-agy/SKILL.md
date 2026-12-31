---
name: diaria-shorts-agy
description: "Alias de `/diaria-publica-agy AAMMDD --so vertical` (#11209) — só o vídeo vertical da edição (YouTube Shorts, Reels das páginas, Instagram em collab, perfil pessoal, X, Threads, LinkedIn). O fluxo inteiro vive em `.claude/skills/diaria-publica-agy/SKILL.md`. Uso — `/diaria-shorts-agy AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-shorts-agy

Versão de `diaria-shorts` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-shorts/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Alias: execute `.agents/skills/diaria-publica-agy/SKILL.md` com `--so vertical` e o `AAMMDD` recebido. As notas de lá valem aqui.
- O "pode publicar" explícito do editor sobre o plano continua obrigatório. Invocar o alias não é esse pedido.
