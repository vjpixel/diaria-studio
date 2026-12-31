---
name: diaria-serie-vertical-agy
description: "Publica um vertical com versão por rede (YouTube, Instagram, TikTok) pela rota de corte avulso do publish-shorts (#15382/#15393) — o episódio de uma série (\"IA em 1 minuto\", \"Quiz e dica\") ou um vertical avulso de série nenhuma; acha as versões no Drive, escreve título, legendas por rede e comentário do YouTube, gate único do editor, publica por API e pelo timer do 300, e faz os passos guiados. Standalone, fora da edição. Sem argumentos, descobre sozinha a fila de verticais prontos e não publicados (#15401). Uso — `/diaria-serie-vertical-agy [--date AAMMDD] [--at HH:MM]`, `/diaria-serie-vertical-agy [--serie SLUG] [--episodio N] [--date AAMMDD] [--at HH:MM]` ou `/diaria-serie-vertical-agy --avulso --nome NOME --pasta DIR [--slug SLUG] [--date AAMMDD]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-serie-vertical-agy

Versão de `diaria-serie-vertical` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-serie-vertical/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Gate: antes da pergunta, entregue os links `file://` de cada versão do vídeo e das capas, e confira as capas com `read_file`. O "pode publicar" vale só para o que foi mostrado.
- Passo 4 (X, X pessoal e TikTok): Buffer por `call_mcp_tool` no servidor `buffer`, com a conferência de fila do playbook. Sem o servidor, entregue `text`, `videoUrl` e `dueAt` de `results[].buffer` (no TikTok, também o `thumbnailOffset`; no X e no X pessoal não se envia o campo) e relate cada destino como pendente. Avise o editor: se ele postar à mão, mande a URL para registrar com `publish-shorts.ts --corte {slug} --mark x=URL` (ou `x_profile`, `tiktok`), senão outra sessão publica em dobro. Canal do X pessoal ausente continua sendo parada desse destino.
- Horário trocado depois de agendado na Buffer: o `edit_post` também depende do servidor `buffer`. Sem ele, dê ao editor o post e o novo horário e relate como não reagendado até ele confirmar.
- Passo 4b (collab no LinkedIn): não há Chrome nem task do app. Siga a saída "Sessão fora do Neo" do playbook: collab pendente, sem dono, com o prompt preenchido para uma sessão do Claude Code no Neo.
- Passo 5 (Instagram guiado): quem programa o Reel é o editor. Entregue o vídeo comprimido, a legenda, a conta autora, o convite de collab, a capa e o horário. Rode `--mark instagram=scheduled` só depois de ele confirmar que programou; antes disso, é pendente.
- Capa do Short no YouTube: sem Studio web e sem task, use a saída "Sessão fora do Neo" da seção Capa, com o prompt preenchido. Não rode `short-vertical-cover.ts confirm` sem a persistência conferida no Studio.
- Os destinos do timer `Diaria-Shorts-Cortes` seguem no 300. Não arme `one-shot-timer.ts` para eles.
