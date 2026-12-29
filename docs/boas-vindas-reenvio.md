# Compra sem o e-mail de boas-vindas: como reenviar

Origem: vjpixel/fluxo-criativo#67. O Worker `diaria-site` manda as boas-vindas pela Brevo quando a Hotmart avisa a compra aprovada. Se o e-mail não sai, ele grava `hotmart:boas-vindas-pendente:{transação}` no KV `CURSOS_SUBSCRIBERS`. A task `Diaria-Brevo-Diaria-Guardrail` confere isso a cada 4h e abre uma issue, com e-mail ao editor. O código da transação fica só no log da task (`data/brevo-diaria/.guardrail-check.log`), porque este repo é público.

## 1. Resolver a causa

| Motivo | O que fazer |
|---|---|
| `sem_creditos` | Esperar os créditos do dia seguinte. A Hotmart também tenta de novo sozinha por um tempo. |
| `nao_configurado`, `brevo_401`, `brevo_403` | Conferir `BREVO_API_KEY` no Worker `diaria-site`. |
| `brevo_400`, `sem_email` | Conferir o e-mail do comprador na Hotmart. |
| `registro_invalido` | Olhar a chave no KV. |

## 2. Reenviar

Na Hotmart, em Ferramentas > Webhook, abrir o histórico, achar o evento de compra aprovada da transação e reenviar. O Worker manda o e-mail, grava a marca de envio e apaga a pendência. Reenviar duas vezes não duplica o e-mail.

Se o histórico não tiver mais o evento, ou se o e-mail do comprador estiver errado, mandar à mão, de pixel@diar.ia.br, o texto de `scripts/lib/shared/hotmart-boas-vindas.ts`. Depois, apagar a pendência:

```bash
cd workers/site && npx wrangler kv key delete --remote --binding CURSOS_SUBSCRIBERS "hotmart:boas-vindas-pendente:{transação}"
```

## 3. Conferir

A entrega aparece na Brevo pela tag do produto (`boas-vindas-turma-delegue` ou `boas-vindas-conteudo-autentico`). Fechar a issue do aviso.
