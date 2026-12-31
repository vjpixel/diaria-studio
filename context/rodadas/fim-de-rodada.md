# Fim de rodada e medição do piloto (coordenador)

Seções 7 e 9 do `context/rodadas/nucleo.md`, que manda ler este arquivo. As
abreviações (`{plano}`, `{base_sha}` e as demais) e os números de seção são os
de lá.

## 7. Review consolidado

Com pelo menos um merge e mais de 50 linhas em `{base_sha}..HEAD`; abaixo disso,
pular e dizer.

1. `npx tsx scripts/check-review-checkout-litter.ts snapshot --out {arquivo no scratchpad}`.
2. Um `pr-review-toolkit:code-reviewer`, `model: "opus"`, `description` "review consolidado". O prompt traz: o range explícito; **somente leitura**, sem trocar de branch nem criar arquivo no checkout (temporário só no scratchpad); confiança e severidade por achado; e o parágrafo "Contrato de API externa" copiado de `.claude/agents/dev-revisor.md`. Agente ausente: `dev-revisor`, depois `adhoc-opus-medium`. Nunca `general-purpose`.
3. `npx tsx scripts/check-review-checkout-litter.ts check --snapshot {arquivo}`. 1: listar no relatório, não apagar. 2: dizer que a conferência não rodou.
4. Defeito crítico já em produção, confirmado: hotfix pelo fluxo completo. `P2` ou pior, ou com cenário concreto: issue. O resto: só no relatório. Achado em código de outra sessão: issue, nunca hotfix.
5. Review que falhou: registrar `review: "skipped: motivo (depth N)"`, com o `findings_depth` atual, e seguir.

## 9. Medição do piloto

Comparar atual e v2 por **quota gasta por PR mergeada**.
Gravar em `piloto` no `{plano}` e repetir no relatório:

- `uso_inicio` e `uso_fim`: percentual da janela de 5 h e da semanal, com a hora. Tentar `mcp__ccd_session_mgmt__get_usage` no início e no fim; perguntar (`/usage`) só o que não vier, com editor presente. Sem valor: `null`, "não medido"; nunca estimar.
- `outras_sessoes`: saída de `npx tsx scripts/lib/session-registry.ts list-active` no começo e no fim, mais o que o editor disser que rodou na conta. Uso paralelo relevante, ou virada de janela no meio: `comparavel: false`, com o motivo.
- `tokens`: entrada nova, escrita de cache, leitura de cache e saída (o passo 2 do fechamento só separa `cache_read_tokens` e `uncached_tokens`): somar `message.usage` dos transcripts desta sessão e dos subagentes dela, uma vez por `message.id`, por script no scratchpad que imprima só números.
- `prs_mergeadas`, quota por PR e tokens por PR (nenhuma PR: sem divisão, dizer).
- Regras da skill atual que fizeram falta, e o que a v2 mandou fazer sem necessidade.
