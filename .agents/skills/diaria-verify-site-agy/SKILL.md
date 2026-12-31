---
name: diaria-verify-site-agy
description: "Confere site e Workers no ar — página abre no celular e no desktop, formulário e links funcionam, e a versão publicada é a do merge. Use depois de mergear mudança em workers/ ou em página gerada, antes de dizer que está no ar."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-verify-site-agy

Versão de `diaria-verify-site` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-verify-site/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 3 (celular e desktop): não há navegador. Entregue ao editor a URL e o que olhar em cada tamanho (rolagem lateral, texto cortado, imagem quebrada, erro no console). Até ele responder, layout e console ficam "não verificado", mesmo com HTTP 200.
- Passo 5 (formulário): presença, `action` e campos saem do HTML baixado no passo 2. Se o formulário é montado por JavaScript e não está no HTML, é "não verificado".
- A evidência dos dois screenshots só existe se o editor os mandar. Diga que faltam; não os troque por descrição.
