# Mudar a data de uma edição

Qual script usar está no gate da Etapa 4 (`orchestrator-stage-4-gate.md` §4d.1). Este runbook cobre o que o `renumber-edition.ts` não faz.

## Gabarito do É IA? antigo depois do `renumber-edition.ts`

O `renumber` não limpa o KV do Worker `poll` nem confere votos na data antiga (o `redate-edition.ts` faz os dois, mas não roda depois: a pasta antiga já não existe). Limpar à mão, a partir de `workers/poll/`, com `CLOUDFLARE_API_TOKEN` e `CLOUDFLARE_ACCOUNT_ID` no ambiente. Trocar `AAMMDD` pela data **antiga**.

1. Conferir votos. As duas listas precisam sair vazias; se houver voto, não apagar nada e decidir com o editor.

```bash
npx wrangler kv key list --namespace-id 72784da4ae39444481eb422ebac357c6 --prefix "vote:AAMMDD:" --remote
npx wrangler kv key list --namespace-id 72784da4ae39444481eb422ebac357c6 --prefix "web:vote:AAMMDD:" --remote
```

2. Apagar as chaves (as de `planKvCleanup`, em `scripts/lib/redate-edition.ts`). Chave inexistente pode ser ignorada.

```bash
for k in correct eiameta stats web:stats stats-do-stale web:stats-do-stale stats-do-pending web:stats-do-pending; do
  npx wrangler kv key delete "$k:AAMMDD" --namespace-id 72784da4ae39444481eb422ebac357c6 --remote
done
```

O gabarito da data nova é gravado pelo `close-poll.ts`, que está nos passos que o `renumber` imprime.
