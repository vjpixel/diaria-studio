---
name: diaria-inbox-agy
description: "(Opcional) Drena manualmente as submissões enviadas para o inbox editorial (`diariaeditor@gmail.com`) e anexa em `data/inbox.md`. O Stage 1 de `/diaria-1-pesquisa-agy` e `/diaria-edicao-agy` já faz isso sozinho — use para recuperar submissões depois de renovar o token Google (`oauth-setup.ts`), pré-visualizar o que entra na próxima edição, ou depurar."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-inbox-agy

Versão de `diaria-inbox` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-inbox/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- `auth_expired`: o `oauth-setup.ts` abre o login do Google e é do editor. Informe o comando, pare e só rode o drain de novo depois que ele confirmar.
