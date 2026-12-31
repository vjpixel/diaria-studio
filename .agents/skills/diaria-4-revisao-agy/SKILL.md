---
name: diaria-4-revisao-agy
description: "Roda a Etapa 4 (revisão editorial assistida — pré-render HTML + resumo consolidado + gate humano pré-publicação). Uso — `/diaria-4-revisao-agy AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-4-revisao-agy

Versão de `diaria-4-revisao` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-4-revisao/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- `fact-checker`: peça no prompt que liste todas as cifras, datas, durações e superlativos de cada destaque, um por um. Ele não abre URL: confere pelas fontes salvas e pela busca na web. Sem a lista pedida o Gemini cobre menos afirmações. Trecho de busca nunca sustenta sozinho: sem fonte salva com o fato, o veredito é `SOURCE_UNREACHABLE` com `note: "só busca na web"`. Link vindo da busca não entra no relatório.
- `fact-checker`: passe cada arquivo de `_internal/fact-check-sources/` com `--read`.
- Gate: só `ask_question` ou resposta em texto do editor aprova. Falha ao perguntar é parada. `--no-gates` passado pelo editor vale o que o playbook define.
- Sem navegador: não abra nem feche abas. O `serve-preview.ts` roda em `run_command` de segundo plano.
- Prévias do gate (#18024): link `127.0.0.1` não abre no app móvel. Antes de CADA apresentação do gate, entregue os links `file://` (caminho absoluto) de `_internal/newsletter-final-embedded.html` e `_internal/social-preview-embedded.html`, e mostre as URLs `127.0.0.1` só como alternativa para o computador. Antes de entregar, confira cada par na pasta da edição com `[ -f _internal/newsletter-final.html ] && [ _internal/newsletter-final-embedded.html -nt _internal/newsletter-final.html ] && echo novo || echo velho` (idem `social-preview`): compara o horário completo (`ls -l` só mostra o minuto) e sai `velho` também se o embutido ou o original faltar. Se sair `velho`, rode o `embed-images-base64.ts --require-all-embedded` do §4b do playbook. Se ainda falhar, diga ao editor qual prévia não saiu, sem entregar link para arquivo ausente ou velho.
- Pesquisa nova pedida no ajuste: `discovery-searcher` não roda aqui e `search_web` não serve para achar links (termos do Google). Peça o link ao editor e registre o pedido com `check-pending-research.ts`, como o playbook manda. Outra fonte para uma afirmação do fact-check também vem do editor, mas não é pesquisa pendente: registre-a com `add-destaque-source.ts` (o comando está no playbook), sem `check-pending-research.ts`.
