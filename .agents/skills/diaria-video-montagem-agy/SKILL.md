---
name: diaria-video-montagem-agy
description: "Monta o vídeo diário da diar.ia.br (série \"notícias de IA\") a partir do bruto no Drive — transcrição, decupagem sem parada, fact-check da fala, roteiro das 2 versões (gate 2, o único), XML para o Premiere, SRTs e prévia vertical. Roda depois do gate da Etapa 4 e antes do `/diaria-publica-agy`, standalone, no Neo ou no 300. Uso — `/diaria-video-montagem-agy [AAMMDD]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-video-montagem-agy

Versão de `diaria-video-montagem` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-video-montagem/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Leia os arquivos de `reference/` um por vez, só quando o passo pedir.
- `build`, `preview`, `review` e `face`: `run_command` pelo wrapper `video-montagem-job.ts`, esperando com `manage_task`. Não há `Monitor`.
- O gate 2 exige resposta explícita do editor.
- Sem conector do Google Docs, o Doc do Gate 2 é o `roteiro.md` copiado para a pasta da edição; as respostas do editor vêm na conversa.
- `fact-checker` no modo vídeo: passe com `--read` o `fact-check-input.json`, o `01-approved.json` e todos os arquivos de `_internal/fact-check-sources/` (com `manifest.json` e `extras.json`). As URLs de `roteiro_fontes` e `fontes` não abrem no `agy`: o claim que só depende delas sai `SOURCE_UNREACHABLE`, e a entrega lista essas URLs ao editor. Link vindo da busca não entra no relatório.
