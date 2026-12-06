# TikTok: carrosséis D1/D2/D3 pela Buffer (Etapa 5, #14859)

Referência do passo §5c-3e de `.claude/agents/orchestrator-stage-5.md`. O
playbook guarda só o que o orchestrator executa (comandos, ramificação
`scheduled`/`failed`/`send_unknown`, regra do `published`); o racional fica
aqui e nos docstrings de `scripts/prep-tiktok-posts.ts`,
`scripts/append-tiktok-published.ts` e `scripts/lib/tiktok-carousel.ts`.

## Por que pelo orchestrator, fora do dispatch paralelo

Mesmo molde do X (§5c-3b, #3994): a Buffer só é alcançável pelo MCP da sessão
de agente (`mcp__claude_ai_Buffer__*`), não de um script Bash. O
`prep-tiktok-posts.ts` faz a parte determinística e devolve a lista exata de
posts; o orchestrator chama `create_post` por item e grava cada resultado com
`append-tiktok-published.ts`. O canal é o mesmo do vertical
(`publishing.shorts.tiktok_buffer_channel_id`, #11515).

## O que o prep já aplica

- **Gate:** `publishing.social.tiktok.enabled=false`, `--skip tiktok` no
  consent da Etapa 5 (`tiktok: "manual"` em `_internal/05-publish-consent.json`)
  ou canal ausente → `enabled: false` com `reason`.
- **Slides tudo-ou-nada** de `06-public-images.json`: faltando qualquer slide,
  o destaque vai para `skipped` com o motivo e uma entry `skipped` no store,
  sem fallback de imagem única (o post de fotos do TikTok exige imagem, então
  também não há só-texto). Arquivo ausente e arquivo ilegível têm motivos
  distintos.
- **Legenda:** o `## dN` de `# Social`, sem markdown, sem "link da bio"
  (#13709), com a linha "Edição completa em diar.ia.br." e as quebras de linha
  já normalizadas. Por isso o orchestrator passa o `text` sem editar.
- **`dueAt`:** mesma grade compartilhada (`computeScheduledAt`,
  `publishing.social.fallback_schedule`). Erro de agendamento grava `failed`
  (`schedule_error: ...`), como no X.
- **Desvio do vertical:** post a menos de 2 h do vertical no TikTok (mesmo
  canal da Buffer, #10819) desvia SÓ no TikTok
  (`clearTikTokDueAtsFromVertical`); as outras redes não mudam. Sai uma linha
  em `notes`. Premissa registrada na PR #14874.
- **Teto de fila do plano free (36 h):** post a mais de
  `TIKTOK_MAX_LEAD_HOURS` do agora é ADIADO — entry `skipped` com
  `reason: "deferred_lead: …"` e WARN no run-log. Rodar o prep de novo depois
  do horário que o `reason` traz (`dueAt − 36 h`); a retomada refaz.
- **Retomada:** entry já `scheduled`/`published`/`draft`/`send_unknown`
  (`RESUME_SKIP_STATUSES`) não volta para `posts`, e o prep nunca grava
  `skipped`/`failed` por cima dela. Um `skipped` com `already …` é essa
  retomada, não um pulo.
- **4º post (Use Melhor, #9568):** `use_melhor` traz `ready`/`skip`/`off` para
  o resumo de §5c-3c. O TikTok leva o carrossel inteiro ou nada.

## Fase 0 da #14859 (comentários de 05/12/2026)

- **Sem `isAiGenerated`:** `metadata.tiktok.isAiGenerated` só vale para vídeo
  na API da Buffer.
- **`status` da Buffer não prova publicação:** o post fica em `sending` com o
  post já no ar. `published` só com o link público do POST no TikTok
  (`externalLink` do `get_post`); link de perfil não conta. Regra em
  `classifyTikTokBufferPost`.
- **`failed` × `send_unknown`:** recusa EXPLÍCITA da Buffer (erro na resposta,
  inclusive fila cheia do plano free) é `failed` com o erro real, sem repostar
  só-texto. Erro de transporte ou chamada sem resposta (timeout, desconexão do
  MCP) é `send_unknown`, porque o post pode existir na Buffer; antes de
  repostar, conferir com `list_posts` no canal.

## Pendência

Carrossel semanal no TikTok fica fora deste passo (pendência da #14859).
