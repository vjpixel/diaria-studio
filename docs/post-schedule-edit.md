# Correção de texto após a Etapa 6

Só a pedido do editor. O script não tem dry-run: com a flag, ele já altera o broadcast.

Depois de editar e revisar `02-reviewed.md`, use explicitamente a pasta da edição:

```bash
npx tsx scripts/propagate-post-schedule-edit.ts --edition-dir data/editions/AAMMDD --apply-post-schedule-edit
```

A flag autoriza alterar o conteúdo de um broadcast **já agendado** e solicitar a republicação da página pública. Sem ela o comando recusa antes de qualquer leitura ou efeito. Não cria broadcasts, não envia teste, não altera assunto/audiência e não fecha enquete. O horário vem do GET do Kit, nunca do cache local. Exige `send_at` a mais de cinco minutos e recusa `status` conhecido como não agendado (`draft`, `sent`...); `status` ausente não reprova (a doc do Kit não o garante, #15990). Se o PATCH zerar o `send_at` (#8208), reagenda sozinho com o `send_at` original e relê; se falhar, a mensagem diz que o broadcast está DESAGENDADO e traz o comando `schedule-newsletter-kit.ts --scheduled-at ...`. A conferência de `content` tolera whitespace e o badge do Kit. A etapa do site usa `--slug-from-d1 --sitemap` (#15991).

O comando renderiza novamente o HTML neutro, substitui as imagens já disponíveis e monta o HTML Kit com o renderer do publicador. Antes do PATCH revalida o broadcast; envia somente `content` e o `send_at` original. Um GET independente precisa confirmar ambos antes da etapa do site. Mudança no horário, conteúdo ou status interrompe o fluxo com erro. A API não oferece transação entre GET e PATCH: evite edições simultâneas no Kit.

O site usa o publicador existente, com `--no-wait-merge --no-merge-waiter`: abre/atualiza a publicação via PR sem merge automático. A saída mostra o resultado; a página só muda depois do merge/deploy pelo fluxo responsável. O comando não afirma que o deploy terminou.

As superfícies não são transacionais: se o site falhar depois da confirmação do Kit, o Kit já terá recebido a correção. O erro e as mensagens anteriores identificam até onde chegou. Revise o resultado antes de repetir. Os caches de publicação do Kit não são regravados: eles continuam descrevendo a publicação/teste anterior.

## O que o script não toca

Só o broadcast principal do Kit e a página do site mudam.

- **Brevo diária** (`_internal/brevo-diaria-published.json`, inclusive a campanha de terça): continua com o texto antigo. A correção é à mão, pela UI da Brevo: suspender a campanha, corrigir e reagendar a mesma. Não usar `publish-daily-brevo.ts --force` (recusado para campanha agendada, #14140).
- **Semanal de frio** (`publish-kit-semanal-frio.ts`), se houver: é outro broadcast; corrigir no Kit.
- Redes sociais já agendadas.

## Post do LinkedIn que já saiu com formato ou texto errado (#15610)

Só o 4º post (`um`). O que ainda está na fila se cancela com `retract-social-destaque.ts`, não por aqui.

```bash
npx tsx scripts/replace-linkedin-post.ts --edition-dir data/editions/AAMMDD --destaque um            # dry-run
npx tsx scripts/replace-linkedin-post.ts --edition-dir data/editions/AAMMDD --destaque um --confirm  # enfileira o substituto
npx tsx scripts/replace-linkedin-post.ts --edition-dir data/editions/AAMMDD --destaque um --new-urn urn:li:share:... --confirm  # confere e apaga o antigo
```

Com `--confirm`, a 1ª chamada termina com exit 3 (`awaiting_new_urn`) e deixa o post antigo no ar. A seguinte vai depois de o substituto disparar (cerca de 4 min), com o URN dele. Se o registro da edição não tem o URN do post antigo, acrescentar `--old-urn urn:li:share:...`. As duas chamadas precisam de `LINKEDIN_ACCESS_TOKEN`, `DIARIA_LINKEDIN_CRON_URL` e `DIARIA_LINKEDIN_CRON_TOKEN`.
