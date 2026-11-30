# Conferência manual de acessibilidade

Se o Stage 1 retornar `anti_bot`, abra o link e confira que o artigo completo está disponível sem paywall. Depois registre a evidência:

```bash
npx tsx scripts/verify-accessibility.ts --manual-ok 'https://site.example/artigo' --note 'Artigo completo aberto no navegador, sem login ou paywall'
```

O comando não acessa a rede. Grava `accessible`, `note` (prefixada com `manual:`) e `verified_at` em `data/link-verify-cache.json`, preservando as outras entradas válidas. Exige URL HTTP(S) e nota não vazia; falha de gravação retorna erro. `--cache <path>` permite escolher outro cache. O TTL permanece em sete dias no verificador.

Rode novamente `check-stage2-invariants.ts` para a edição: `urls_accessible` aceita a entrada mesmo quando o Stage 1 registrou `anti_bot`. A re-verificação obrigatória de `needs_reverify` continua valendo. Não registre como acessível um artigo com paywall ou apenas uma prévia.
