---
name: diaria-mensal-agy
description: "Gera o digest mensal da diar.ia.br — 3 narrativas temáticas dos destaques do mês (Brasil garantido) + Use Melhor e Radar por cliques. Etapas 0-5 espelhando a diária (#2795), gate único na Etapa 4. Uso — `/diaria-mensal-agy --cycle YYMM-MM [--no-gate]` ou legado `/diaria-mensal-agy YYMM`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-mensal-agy

Versão de `diaria-mensal` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-mensal/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava. `scorer-monthly`, `analyst-monthly` e `writer-monthly` não têm contexto fixo: passe também com `--read` os `context/*` que o `.md` de cada um manda ler. O `writer-monthly` lê ainda `data/past-editions-recent.md` e `data/snippets/encerramento-social-apoio.md`, e tem quatro `--out`: `draft.md` e `_internal/02-d1-prompt.md`, `02-d2-prompt.md` e `02-d3-prompt.md`.
- 1b (`scorer-monthly`): o agente devolve o JSON inteiro do mês. Use como `out_path` e `--out` um arquivo à parte (`_internal/agy-raw-destaques-scored.json`), rode nele o `validate-agent-output.ts --kind monthly-scores` (a saída tem de ser `scored`; `missing:N` também sai com exit 0 e é divergência) e confira que o número de destaques e o `brazil_jev` são os do original. Só então copie por cima de `raw-destaques.json`. Se divergir, vale a regra de redisparo do playbook.
- 2a-2 (Laboratório Clarice): não há conector do Google Docs. Peça ao editor o Doc baixado em texto simples (Arquivo, Fazer download, `.txt`), com o link do Doc, grave em `_internal/clarice-laboratorio.txt` e rode o `clarice-tutorial-next.ts` com `--doc-text` no lugar de `--doc-json`. Sem o arquivo, siga com `CLARICE_TUTORIAL_STATUS=conector-indisponivel`: placeholder no draft e aviso no gate 4. Nunca reaproveite o arquivo de outro ciclo nem escreva o tutorial de memória.
- 2d (Clarice): no lugar do split, das chamadas ao MCP e do merge, rode `npx tsx scripts/clarice-correct.ts --in data/monthly/$CYCLE/draft.md --out data/monthly/$CYCLE/_internal/02-clarice-suggestions.json --corrected-out data/monthly/$CYCLE/_internal/02-clarice-corrected.md --retry`. Ele divide o texto e testa a sonda sozinho. Com saída 0, copie o corrigido por cima do `draft.md`; não aplique as sugestões com `clarice-apply.ts`. Se o editor já tiver escolhido o assunto, confira depois da cópia que ele continua igual e restaure se mudou. Outra saída: aviso ao editor e siga com o draft original, sem usar um corrigido de rodada anterior.
- 3c e 4b (preview): sem navegador, não abra aba, não grave `preview_url_tab_id` e, no teardown do 4e, só encerre o servidor. Antes de cada apresentação do gate, entregue o link `file://` (caminho absoluto) de `_internal/cloudflare-preview-embedded.html`, com a URL `127.0.0.1` só como alternativa para o computador. Se o preview ou o embed falhar e o arquivo não tiver sido regravado nesta passada, diga que a prévia não saiu e não entregue o link do arquivo antigo.
- 4d (`fact-checker`, `mode: monthly`): ele não abre URL. Antes, baixe cada URL ancorada nos três destaques com `npx tsx scripts/fetch-source-text.ts URL --out data/monthly/$CYCLE/_internal/fact-check-sources/{n}.txt`, passe cada texto e o `draft.md` com `--read` e liste no prompt qual arquivo é de qual URL. Peça que liste todas as cifras, datas, durações e superlativos, um por um. Página que não baixou: o claim que só depende dela sai `SOURCE_UNREACHABLE`, e a URL vai no resumo do gate. Com `AVISO:` no stderr (texto cortado ou prévia de paywall), passe o texto, mas diga no prompt que está incompleto: claim que não aparece nele sai `SOURCE_UNREACHABLE`, nunca não sustentado, e a URL vai no resumo do gate. Trecho de busca nunca sustenta sozinho, e link vindo da busca não entra no relatório.
- Gate da Etapa 4: só `ask_question` ou resposta em texto do editor aprova. Falha ao perguntar é parada. `--no-gate` passado pelo editor vale o que o playbook define.
- 5d e test-loop do fluxo multi-campanha: rode o `fetch-test-email.ts` do playbook e, com saída 0, siga você mesmo `.claude/agents/review-test-email.md` (Processo Brevo) com o `email_file` e o `email_subject`, sem despachar o agente. A saída 4 não tem caminho alternativo aqui (não há conector do Gmail): como nas outras falhas, o banner leva `⚠ e-mail de teste NÃO revisado` com o motivo.
