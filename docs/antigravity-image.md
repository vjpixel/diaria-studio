# Backend de imagem Antigravity (#16011)

Opcional: `image_generator: "antigravity"` usa `antigravity.model` e
`antigravity.timeout_seconds`. `antigravity.fallback` configura um único
fallback (o fallback do fallback nunca roda). Também pode ser escolhido em
`codex.fallback` ou `gemini.fallback`. A configuração padrão continua Gemini
API com Codex de fallback até a decisão do editor após medir a quota.

Contrato: `node scripts/antigravity-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]`.
O prefixo é aceito por compatibilidade. Cada execução cria um diretório
privado, exige JSON com `status: SUCCESS` e `image.png` regular nesse diretório,
converte com sharp para JPEG no tamanho final e remove o diretório temporário.
Timeout mata a árvore do subprocesso. O prompt e as flags são argumentos
literais, sem shell.

Instale o CLI oficial e autentique a conta Google da assinatura na máquina
que vai executar o pipeline; `agy` deve estar no PATH. O subprocesso remove
credenciais e roteamento de API paga do ambiente, preservando o login local.
Ausência de CLI/login, timeout ou falta de imagem falham com exit diferente
de zero, permitindo que os chamadores acionem seu fallback configurado.
Não configurar API key como solução para falha de autenticação.

## Limites da validação

O relato do editor na issue registra uma geração no Neo com agy 1.5.25,
sem GEMINI_API_KEY/GOOGLE_API_KEY. Esta implementação foi testada com
subprocesso simulado, não com agy real: o executável não estava disponível
na máquina de desenvolvimento. Flags (inclusive `--print-timeout`), login
local, geração e consumo de quota ainda exigem smoke test no Neo.

`--ref` e `reference_images` são reconhecidos mas falham explicitamente antes
de executar o CLI: o suporte a referências por caminho/`--add-dir` ainda
precisa de validação real no Neo. Isso permite usar o fallback Codex sem
ignorar silenciosamente uma referência de identidade ou outpaint.

Antes de promover o backend a padrão, registrar `agy usage` antes e depois
de várias gerações e ao longo de algumas edições. A queda de 2 pontos
percentuais relatada para uma imagem pode ser arredondamento; não prova
consumo fixo por imagem nem capacidade semanal suficiente. Nenhuma quota
foi medida nesta implementação.
