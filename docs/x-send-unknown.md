# X pela Buffer: conferência de `send_unknown`

Regra para todo fluxo que cria post no X pela Buffer (Etapa 5 §5c-3b, Etapa 6, anual e mensal-apoiadores). Contexto: #16735.

## Quando gravar o quê

- **Recusa explícita** da Buffer (a resposta traz o erro): `--status failed --reason "{erro}"`. Pode repetir.
- **Erro de transporte, timeout ou resposta sem `id`:** o post pode existir. `--status send_unknown --reason "{erro}" --scheduled-at {dueAt}` e conferir antes de qualquer novo `create_post`.

## Entregue ao editor

Sem Buffer, o post vai para o editor e é gravado com `--status send_unknown --manual --reason "{motivo}" --scheduled-at {dueAt}`. O campo `manual: true` é o que a conferência lê; o texto do `reason` é livre. Entrada antiga, sem o campo, cujo `reason` traz `entregue ao editor` conta igual (#17796). Regravar `send_unknown` sem a flag mantém a marca.

Entrada de `to_check` com `manual: true`: **não usar `list_posts`**, que não vê o que foi postado direto no X. Perguntar ao editor se postou ou agendou e manter `send_unknown` até a resposta; só o "não" dele libera `failed`. "Postei" vira `--status published` (com `--url`, se ele passar); "agendei" segue `send_unknown` até o post sair.

## O que conferir

Tudo o que está em `send_unknown` sem `manual`: o da rodada atual e o que já estava no store (`to_check: [{destaque, dueAt, channelId, manual?}]` do `prep-twitter-posts.ts`, que vem preenchido mesmo com `posts` vazio).

`mcp__claude_ai_Buffer__list_posts` com:

- `organizationId` (de `get_account`) e `channelIds: [channelId]`;
- `status: ["scheduled", "sending", "sent"]`;
- `dueAt: { start, end }` de 5 minutos antes a 5 minutos depois do `dueAt` (sem o filtro, os enviados paginam e o post fica escondido). Havendo próxima página, ler todas.

## O que fazer com o resultado

**Achou** = post do mesmo canal, dentro da janela, com o mesmo início de texto (o do destaque em `# Curto`; no mensal, o curto da história).

| Leitura | Ação |
|---|---|
| Achou o post | `--status scheduled --buffer-post-id {id} --scheduled-at {dueAt}`. No mensal, marcar também o canal: `mark-retrospectiva-channel.ts --cycle $CYCLE --channel x:d{N} --status done` |
| Há post na janela, com texto diferente | Manter `send_unknown` e avisar no resumo, nunca `failed` |
| Ausente (nenhum post na janela) na 1ª leitura | Nada ainda: seguir os outros destaques e reler no fim do passo, pelo menos 3 minutos depois |
| Ausente nas 2 leituras | `--status failed --reason "ausente em 2 leituras do list_posts"` e rodar o prep de novo (o destaque volta em `posts`); no mensal, rodar de novo o comando que gera o payload |
| A consulta falhou | Manter `send_unknown` e avisar no resumo |

Uma leitura negativa só não basta: logo após o timeout a Buffer pode ainda estar criando o post. Se o mesmo destaque voltar a `send_unknown` depois de um reenvio, conferir de novo; não reenviar uma terceira vez sem o editor.

## Comando de registro

`npx tsx scripts/append-twitter-published.ts --published-path {published_path} --destaque {d} --status ...`

`--carousel-format {carouselFormat}` vai já no `send_unknown` (#16582). A regravação sem a flag mantém o formato do registro. Vale igual no `append-tiktok-published.ts`, assim como o `--manual`.
