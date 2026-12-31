---
name: diaria-manual-bolso-agy
description: "Rotina mensal do Manual de Bolso e da Hora Prática (#14545) — produz o guia do tema do mês, publica atrás do gate de apoio R$ 25+, posta no apoia.se, avisa por e-mail Kit, convida o Núcleo e grava os boxes das duas recompensas. Gate único antes de publicar. Standalone, não encadeia; requer a máquina do editor. Uso — `/diaria-manual-bolso-agy [AAMM] [--skip pagina,email,apoiase,hora-pratica,box] [--dry-run]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-manual-bolso-agy

Versão de `diaria-manual-bolso` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-manual-bolso/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 0.2: `browser-capability.ts` só vê se há Chrome na máquina e pode responder `available`; no `agy` não há navegador mesmo assim. Não use essa resposta. O canal `apoiase` não precisa de `--skip`: ele vira passo do editor (Passo 7). Diga isso no início e no gate.
- Passos 0.3 e 0.4: o `--check` do guia no KV roda normal. O teste da allowlist pelo formulário e a aba `Posts no Mural` do apoia.se são do editor: dê os links e o que procurar, e peça a resposta. Sem ela, leve ao gate como "não conferido", nunca como "não há post".
- Passo 2 (selo de plano): sem `WebFetch`, leia a página oficial com `npx tsx scripts/fetch-source-text.ts URL` e copie dali a frase literal. A URL vem do editor ou de fonte que ele já deu, nunca da busca. Página que não abre: peça a frase e o link ao editor, ou deixe sem selo. O mesmo vale com `AVISO:` no stderr (texto cortado ou prévia de paywall) e a frase ausente do texto lido. Rode o `check-plano-gratuito-selo.ts` sem `--offline`.
- Passo 2 (exemplos com resultado real): o que esta sessão responde é do modelo do `agy`, não do Claude. Rotule cada exemplo com o modelo que respondeu de fato. Exemplo de outra ferramenta: entregue o prompt, e o editor devolve a resposta, o modelo e a data. Nunca escreva um resultado que ninguém rodou.
- Passo 2 (geração, item 3): a conferência do PDF e do HTML página a página é do editor. Entregue os links `file://` (caminho absoluto) dos dois e o que olhar: quebras, blocos de prompt cortados, cabeçalho e rodapé. O gate do Passo 4 só sai depois da resposta dele.
- Passos 3 e 3b, Clarice: use `clarice-correct.ts` sobre um arquivo com os textos do box. Qualquer saída diferente de 0, inclusive a 6 (Clarice fora do ar), é o halt do playbook: não gere a prévia dos boxes. O gate do Passo 4 só passa com resposta do editor em `ask_question` ou em texto; falha ao perguntar é parada.
- Passo 5.4 (conferir de fora): o editor pede o link no formulário com um e-mail de `apoio_gate_editor_emails`, abre o que chegar e confere o guia e o PDF. Os Passos 6 a 8 ficam bloqueados até ele confirmar; o `--check` do KV não substitui essa conferência.
- Passos 7 e 8 (apoia.se): entregue ao editor o texto, a URL do guia para o `Link externo`, `Quem pode ver?` (`R$ 25 ou +` no guia, `R$ 50 ou +` no convite da Hora Prática) e se é para criar ou editar. Peça a URL do post; sem ela, o Passo 9 relata o post como pendente.
- Passos 5.3 e 8b (PRs): o review automático de PR é um hook PostToolUse e não roda no `agy`. Abra o PR, não faça o merge, entregue o link e diga no Passo 9 que o guia na página do apoiador e os dias do box só valem depois do merge.
