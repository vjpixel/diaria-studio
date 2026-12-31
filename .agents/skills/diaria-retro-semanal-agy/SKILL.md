---
name: diaria-retro-semanal-agy
description: "DOIS carrosséis semanais — \"clicked\" (itens mais clicados da semana, publica domingo) e \"highlights\" (os 5 D1 da semana, publica sábado), com capa e CTA de assinatura, em Instagram, Facebook, Threads, LinkedIn e TikTok. Post social, nunca e-mail; o recap newsletter do LinkedIn é `/diaria-linkedin-semanal-agy`. `--mode both` é o default. Uso — `/diaria-retro-semanal-agy [AAMMDD-do-sabado] [--mode clicked|highlights|both] [--schedule] [--no-gates]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-retro-semanal-agy

Versão de `diaria-retro-semanal` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-retro-semanal/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava. No `weekly-summary-writer` (Passo 2c), grave o manifest em `data/weekly/{AAMMDD}-{modo}/_internal/summary-manifest.json` (crie a pasta antes; o scratchpad é recusado), passe `--read` dele e de `context/editorial-rules.md`, e `--out` no `summariesPath` do manifest.
- Passo 2c, item reprovado: não há como continuar o mesmo agente. Despache de novo com o `06-summaries.json` atual também em `--read`, diga quais itens reescrever e refaça os passes a partir do `snapshot`.
- Passo 2c, Clarice: rode `npx tsx scripts/weekly-summaries-passes.ts clarice --path {summariesPath} --rest`. Ele faz a própria sonda e registra a falha; não monte JSON de sugestões. Clarice fora do ar aparece no gate.
- Passo 2b: não há Artifact. Gere os slides com `--images-only`, baixe-os, confira cada um com `read_file` e monte um `index.html` em disco com seleção, legendas, avisos e slides. Passe por `ensure-html-document.ts` e entregue o link `file://` absoluto antes do Passo 3, dizendo que só abre neste computador. Prévia com slide faltando não vai a aprovação.
- Passo 3: sem o link do Passo 2b entregue e sem resposta explícita, não agende nada.
- Passo 4b (TikTok): `create_post` pelo servidor `buffer` com `call_mcp_tool`. Sem ele, não registre como agendado: entregue ao editor `text`, `title`, imagens e `dueAt` do `prep-weekly-tiktok.ts` e relate como pendente. Só se ele disser que vai postar à mão, registre com `append-tiktok-published.ts --published-path {out_path} --destaque {destaque} --status send_unknown --manual --reason "entregue ao editor" --scheduled-at {dueAt}`, que impede o reenvio. `published` exige a URL do post.
