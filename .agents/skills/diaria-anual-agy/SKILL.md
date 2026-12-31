---
name: diaria-anual-agy
description: "Gera a retrospectiva ANUAL da diar.ia.br a partir das edições diárias de 12-13 meses (3 a 7 temas, o que mudou, previsões), 2x por ano — aniversário (agosto) e janeiro. Etapas 0-6, gate na Etapa 4, envio EXTRA pelo Kit (#7569). Uso — `/diaria-anual-agy [--tipo aniversario|janeiro] [--desde YYMM] [--ate YYMM] [--no-gate]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-anual-agy

Versão de `diaria-anual` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-anual/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava. `scorer-monthly`, `analyst-anual` e `writer-anual` não têm contexto fixo: passe também com `--read` os `context/*` que o `.md` de cada um manda ler. O `writer-anual` tem um `--out` para o `draft.md` e um para cada `_internal/02-d{N}-prompt.md`, com N igual ao número de temas do `prioritized.md`.
- 1b: separe os destaques em um arquivo por mês dentro de `_internal/` e dê a cada `scorer-monthly` o seu `--read` e um `--out` próprio, também por mês. Rode em paralelo com `&`, conferindo cada PID. Ao fundir, traga só o `score` de cada destaque para o `raw-destaques.json`, sem trocar os outros campos, e confira que nenhum destaque sumiu e que o `validate-agent-output.ts --kind monthly-scores` do arquivo fundido imprime `scored` (`missing:N` também sai com exit 0).
- Etapa 2: o `raw-destaques.json` do período passa de 900 KB, e o despacho põe o arquivo inteiro no prompt. Passe `_internal/01-selected.json` como `raw_path` do `writer-anual`: é o mesmo conjunto que o `analyst-anual` leu. Se o `prioritized.md` citar artigo fora dele, avise o editor em vez de deixar o agente completar de memória.
- Etapa 2, Clarice: `npx tsx scripts/clarice-correct.ts --in data/annual/$SLUG/draft.md --out data/annual/$SLUG/_internal/clarice-suggestions.json --corrected-out data/annual/$SLUG/_internal/02-clarice-corrected.md --retry`. Com saída 0, copie o corrigido por cima do `draft.md`, no lugar do `clarice-apply.ts`, que perde correções em texto longo. Se o editor já tiver escolhido o assunto, confira depois da cópia que ele continua igual e restaure se mudou. Outra saída: aviso e siga com o draft original.
- 4a e 4d (preview): sem navegador, não abra nem feche aba e não grave `tabId`; no teardown, só encerre o servidor. Antes de cada apresentação do gate, entregue o link `file://` (caminho absoluto) de `_internal/04-preview-embedded.html`, com a URL `127.0.0.1` só como alternativa. Se ele não tiver sido regravado nesta passada, diga que a prévia não saiu. Os gates 4d e 6d só passam com resposta do editor em `ask_question` ou em texto; falha ao perguntar é parada. `--no-gate` passado pelo editor vale o que o playbook define.
- 4c (`fact-checker`, modo mensal): ele não abre URL. Antes, baixe cada URL ancorada nos temas com `npx tsx scripts/fetch-source-text.ts URL --out data/annual/$SLUG/_internal/fact-check-sources/{n}.txt`, passe cada texto e o `draft.md` com `--read` e liste no prompt qual arquivo é de qual URL. Página que não baixou: o claim que só depende dela sai `SOURCE_UNREACHABLE`, e a URL vai no resumo do gate. Trecho de busca nunca sustenta sozinho, e link vindo da busca não entra no relatório.
- 6a e 6d: para o `adhoc-opus-low`, passe com `--read` o `draft.md`, `.claude/agents/social-writer.md`, `.claude/agents/social-curto.md`, `context/editorial-rules.md` e `context/templates/social-instagram.md`; o `--out` é `social/03-social.md`. O artefato de revisão do 6d não existe aqui: grave um HTML local em `data/annual/$SLUG/social/`, com horário, capa, slides, texto de feed e curto de cada dia, imagens por caminho relativo, e entregue o link `file://`. Mostre também os textos e os horários na conversa.
- 5a e 6e: o review automático de PR é um hook PostToolUse e não roda no `agy`. Abra o PR de `RETROSPECTIVAS_PUBLICADAS`, não faça o merge e entregue o link. No X, use o servidor MCP `buffer` por `call_mcp_tool`. Sem ele, grave cada post com `append-twitter-published.ts --published-path {published_path} --destaque {d} --status send_unknown --manual --reason "entregue ao editor para postar à mão (sem Buffer no agy)" --scheduled-at {dueAt}`, entregue o texto, as imagens e o horário, e relate esses posts como pendentes em `social/06-scheduled.json` e no banner. Só o "não" do editor libera `failed`.
