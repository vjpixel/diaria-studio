---
name: diaria-mensal-apoiadores-agy
description: "Fecha a divulgação da Retrospectiva do Mês (`data/monthly/{ciclo}/draft.md`) — página em retrospectiva.diar.ia.br/{AAMM}, e-mail Kit pros apoiadores do Clube para cima, post restrito no apoia.se, posts públicos D1/D2/D3 nas 5 redes e no perfil LinkedIn, e box na diária, com gate único e state por canal (#9474). Requer a máquina do editor. Uso — `/diaria-mensal-apoiadores-agy --cycle YYMM-MM [--skip pagina,apoiase,linkedin,facebook,instagram,threads,x,box,email,{rede}:dN] [--dry-run] [--force canal[:dN][,canal]] [--replace-linkedin-single] [--schedule \"AAAA-MM-DDTHH:mm\" | --draft] [--base-date AAAA-MM-DD] [--at ISO] [--unpin] [--mark-sent]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-mensal-apoiadores-agy

Versão de `diaria-mensal-apoiadores` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-mensal-apoiadores/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 0.1: `browser-capability.ts` só vê se há Chrome na máquina e pode responder `available`; no `agy` não há navegador mesmo assim. Não use essa resposta. O canal `apoiase` não precisa de `--skip`: ele vira passo do editor (Passo 5). Diga isso no início e no gate.
- Passo 0.3 (mural do apoia.se): peça ao editor que abra `https://apoia.se/diaria`, aba `Posts no Mural`, e diga se já há post da Retrospectiva do mês, com a URL. Sem a resposta, leve ao gate como "mural não conferido", nunca como "sem post".
- Passos 0.6 e 2b (syncs de apoio): rode `sync-apoio-nivel-kit.ts` e `sync-apoio-mensal-tag-kit.ts` sem `--show-emails`, mesmo onde o playbook manda usar. Com a flag, o e-mail dos apoiadores entraria na conversa e iria para o modelo do Google. Mostre o diff mascarado; se o editor quiser ver os e-mails, entregue o comando com a flag para ele rodar no próprio terminal. Máscara igual não prova que é a mesma pessoa: compare também as contagens do diff e, com divergência ou máscara repetida, peça que o editor confira no terminal dele. Onde o playbook espera a convergência do Kit, rode `sleep 300` em `run_command`, espere com `manage_task` e repita o dry-run.
- Passo 1: todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`. Para o `adhoc-opus-low`, passe com `--read` o `draft.md` e `context/publishers/linkedin.md`, e um `--out` por texto em `data/monthly/$CYCLE/divulgacao/` (9 no total). Tire do prompt e dos `--out` os textos dos canais pulados: o despacho inteiro falha se faltar um arquivo pedido.
- Passo 1, Clarice: rode o `clarice-correct.ts` sobre uma cópia do texto sem a linha literal de CTA, com `--out {S}.json`, e siga com o `clarice-filter.ts` do playbook. Recoloque a linha de CTA igual depois.
- Passos 1 e 2 (preview dos posts): não há ferramenta Artifact. Entregue no gate o link `file://` (caminho absoluto) do `preview_html` do JSON, que já traz as imagens embutidas, no lugar do link do artefato. Com `preview_error`, não entregue arquivo de rodada anterior: mostre os textos no gate. O gate só passa com resposta do editor em `ask_question` ou em texto; falha ao perguntar é parada.
- Passo 5 (apoia.se): depois do gate e com a página conferida no Passo 3, entregue ao editor o texto de `apoiase.md`, a URL para o `Link externo`, `Quem pode ver?` = `R$ 10 ou +` e se é para criar ou editar o post que já existe. Rode o `mark-retrospectiva-channel.ts --channel apoiase --status done --url` só com a URL do post que ele devolver. Sem ela o canal fica pendente: não grave `failed`, que é de tentativa que deu errado. O post do perfil no LinkedIn (Passo 6.3) segue a mesma regra: texto e horário prontos, `done` só quando o editor confirmar.
- Passo 6.2 (X): use o servidor MCP `buffer` por `call_mcp_tool`, com os mesmos nomes de ferramenta. Sem ele, grave cada `x-payload` com `append-twitter-published.ts --published-path {publishedPath} --destaque especial-retrospectiva --status send_unknown --manual --reason "entregue ao editor para postar à mão (sem Buffer no agy)" --scheduled-at {dueAt}` e liste para o editor o texto, as imagens na ordem e o horário. Não marque o canal `x:d{N}`. Quando ele disser que postou, regrave com `--status published` (e `--url`, se ele passar) e marque `done`; "agendei" continua `send_unknown`; só o "não postei nem agendei" libera `failed`.
- Passos 3 e 7 (PR do mês novo e do box): o review automático de PR é um hook PostToolUse e não roda no `agy`. Abra o PR, não faça o merge, entregue o link e diga que ele espera review no Claude Code. No Passo 8 o PR sai como aberto, e o mês e o pin só valem depois do merge.
