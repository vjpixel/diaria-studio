# Convite aos inscritos da aula de 17/12 (#16509)

Envio decidido pelo editor para **05/01/2027**, pela conta Kit dos cursos. Quem se inscrever na aula de 14/01 e não assinar recebe o mesmo convite depois de 21/01.

**Texto aprovado em 27/12/2026** (versão A, para todos os convidados, sem teste A/B). O script não envia nada.

## Texto

Assunto: O que mudou em IA, em 5 minutos por dia

> Oi!
>
> Dá para acompanhar o que mudou em IA em 5 minutos por dia. É para isso que faço a diar.ia.br.
>
> Você se inscreveu na aula Delegue ao Claude, de 17/12, e por isso recebe este convite. A newsletter é gratuita e chega de segunda a sexta, com as notícias de IA do dia, a explicação de por que os destaques importam e dicas para usar no trabalho.
>
> [Assinar a diar.ia.br](https://diar.ia.br/?utm_source=evento-email&utm_medium=email&utm_campaign=evento-email-2027-delegueclaude-1712-a)
>
> A inscrição na aula não colocou você na lista: só recebe a newsletter quem assina. Se você já assina com outro e-mail, pode ignorar.
>
> Pixel

Link (o script imprime o mesmo):

`https://diar.ia.br/?utm_source=evento-email&utm_medium=email&utm_campaign=evento-email-2027-delegueclaude-1712-a`

## Lista de convidados

No dia do envio, logo antes dele, no checkout principal (precisa de `data/`):

```
npx tsx scripts/list-convite-aula.ts                                  # só contagens
npx tsx scripts/list-convite-aula.ts --out data/convite-aula/1712.json
```

O script só lê. Se o Kit ou a Brevo falhar ou responder pela metade, não grava lista (e apaga a do mesmo `--out`).

### Segunda onda (aula de 14/01)

Sempre com `--onda-anterior`, apontando para a lista gravada no envio de 05/01:

```
npx tsx scripts/list-convite-aula.ts --turma 2027-01-14 --onda-anterior data/convite-aula/1712.json                                   # só contagens
npx tsx scripts/list-convite-aula.ts --turma 2027-01-14 --onda-anterior data/convite-aula/1712.json --out data/convite-aula/1401.json
```

Sem a opção, quem recebeu o convite em 05/01 e se inscreveu na aula de 14/01 recebe o mesmo convite de novo. A saída conta essas pessoas em `excluidos["ja-convidado"]`. Arquivo ausente, vazio ou ilegível para o script, sem gravar lista.

Depois do envio de 05/01, não regravar `data/convite-aula/1712.json`: ele é o registro de quem foi convidado. Uma onda posterior repete `--onda-anterior`, uma vez para cada lista já enviada.

Nessa onda o texto precisa trocar a data da aula e o link (usar o que o script imprime com `--turma 2027-01-14`, terminado em `-1401-a`).

Fora da lista: quem assina no Kit da diária; quem está na lista Brevo da diária; quem está `inactive` ou `invalid` no último snapshot da Beehiiv (`data/beehiiv-backup/`); quem saiu, marcou spam ou teve devolução (Kit da diária, Brevo, conta dos cursos); inscrito dos cursos que não está ativo; pedidos de exclusão (LGPD); equipe (endereços do editor e os domínios `diar.ia.br` e `memelab.com.br`) e e-mails de teste.

Premissas:

- Quem está `inactive` no Kit da diária (cadastro sem confirmação) não é tratado como assinante e recebe o convite, se nenhuma outra regra o tirar.
- O snapshot de 20/12 não tem ninguém `active` na Beehiiv: a regra tira quem um dia esteve na lista e ficou `inactive`, inclusive pela migração.
- O Kit da diária precisa ter pelo menos 1000 ativos; abaixo disso o script para. O total da conta só é conferido se o Kit devolver `total_count` (a saída mostra `kitDiariaTotalConferido`).
- A saída mostra quantos pedidos de exclusão (LGPD) foram carregados; sem o arquivo do registro, o script avisa.

O campo `aula` do Kit guarda só a última inscrição: quem se inscreveu nas duas aulas sai da lista de 17/12 e entra na de 14/01.

O script não marca ninguém nem cria o envio.

## Medição

- Enviados e cliques: o broadcast da conta dos cursos, comparando também sem Hotmail e Outlook (vjpixel/fluxo-criativo#53).
- Assinaturas: `utm_campaign` em `scripts/count-subscriptions-by-utm.ts`.
