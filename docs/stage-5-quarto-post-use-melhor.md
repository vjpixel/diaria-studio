# Etapa 5: 4º post (USE MELHOR) e grade de horários

Referência dos passos §5c-3c e §5c-3d de `.claude/agents/orchestrator-stage-5.md`
(#9568, #10305). O playbook guarda o que o orchestrator precisa para ler os
resultados; o detalhe do que os publicadores fazem sozinhos fica aqui (movido
do playbook no #14859 para caber no teto de bytes do #14033).

## 4º post: imagens por canal

Carrossel tipográfico de N slides (capa → p1..pN → CTA,
`04-um-carousel-*-4x5.jpg`, chaves `um_carousel_{slot}` em
`06-public-images.json`). O `upload-images-public.ts --mode social` de
§5c-pre já sobe, mas SÓ os slots de carimbo do Stage 3 em dia com o texto
atual de `## um`. **Carimbo defasado/ausente = nem a capa vale** (a arte pode
ser de outro texto/item).

Por canal, com carimbo em dia:

- Instagram, Facebook e Threads mandam o carrossel inteiro quando TODOS os
  slides subiram; faltando slide, Instagram e Facebook caem para a capa única
  e Threads para só-texto.
- X leva capa + slides de parágrafo (até 4, sem o CTA) ou só a capa.
- TikTok leva o carrossel inteiro ou nada (sem capa única, sem só-texto: o
  post de fotos exige imagem, #14859).
- LinkedIn página leva só a capa (mesmo formato single-image dos destaques).

**Capa ausente/defasada:** pula o 4º post só na LinkedIn página e no
Instagram; Facebook só pula se faltar TAMBÉM o carrossel (com carimbo
defasado, pula); Threads e X saem só com texto.

## 4º post: fail-soft (tudo-ou-nada POR REDE)

Slot desligado, item ausente/mudou no gate, `02-reviewed.md`/JSON aprovado
ilegíveis (re-verificação impossível → falha FECHADA), `## um` ausente/vazio
na seção do canal, imagem obrigatória do canal ausente → o 4º post é PULADO
naquele canal, sem gravar `failed` e sem tocar D1/D2/D3. Saída degradada
(carrossel incompleto/defasado → capa/só-texto) sai com
`WARN .../um: 4º post (USE MELHOR) degradado — {motivo}`.

Níveis de log: `WARN ... pulado` (stderr + `data/run-log.jsonl`) para pulo
inesperado; linha `info` só no stdout (sem run-log) para feature desligada
(`off`) ou `_internal/use-melhor-post.json` ausente (o gate do Stage 4 já
avisou). Erro de AGENDAMENTO (`schedule_error`) e de dispatch (rede/Worker)
gravam `failed`, igual aos destaques.

## Worker `linkedin-cron`

Aceita `destaque: "um"` desde o #9568 (`QUEUE_DESTAQUE_RE`). O DEPLOY do
Worker é manual e precisa ter rodado antes da 1ª edição com o 4º post ligado;
sem ele LinkedIn/Instagram/Threads recebem 400 no enqueue do `um` (vira
`failed` naquele canal, D1-D3 intactos).

## Grade fixa de horários (#10305)

O teste rotativo rodou de 20/10 a 20/11/2026 e foi encerrado em 25/11/2026
(decisão do editor): `publishing.social.rotation.enabled` é `false` e
`computeScheduledAt` usa sempre os horários fixos, iguais nas 5 redes. O
`use_melhor_time` era 07:45 antes disso. Não há registro de dia a gravar
(`data/social-schedule-rotation.jsonl` fica como histórico do teste; os
publicadores só gravam com a rotação ligada).

O horário REAL de cada canal é o `scheduled_at` de `06-social-published.json`:
se o Stage 5 rodar tarde, o past-slot guard desloca o post para o espaçamento
fixo (+15/+25/+35/+45 min), e o desvio do vertical (#12748,
`clearedDailyPostTimes`) move o post que cair a menos de 2 h do horário do
vertical nas mesmas contas.
