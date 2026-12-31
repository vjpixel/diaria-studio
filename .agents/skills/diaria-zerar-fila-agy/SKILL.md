---
name: diaria-zerar-fila-agy
description: "Rodada de EXAUSTÃO da fila de issues com o editor acordado só no começo (#7289) — briefing em 2 rodadas, depois trabalho autônomo até toda issue ter desfecho, com 1 coordenadora + N executoras. O motor é o `/goal` — invocar como `/goal Siga a skill /diaria-zerar-fila-agy. Condição: ...`, em auto mode."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-zerar-fila-agy

Versão de `diaria-zerar-fila` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-zerar-fila/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- "Como invocar": o `/goal` é do Claude Code e não existe aqui, e nada reabre o turno quando ele acaba. Rode só com o editor por perto e diga no início que isto é uma rodada assistida e parcial, não a noite de exaustão. Para a noite, entregue ao editor o bloco `/goal ...` do playbook pronto para colar no Claude Code. Sem o avaliador, quem confere o fim é o `fetch-open-issues-for-triage.ts`: issue sem desfecho significa rodada não terminada, e assim vai no relatório.
- "Topologia" e "Protocolo de marcos": não há executoras, `SendMessage` nem `ListAgents`. Você é a coordenadora e a única executora, uma unidade por vez; os marcos viram linhas no livro-caixa. Quem mais está vivo sai de `npx tsx scripts/lib/session-registry.ts list-active`. Os anúncios às outras sessões, na abertura e na saída, não são feitos: registre isso. Issue com `is-claimed` de outra sessão, pular.
- Passo 0, item 6 (reclassificação em subagentes paralelos): leia você, em sequência, com `npx tsx scripts/read-issue-thread.ts --issue N`. Não reclassifique o que não leu inteiro; se não der para ler tudo, diga quantas ficaram.
- Implementação, review, tamanho do review, PR sem merge, merge, commit e esperas: siga essas notas em `.agents/skills/diaria-develop-agy/SKILL.md`, com estas diferenças: nos comandos e no plano, `{AAMMDD}` é o rótulo desta rodada em `data/develop/`; a "Mecânica do merge" desta skill traz `gh pr merge N --squash` sem `--match-head-commit`, e vale a forma da nota de merge, com o SHA revisado.
- Vale também o limite de 5 unidades por sessão da mesma lista, acima do "até toda issue ter desfecho": na quinta, encerre limpo, liste no relatório as issues sem desfecho e ofereça ao editor uma sessão nova com `/diaria-zerar-fila-agy`. Não marque como resolvido o que não foi tentado.
- "Depois do briefing" e "Relatório final": a proibição de perguntar depende só de você, porque o hook que a impõe não cobre esta skill. Aprovação de comando pedida pelo próprio `agy` não é pergunta sua: espere o editor. O relatório vai para `npx tsx scripts/register-report.ts --kind develop --id {rodada} --title "{título do relatório}" --html-path {arquivo}`, que não manda e-mail: avise o editor no terminal. Exit 0 não prova o registro: ele só aconteceu se a saída trouxer `registrado:`.
