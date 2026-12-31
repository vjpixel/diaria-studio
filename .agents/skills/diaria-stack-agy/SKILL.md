---
name: diaria-stack-agy
description: "Escreve o texto PRÓPRIO do post semanal do Radar de Notícias Stack na comunidade Circle (#11184) — abertura e descrição dos itens de Lançamentos, Use melhor e Radar, no ângulo de quem constrói. Termina APROVANDO o ciclo, com confirmação do editor, para o envio automático de segunda 06:00 BRT; `--publish` envia na hora (sai publicado). Uso — `/diaria-stack-agy [AAMMDD-da-segunda] [--publish] [--reselect]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-stack-agy

Versão de `diaria-stack` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-stack/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava. No `stack-writer`, grave o manifest em `data/weekly/{cycle}/_internal/stack-manifest.json` (o scratchpad é recusado), passe `--read` dele e de `context/editorial-rules.md`, e `--out` no `copyPath` do manifest.
- Tradução dos títulos: o `publish-circle-stack.ts` traduz pelo agy (`DIARIA_EDITION_BACKEND`). Se a chamada falhar (sem login, sem cota), o script segue e avisa. Proponha as traduções ao editor e, com o ok, troque só o campo `title` em `circle-stack-selection.json`; `titleReviewed: true` só no título que ele confirmou como está.
- Clarice: `scripts/clarice-correct.ts --in {texto} --out {sugestoes}.json --retry` e depois `clarice-filter.ts` sem `--probe`. Exit 6 é parada, como no playbook.
- Passo 5: não há Artifact. Use a saída do playbook para esse caso: link `file://` absoluto do `circle-stack-preview.html` (e do `circle-stack-email-preview.html`, o e-mail aos apoiadores) em `data/weekly/{cycle}/_internal/`, mais o texto do post no chat. Não leia nem grave `circle-stack-artifact.txt`. A prévia vai antes da pergunta do gate e de novo a cada ajuste.
- Passos 6 e 7: `--approve` e `--publish` só depois de o editor receber a prévia atual e responder. `--publish` pede confirmação própria. Erro ou resposta ambígua do envio não se repete: pare e mostre a saída.
