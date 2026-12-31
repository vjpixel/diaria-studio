---
name: diaria-video-roteiro-agy
description: "Escreve o roteiro de fala do vídeo diário (série \"notícias de IA\", D1 da edição) antes da gravação — horizontal + 2 verticais da mesma gravação, com título, capa e falas numeradas; itera até o editor gravar e depois confere a transcrição contra o roteiro. Após o gate 4, standalone. Uso — `/diaria-video-roteiro-agy [AAMMDD]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-video-roteiro-agy

Versão de `diaria-video-roteiro` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-video-roteiro/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- `fact-checker` e `revisor-roteiro-video`: passe o roteiro e as fontes com `--read`. O revisor não grava nada.
- `fact-checker` (`mode: "roteiro"`): passe com `--read` o `_internal/roteiro-falas.json`, todos os arquivos de `_internal/fact-check-sources/` (com `manifest.json` e `extras.json`) e, num react, cada SRT de `srt_paths`; o `--out` é `_internal/fact-check-roteiro.md`. As URLs de `fontes` não abrem no `agy`: o claim que só depende delas sai `SOURCE_UNREACHABLE`, e a entrega lista essas URLs ao editor. Link vindo da busca não entra no relatório.
- Rascunho do editor: `search_web` só confere se o fato existe, e o link que ela traz não vai para `fontes` (termos do Google). Fato fora das fontes da edição: peça o link ao editor; sem ele, trate como o playbook manda para fato sem fonte.
- Não há ferramenta Artifact: entregue ao editor os caminhos de `roteiro-d1.html` e `topicos-gravacao.html`, copie os dois para a pasta da edição no Drive e omita `--artifact-url`.
