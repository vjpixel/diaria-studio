# Tema de criação de conteúdo no onboarding (#16308)

Decisão editorial de 22/12/2026, registrada pelo proprietário na
[issue #16308](https://github.com/vjpixel/diaria-studio/issues/16308#issuecomment-7972110983):
“Criar posts e conteúdo com IA sem perder o próprio estilo”. A opção é distinta
da criação e edição de imagens, vídeos e áudio, que permanece intacta.

O contrato passa da v4 para a v5. Não há migração nem reclassificação de respostas
antigas, inclusive de “Outro”. As contagens das opções anteriores continuam
aceitando v3/v4. A opção nova usa como denominador somente quem respondeu
`produto_tema` na v5 em diante (no perfil, inclui os rascunhos elegíveis, como
as demais perguntas). Antes disso a opção era inexistente, não rejeitada.

22/12/2026 é a data da decisão e da introdução no código, não uma confirmação
de publicação. A disponibilidade pública começa com a implantação da v5.
Não se deve usar apenas `submitted_at` para inferir exposição: um formulário
v4 ainda aberto pode ser enviado depois da implantação. `form_version` é o
marcador conservador de exposição; dados exportados sem essa informação não
entram no denominador da opção nova. Comparações temporais devem separar essas
bases e registrar a data efetiva da implantação quando ela ocorrer.
