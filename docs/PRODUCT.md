# diar.ia.br: princípios de produto

Registro do que já está decidido no repo sobre o produto (#16656). Não cria regra nova. Em conflito com a fonte citada, vale a fonte: corrija este arquivo. As regras de texto e seleção ficam em [`context/editorial-rules.md`](../context/editorial-rules.md) e não são copiadas aqui.

## Para quem

Newsletter diária brasileira sobre inteligência artificial, em português, para profissionais de **tecnologia, finanças e consultoria no Brasil**. Tagline: "5 minutos diários pra se manter atualizado e usar melhor as IAs". O perfil medido da audiência é gerado em `context/audience-profile.md`, e os critérios de tração estão nas regras editoriais (seção 7).

## O que é um leitor

A unidade de qualidade é o **leitor**, não o cadastro nem o assinante ativo: quem clica de verdade, medido por clique sobre e-mails entregues. Abertura sozinha não conta. A definição vigente (`leitor-v1`), os cortes e a regra de versionamento estão em [`definicao-leitor.md`](definicao-leitor.md). Na aquisição, o custo por leitor ordena os canais e não reprova nenhum: não há teto de custo por assinante (#5235, #5236).

## O que cada superfície promete

| Superfície | Promessa | Detalhe |
|---|---|---|
| Edição diária (e-mail, Kit) | De segunda a sexta, leitura de 5 minutos: 2 ou 3 destaques com "Por que isso importa", ao menos um sobre dano real da IA, e seções curtas (lançamentos, radar, use melhor, vídeos) | regras editoriais |
| Redes sociais | Os destaques da edição, no formato de cada rede | [`claude-md-email-e-publicacao.md`](claude-md-email-e-publicacao.md) |
| Site e arquivo (diar.ia.br) | Conteúdo público, legível também por crawlers de IA | [`ai-crawlers-policy.md`](ai-crawlers-policy.md) |
| Claude em Dia (semanal) | Para Conselho e Núcleo: atualizações oficiais do Claude, com o "como usar"; não pula semana | `/diaria-claude-semanal` |
| Retrospectiva do mês | Envio extra para apoiadores | [`mensal-apoiadores-canal-kit.md`](mensal-apoiadores-canal-kit.md) |
| Manual de Bolso | Guia do tema do mês para apoiadores Conselho e Núcleo | `/diaria-manual-bolso` |
| Clarice News | Digest mensal enviado à base da Clarice | `/diaria-mensal`, `/diaria-clarice-envio` |
| Cursos (cursos.diar.ia.br) | Catálogo de cursos sobre IA, com parte aberta e parte liberada a quem assina ou se cadastra | `workers/cursos` |
| Séries de verticais | Vídeos verticais para redes, com uma versão por rede | `/diaria-serie-vertical` |
| Retrospectiva anual | Os temas do período, feita das edições diárias, 2 vezes por ano | [`edicao-anual.md`](edicao-anual.md) |

O que o projeto coleta dos leitores e como usa está na [Política de Privacidade](https://arquivo.diar.ia.br/privacidade).

## O que não fazemos

- **Linkar agregador** ou dar como acessível um link de paywall. A exceção de link pago em destaque, com marcação visível, está nas regras editoriais (seção 1).
- **Repetir link** publicado há pouco.
- **Chamar de lançamento** o que não tem link oficial.
- **Entregar fato além da fonte**: título e texto não prometem o que a matéria não sustenta. No erro intencional do concurso, o erro não planta informação falsa e não sai da edição (regras editoriais, seções 10 e 11).
- **Título com curiosity gap**: o título entrega a informação.
- **Automatizar site de terceiro contra os termos de uso.** Automação, scraping e endpoint não oficial são descartados por padrão: API oficial, free tier que permita automação ou modelo local. Exceção: Claude in Chrome onde o usuário está logado e o uso é interação humana natural, em volume baixo; nunca em escala ou para scraping. Ver [`claude-md-operacao.md`](claude-md-operacao.md).
- **Assumir custo recorrente** sem justificativa concreta. Ordem de preferência: free tier oficial, pagamento por uso de baixo custo, assinatura fixa; acima de cerca de US$ 50 por ano, justificar. Ver [`claude-md-operacao.md`](claude-md-operacao.md).
- **Bloquear crawlers de IA** nas superfícies próprias.

## Como decidir quando dois princípios colidem

O que já tem precedência declarada:

1. **O conteúdo manda no check.** Uma edição manual do editor não é revertida para satisfazer um lint. Se o check estiver incompleto, corrige-se o check; se o problema for real, confirma-se com o editor (#7401).
2. **Fidelidade vence clique.** Dentro do título que busca abertura, a opção que exagera é descartada, mesmo que a que sobra seja mais morna.
3. **Teto de itens vence cota de seção.** O corte é por score, destaques nunca saem, item pedido pelo editor não é cortado (#9785).
4. **Parágrafo que não cabe no card é reescrito**, nunca encolhido nem truncado.
5. **Termos de uso vencem conveniência.** Automação arriscada fica fora, mesmo que o trabalho vire passo manual (decisão do editor, 25/12/2026, #16656).
6. **Trade-off que muda o que o leitor vê** e não está documentado é do editor. O resto é decidido com a premissa registrada (#5321).
7. **Qualidade vence pontualidade.** Quando a produção falha, a edição sai atrasada, não com erro ou buraco (o mínimo continua sendo 2 destaques). Ela só não sai se não der para publicar no próprio dia (decisão do editor, 25/12/2026, #16656).

Colisões sem precedência registrada vão para o editor, e a resposta entra aqui ou nas regras editoriais.
