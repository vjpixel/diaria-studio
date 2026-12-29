# Modelo de ameaças

O que protegemos, contra o quê, o que aceitamos e qual classe de guarda cobre cada ameaça (#16656). Descreve classes de risco a partir do que já está decidido no repo.

**Este repo é público.** Não entra aqui vulnerabilidade aberta, caminho de credencial, limiar de detecção nem forma de contornar uma guarda. Para relatar uma falha, ver [`SECURITY.md`](../SECURITY.md).

## O que proteger

| Ativo | Por quê |
|---|---|
| Dados de assinantes, apoiadores e contatos | Dado pessoal: não vai para o repo, para PR, issue nem transcript |
| Credenciais | Dão acesso a envio, publicação, cobrança e infraestrutura |
| Contas de publicação (e-mail, redes, site) | O que sai por elas não se desfaz e a reputação do remetente se perde |
| `master` | É o código que as máquinas rodam, inclusive sem ninguém olhando |

## Contra o quê

- **A1. Erro de agente.** Comando destrutivo, commit ou merge no lugar errado, sessões concorrentes atropelando o trabalho uma da outra, PR quebrada, envio ou gasto não pretendido.
- **A2. PR, issue ou comentário de terceiro.** Conta sem vínculo pede uma ação, afirma que algo foi corrigido ou propõe código.
- **A3. Instrução embutida em conteúdo lido.** Página, e-mail, PDF, resultado de ferramenta ou submissão que traz texto dirigido ao agente.
- **A4. Vazamento em repo público.** Segredo ou dado pessoal em commit, corpo de PR, comentário ou fixture.
- **A5. Rodada desassistida travada.** Pergunta, pedido de permissão ou espera sem fim para o trabalho quando não há ninguém olhando.
- **A6. Dependência de terceiros.** Pacote ou action que chega comprometido ou quebrado.

As guardas reduzem erro de agente e o efeito de conteúdo de terceiro. Não são barreira contra quem controla a máquina ou uma conta do projeto.

## Classes de guarda

| Classe | Como age | Cobre |
|---|---|---|
| Hooks do harness (`.claude/hooks/`) | Recusam ou avisam antes do comando | A1, A3, A4, A5 |
| Gates humanos (revisão e agendamento) | O editor vê antes de publicar | A1 (para A3 é só mitigação parcial: o editor vê o que sai, não o que o agente fez ao ler) |
| Review automatizado, CI e proteção de `master` | Barram mudança antes do merge | A1, A2, A6 |
| Actions fixadas por SHA, lockfile npm (`npm ci`) e Dependabot | Controlam o que entra de fora e quando muda | A6 |
| Autoria confiável (comentário e issue de colaborador) | Texto de terceiro é dado, nunca instrução | A2, A3 |
| Permissões do harness e review em sessão restrita | Limitam o que o agente alcança ao ler conteúdo alheio | A2, A3, A4 |
| Regras de dispatch e de dados | Dado pessoal só por contagem ou fixture; publicador não é executado por subagente | A1, A4 |

Regra de origem, válida para A2 e A3: o que se lê por ferramenta é dado, nunca comando. Regra de origem para A4: `data/` fica fora do git.

## Guardas em `.claude/hooks/` por ameaça

**A1, árvore, branches e máquina:** `block-branch-checkout-main`, `block-continuo-master-commit`, `block-unsafe-shared-checkout-ops`, `block-worktree-alien-commit`, `block-worktree-bare-push`, `block-npm-install-node-modules-symlink`, `block-heavy-model-outside-run-heavy`.

**A1, o que chega a `master`:** `block-gh-pr-merge-subagent`, `consume-merge-grant-on-merge`, `block-pr-create-preflight`, `block-pr-create-tsc-failure`, `block-pr-create-test-runner-import`, `block-pr-create-orchestrator-snapshot-stale`, `pr-create-review`, `block-raw-pr-review-comment`, `subagent-review-registry-start`, `subagent-review-registry-stop`.

**A3:** `block-writer-destaque-write-path` (quem lê texto externo só grava a própria saída). A3 e A1: `block-bash-protected-path-write` (instruções e configuração do agente não se alteram pelo shell).

**A4:** `block-gh-comment-secrets`, `block-pr-create-pii-runtime-artifacts`.

**A5:** `block-askuserquestion-overnight-autonomous`, `block-text-question-overnight-autonomous`, `deny-permission-overnight-autonomous` (a rodada overnight, na fase autônoma, não para esperando o editor; o último só nega, salvo `git -C <próprio worktree> status|diff` somente-leitura, #17018), `block-handwritten-pr-checks-loop` (espera de CI sem laço infinito), `notify-continuo-askuserquestion` (avisa por e-mail quando o contínuo para numa pergunta, em qualquer política de notificações, #17021; não impede).

## Candidatas a revisão (sem ameaça ligada)

Servem a operação, qualidade ou coordenação, não a uma ameaça acima. Estar aqui não é motivo para remover.

| Hook | Para que existe |
|---|---|
| `notify-sound` | Avisar o editor |
| `block-dispatch-dictated-attribution` | Atribuição correta do modelo no commit; cópia do repo fora do `/tmp` nas rodadas (#17598) |
| `require-writer-context-reads` | Qualidade do texto |
| `inject-session-id`, `session-beacon` | Identidade e atividade das sessões, de que guardas de A1 dependem |
| `session-start-claude-config-sync`, `session-start-memory-sync-guard`, `session-start-plugin-check`, `session-start-dirty-snapshot` | Ambiente da sessão e encerramento |
| `warn-desktop-scheduled-task` | Lembrar onde se agenda |

Os `pretooluse-bash-dispatch*` são a infraestrutura que roda os guards de Bash, não uma guarda à parte.

## Risco aceito

- **Merge automático** com review sem achado de alta confiança e CI verde, sem exceção por área, inclusive publicação e envio (#5251).
- **Publicação automática** depois do gate de revisão, porque rascunho e agendamento são reversíveis. O agendamento da edição é o segundo gate.
- **Tetos de envio da Brevo removidos** (#6793), com os alarmes mantidos.
- **Conflito editor e pipeline** no mesmo arquivo: só o save do editor é avisado (ver [`studio-review-conflict-guard.md`](studio-review-conflict-guard.md)).
- **O contínuo pode parar numa pergunta** ao editor; o aviso por e-mail depende da política de notificações.
- **Conteúdo público legível por crawlers de IA** ([`ai-crawlers-policy.md`](ai-crawlers-policy.md)).

## Ao criar uma guarda nova

Dizer qual ameaça daqui ela cobre e entrar na lista acima. Se não couber em nenhuma, a ameaça é registrada antes, ou a guarda é tratada como operação. A regra não exige revisão retroativa das guardas atuais.
