// scripts/lib/email-allowlist.mjs (#16383)
//
// Quais endereços de e-mail podem existir na árvore do repo, que é público.
// Consumido pelo hook de PII do `gh pr create` (caminhos de teste/fixture) e
// pelo check de CI `scripts/check-no-real-emails.ts`.
//
// Endereço novo: use `example.com`. Só quando o teste precisa do provedor
// (canonicalização do Gmail, classificação por domínio) acrescente o endereço
// FICTÍCIO exato em `EXACT`. Nunca o de uma pessoa real.

/** Reservados (RFC 2606/6761). */
const RESERVED =
  /^(.+\.)?(test|invalid|example|local|localhost|tld)$|^(.+\.)?example\.(com|org|net|edu)(\.br)?$/;

/**
 * Só os domínios do próprio projeto ficam liberados inteiros. Domínio que dá
 * para registrar (mesmo o de enchimento) libera apenas endereços exatos.
 */
const DOMAINS = new Set(["diar.ia.br", "diar.ia", "memelab.com.br"]);

/** Endereços exatos (parte local por domínio): fictícios, do projeto ou institucionais. */
const EXACT = {
  "7min.ai": `
    news
  `,
  "a.com": `
    a active already custom-known custom-missing dead dup fails gone keep known known1 known2 less-data
    mid mpp native new newcomer no-timestamp ok old orphan orphan1 orphan2 other p2-0 p2-1 present
    reader real-orphan recent self-confirmed still-pending very-dead wrong-status x
  `,
  "advento.com.br": `
    joao
  `,
  "agencia.com": `
    comercial
  `,
  "algum-dominio.com": `
    verify1840428
  `,
  "alphasignal.ai": `
    news
  `,
  "anthropic.com": `
    +claudebot noreply support
  `,
  "apoia.se": `
    comunidade noreply suporte
  `,
  "b.co": `
    a
  `,
  "b.com": `
    a a+tag active-e-unsub antigo auto b bad beehiiv-ok beehiiv-origem bl bounce-mas-ativo
    bounce-mas-ativo2 bounce-nao-ativo bounce-push bounced c catch char com-data conf cross cross-origin
    cross-origin-bad d dentro disp dup e empty erro espaco f falha falha-1 falha-2 falha-estado
    falha-precheck falha-transitoria first fora g ghost hard-bounce high huh jaativo kit-ativo
    kit-bounce kit-dry kit-falha kit-inativo kit-ja-ativo kit-log-falha kit-malformado
    kit-malformado-mix kit-malformado-p0 kit-ok kit-pendente kit-sem-callback kit-semkey kit-semkey-p0
    kit-semkey-push kit-unsub less-dead lookup-falha low mailboxfull malformado meio mid more-data na
    nao-bate nao-existe naoverificado nb nc new new-recent new1 nomailbox normal novo null nunca-enviado
    nunca-verificado ok ok-1 ok-2 ok-3 ok-4 old old-high old-mid old1 old2 orfao404 organic outro-email
    pend perdido pontos pool produtor-consumidor promo promo2 recent recent-a recent-b rejeitado score
    sem-data sem-key sem-kit spark spark2 sub_a sub_beehiiv-ok sub_beehiiv-origem supr supr2 tracked
    trunc tudo-ok unknown unsub unsub2 unsub3 unsub4 verificado verified volta width
  `,
  "bar.com": `
    foo naoapoia nfoo
  `,
  "beehiiv.com": `
    no-reply
  `,
  "bikeexample.net": `
    maria
  `,
  "c.com": `
    b
  `,
  // Parceiro: `felipe@` é configuração funcional que já existia no repo
  // (`scripts/lib/cohorts.ts`), não dado de leitor.
  "clarice.ai": `
    colaborador.real collab-1787632203829-4ltker felipe regular-1787632203829 ti
  `,
  "clinica.med.br": `
    medico
  `,
  "clrctest.com.br": `
    active1 delinquent dispute duplicated exsub1 exsub2 fresh2026 lead2022 lead2023h1 lead2023h2
    lead2024h1 lead2024h2 lead2025h1 lead2025h2 lead2026 solo2023a solo2024 trialing1
  `,
  "conta.com": `
    outra
  `,
  "contabilizei.com.br": `
    atendimento help suporte
  `,
  "contest.com.br": `
    ana
  `,
  "corp.com": `
    spark sub-spark
  `,
  "corp.gmail.com": `
    x
  `,
  "d.com": `
    c nc
  `,
  "d.com.br": `
    c
  `,
  "daily.therundown.ai": `
    news
  `,
  "deeplearning.ai": `
    datapoints
  `,
  "dmarc.brevo.com": `
    rua
  `,
  "dominio.com": `
    pessoa voce
  `,
  "dominio.com.br": `
    a+tag
  `,
  "e.com": `
    l x
  `,
  "email.com": `
    jose.seu notseu seu x+seu your
  `,
  "email.com.br": `
    seu
  `,
  "email.computador.org": `
    seu
  `,
  "empresa.com": `
    ab contato contato2 disputado financeiro ja-classificado joao leitor ncontato noreply outro
    sem-indice
  `,
  "empresa.com.br": `
    assinante c contato leitor leitor.ficticio leitor.real leitora leitorficticio outro pessoa pixel
    user.name username
  `,
  "endereco.avulso": `
    um
  `,
  "escritorio.adv.br": `
    adv fulano jur jur1 jur2
  `,
  "evil.com": `
    3fa85f64-5717-4562-b3fc-2c963f66afa6 attacker verify1840428
  `,
  "evilmail.grokbot.com": `
    x
  `,
  "ex.com": `
    leitor outro
  `,
  "exemplo.com": `
    a alguem alguem-nao-relacionado algum ana ana.silva ana.souza antes assinante assinante.real ativo b
    bia c cancelado comprador depois desconhecido editor email ex fora fulana fulano fulano.silva
    fulanosilva kv legado leitor movido news ninguem novo novo.assinante outra outro
    outro+test-preflight-meta-ads-c1 pessoa sem-campo x
  `,
  "exemplo.com.br": `
    a assinante b bee dois kit lead novo o-ascii old pessoa.real um velho x
  `,
  "exemplo.law": `
    info
  `,
  "exemploadvocacia.adv.br": `
    nome
  `,
  "exemploadvocacia.com.br": `
    contato
  `,
  "exemploadvocacia2.adv.br": `
    advocacia contato
  `,
  "f.com": `
    e
  `,
  "feeds.io": `
    cyberman
  `,
  "foo.com": `
    no-reply pessoa
  `,
  "fooexample.com": `
    joao
  `,
  "fulanil.adv.br": `
    x
  `,
  "fulanil.com": `
    x
  `,
  "fulanil.com.br": `
    x
  `,
  "github-like.com": `
    suporte
  `,
  "github.com": `
    git notifications x
  `,
  "gmail.com": `
    % a a.b a.b.c a.bc a.na+x ab ab.c abc adverso.silva advogado.fulano ago1 ago2 ago3 alguem
    alice alto ana ana.lgpd ana.silva anasilva2 assinante.dup assinantedup ativo1 ativo2 b
    bia.forte biaforte bob bounced c carlos.lead carloslead cc.cc cccc comum comum1 comum2
    contato.fulano d d.e d.i.a.r.i.a.editor de decaido diaria.editor diaria.editor+news
    diaria.editor+x.y diariaeditor diariaeditor+news dobro dupla.a duplaa editor.teste editorteste elig
    eng1 engajado-agendado engajado-alto engajado-baixo engajado-livre erro estranho falhou falhou1
    falhou2 fantasma fica flaky fora foradoenvio fulano fulano.real fulano.secreto gemea.a gemeaa
    googledrive-conta googledrive-vjpixel inelegivel joao.paga joao.silva joaopaga john.doe johndoe
    juridico.teste leitor leitor.ficticio leitor.ficticio+x leitor.qualquer leitor.real leitor1 leitor2
    leitor3 leitor4 leitor5 leitor6 leitor7 leitora leitora-sem-stripe leitora.clarice leitora.exemplo
    leitorficticio lucas.pedido lucas.saiu lucaspedido lucassaiu m maria maria.paga maria.silva
    maria.souza mariapaga mariasouza mariasouza+news mariasouza+x menos10-novo menos20-novo mid n
    nao-confirmado naotem+test naoteste-real nbob new ninguem ninguem.aqui nome.sobrenome nomesobrenome
    noreply novo.real nunca-confirma nvjpixel oab123 ok old organico outra+vjpixel
    outra.conta outro outro.real p paga.conta pagaconta pendente-404 pessoa.real
    pixel qualquer radvogado ramp-antigo ramp-recente real sem-data sem.corpo sementrega seuemail
    so-brevo supres.sor supressor test test-1787632203829 testadora teste teste-1 teste-abc
    teste-x teste123 unsub user+tag user.name username+promo vitor vj.pixel vjpixel vjpixel+...
    vjpixel+anything vjpixel+diaria vjpixel+eiateste260728 vjpixel+gtm-teste1 vjpixel+gtm-teste2
    vjpixel+gtm-x vjpixel+kittest vjpixel+newsletter vjpixel+preflightgoogle vjpixel+preflightmicrosoft
    vjpixel+probe-... vjpixel+probe-6336-260826 vjpixel+seqexec vjpixel+seqteste vjpixel+test
    vjpixel+test-preflight-google-ads-preflight-2608 vjpixel+test-preflight-meta-ads-preflight-2608
    vjpixel+test-preflight-microsoft-ads-preflight-2608 vjpixel+test1 vjpixel+test2 vjpixel+test3
    vjpixel+test4 vjpixel+test5 vjpixel+test7 vjpixel+test9 vjpixel+test99 vjpixel+teste
    vjpixel+teste2608 vjpixel+teste3 vjpixel+teste4 vjpixel+utm-microsoft vjpixel+utmprobe vjpixel+x w x
    x.y xy2 y z z.antiga zantiga zero-antigo zz.teste.adv
  `,
  "gmail.com.br": `
    a
  `,
  "google.com": `
    ads-noreply analytics-noreply dmarc-noreply dmarcreport noreply-dmarc-support
  `,
  "googlemail.com": `
    % a diaria.editor diaria.editor+news diariaeditor leitor.ficticio mailer-daemon vj.pixel
    vjpixel+diaria
  `,
  "h.com": `
    g
  `,
  "host.com": `
    pass
  `,
  "hotmail.com": `
    a b e maria.adv vendas.loja vjpixel
  `,
  "icloud.com": `
    a contato.fulano
  `,
  "j.com": `
    i
  `,
  "kit.com": `
    help novo
  `,
  "leapfrog.works": `
    jobalerts
  `,
  "leitora.com": `
    ana
  `,
  "lojaonline.com.br": `
    vendas
  `,
  "mail.agentexpto.com": `
    robo-77
  `,
  "mail.agentexpto.com.br": `
    robo-78
  `,
  "mail.beehiiv.com": `
    agentpulse aibreakfast aidrop cyberman diaria evolvingai marktechpost-newsletter other theaipulse
  `,
  "mail.fulanil.com": `
    x
  `,
  "mail.fulanil.com.br": `
    x
  `,
  "mail.fulanil.eng.br": `
    x
  `,
  "mail.gmail.com": `
    cadxyz
  `,
  "mail.grokbot.com": `
    private y
  `,
  "mail.grokbot.com.evil": `
    x
  `,
  "mail.joinsuperhuman.ai": `
    superhuman
  `,
  "mail.kit.com": `
    help
  `,
  "mailinator.com": `
    test user
  `,
  "microsoft.com": `
    dmarcreport
  `,
  "muse.ai": `
    x
  `,
  "naoegmail.com": `
    a
  `,
  "newletter.ai": `
    hello
  `,
  "newsletter.7min.ai": `
    email
  `,
  "newsletter.thedrops.com.br": `
    tech
  `,
  "noreply.github.com": `
    diaria-bot
  `,
  "notsubstack.com": `
    fulano
  `,
  "outlook.com": `
    a a.b a.b+t ab adv.joao c forade marketing.fulano nome.sobrenome nomesobrenome vjpixel
  `,
  "outlook.com.br": `
    a
  `,
  "outro.com": `
    apoio completamentediferente maria
  `,
  "outrodominio.com": `
    completamentediferente pixel
  `,
  "padaria.com.br": `
    contato
  `,
  "proton.me": `
    a
  `,
  "qualquerdominio.com.br": `
    e2e-1787632203829
  `,
  "qux.com": `
    baz nbaz
  `,
  "qux.org": `
    baz
  `,
  "realexample.org": `
    contato
  `,
  "smtp-relay.mailin.fr": `
    ...
  `,
  "ssh.github.com": `
    git
  `,
  "substack.com": `
    lenny lenny+elenas-growth-schoop lenny+how-i-ai lenny+the-skip levelupwithethanevans relocateme
  `,
  "t.com": `
    t
  `,
  "test.com": `
    a decaido decaido-agendado e1 eng inelegivel negativo novo positivo test w1 zero
  `,
  "test.org": `
    another old
  `,
  "testing.io": `
    ana
  `,
  "thedeepview.co": `
    newsletter
  `,
  "thenewscc.com.br": `
    created newsletter
  `,
  "tjexemplo.jus.br": `
    servidor
  `,
  "tldrnewsletter.com": `
    dan tracking
  `,
  "uol.com.br": `
    a ana.reis bia c c2 joao.lima maria maria.souza nao-e-do-ledger njoao.lima outra outro p3 sem.linha
  `,
  "usp.br": `
    aluno
  `,
  "velvety-tube-505505-d1.iam.gserviceaccount.com": `
    google-ads-mcp
  `,
  "web.eia.diaria.local.evil.com": `
    3fa85f64-5717-4562-b3fc-2c963f66afa6
  `,
  "webmail.com": `
    a
  `,
  "x.com": `
    1 2 3 4 7 a a+b a-antigo a-engajado-baixo a-janabr a-lead a.b a.b+c a1 a2 a3 a4
    aaa-cadastrou-primeiro aaa-mais-antigo ab abelha abre abridor abriu add admin-sync admin-sync-month
    ainda.nao.sincronizado alguem alheio alice alo already already-sent alto amigo amigo5 ana
    ana+news ana2 ancora ano antigo antigo-zero antigo11 ap ap2 apoiador apoiador10 assinante
    assinante-mv-unknown assinante-veterano assinante2 atacante ativa ativo attacker audiencia axb+c b
    b-mai b-ramp-recente b-tie b0 b1 b2 b3 b4 backfill bad bad-json bad400 bar base bea beehiiv bel bia
    blacklisted blacklisted-ja-enviado blacklisted-nunca-enviado bloqueada bob bom bot botao bounce
    bounced brand-new brand-thread brevo brevo-only brien bruno bug c c-jun c1 c2 caio carla carol
    casa caudao-sem-created certo ciclo cid clamp clarice clean clicou clube cold colide com-data
    committed compartilhado comunidade concurrency confirmada confirmado confirmado-de-outro-jeito
    conselho contato conv convergido corrompido corrupt corrupt-all corrupt-choice corrupt-nick
    corrupt-score corrupt2 cortado count created-invalido cru custom-seed cut d dan dave dbl dec decaido
    decay delivered-only dentro desconhecido dez diaria diaria-nosub disputa divergente do-corrupt-month
    do-corrupt-score do400-score do500-month do500-score doi dois dono dora double dry duas-listas duda
    dup dup-archive duplo e e2e-seq-4443 e2e-seq-admin-correct-4443 e2e-seq-clarice-4443
    e2e-seq-concurrent-4443 ed editor eiameta elig email empresa empty eng engajado
    engajado-em-sent engajado-mas-unsub engajado-nv engajado-rejeitado equipe equipe1 equipe2 er err
    erro error-do estavel eva ex ex-recente exapoiador existe exit f falha falha-patch falha-put falhou
    fallback fantasma far fastpath feito fica fila-fria first flip foo fora forgot form form-sem-utm
    fraco fresh frio frio-rejeitado frio1 frio2 fulana fulana+news fulano g ghost gold gone good guard
    guard4169 h hi hugo-apoia hugo-kit i igual in inativo inbrevo inc inconclusivo inelegivel
    integration intruso iso-old iso-recent j ja ja-enviado ja-enviado-defasado ja-escolhido ja-feito
    ja-optin ja-recebeu ja-recebeu-lag ja-verificado ja1 ja2 jaenviado javeio joao jogador jose jul jun
    k kit kv l1 l2 l3 last late lead lead-antigo lead-nao-verificado lead-nomv lead-recente
    lead-rejected lead-tier-desatualizado lead-unknown lead-unverified lead-verified leaderboard-label
    leaderboard-optin-clarice leaderboard-optin-diaria leaderboard-sub leaderboard-sub-e2e
    leadnaoverificado legacy legado legado-com-bug leitor leitor-a leitor-clarice leitor-diaria
    leitor-fora-da-base leitor1 leitor2 leitor3 leitora lembro leo leo-diaria leu lgpd13533 limpo livre
    m m1 m10 m2 m20 mai malformado mantenedor manual manual1 manual2 mbm medio meio menos-novo
    meu mid migrou missing-choice mixed.case mover muito muito-novo multi n n0 na na-tag nabrevo nada
    name nan nana nao nao-abriu-em-queued nao-abriu-em-sent nao-cadastrado nao-existe nao-leitor-b
    nao-vinculado naoapoia naoapoiador naobeehiiv naocadastrado naodiz naoficou naokit naotemconta
    nasceu-no-kit nb nbounce nc nduplo near neg neg-2026 neg10-2024 neg10-2026 neg20-2026 nenhum new
    news newsletter1 newvoter nf nick nicolas ninguem no-lists no-pending no-reply no-sig no-store
    no-store-nao no-timestamp nok noob not-verified nova novo novo-menos10 novo-w3 novo1 novo2
    novos-window npreso nraw nucleo nulla nullb nullpts nunca nunca-consultado nunca-exportado
    nunca-listado nunca-pagou nunca-recebeu nunca-sincronizado nunca-sobrescrito nunca-vinculado
    nunca-votou nunca-votou-de-verdade nunca.abre nunca.leu nv nvivo o oi ok ok1 ok2 ok3 ok4 ok5 ok6 old
    old-stale one opens0 opens1 opens2 opt-out-administrativo optin optout orfa orfao orfao1 orfao2
    organico-backer organico-exit organico-plain orig orphan orphan-sent-or-queued other out-old
    out-sent out-unknown outra outrapessoa outro outroemail p p0 p1 p1-novo p1-velho p10 p11 p2
    p2-sem-conversa p2alto p2baixo p2baixo-mensal p3 p4 p5 p6 p7 p8 p9 pagante pagante-novo
    pagante-novo2 pagante-sem-mv pagante.nao.abre pagante1 pagante2 pago-backer parou part partial
    partial2 participa patrono payer payer-antigo payer-novo payer-recente pedro pendente pendente-novos
    pessoa pixel post pouco preciso preso primeira-tentativa primeiro principal prod promoted
    propria-onda purge-bad-sig purge-clarice purge-default-brand purge-do-throws purge-integ
    purge-missing-secret purge-no-binding qa quase quase25 quebra r r1 r2 r3 race ramp rampa raw reader
    reader-a reader-b reader-c reader-d reader-e real reativou rec recebeu-em-agosto recebeu-em-julho
    recebeu-em-junho recent recente reenvio reply retro retro2 retroativo retry rm ruim s s1 s2
    safra-com-tier-residual sai saiu second secundario seed segredo segundo self sem sem-abertura
    sem-aula sem-campo sem-cohort sem-created sem-cutoff sem-dado sem-data sem-lista sem-nivel sem-nome
    sem-segmento sem-subscription sem-tier-com-created sem-vinculo semcohort semcreated semdados
    semgabarito semnick semnome semtag semtier semvalor sequencia sequencia-fallback sequencia-mensal
    sequencia-mensal-fallback setname-corrupt setname-ok shape-guard-month shape-guard-score
    shape-guard-score-empty shape-guard-stats shared silver sim snap snapshot-guard so-beehiiv
    so-clarice sobe sobrevo solo solo-4169 sonda spam st streak-clarice streak-clarice-gap streak-daily
    streak-gap streak-three streak-weekend streak-wrong sumido sumiu sunset-permanente super suppressed
    supr supri survivor t t01a t01b t02a t02b t03a t03b t04a t04b t05a t05b t06a t06b t07a t07b t08a
    t08b t09a t09b t1 t10a t10b t1rej t2 tag test test-slot teste teste-algo third tres trocou u u0 u000
    u007 u1 u10 u11 u2 u3 u4 u5 u6 u7 u8 u9 um unattr unk unsub unsub-nunca-enviado untagfail unverified
    user v v1 v2 v3 v4 vazio vazou velho velho1 velho2 vet veterano via-api vinculado
    vinculado-aguardando-clique vinte5 vitima vivo voce volta voter-a voter-b voter-c voter1 voto w warm
    warm-committed warm-fresh web-user wiring x y y-ramp-antigo z z-engajado-alto z-novo z-payer zebra
    zeca zero zero-2021 zero-2023 zero1 zero2 zoe zoo zz zzz-cadastrou-por-ultimo zzz-mais-novo
  `,
  "x.com.br": `
    a b exato ja novo o quase real teste-funil velho
  `,
  "x.com.correct": `
    certo clamp
  `,
  "x.com.total": `
    certo
  `,
  "x.org": `
    a
  `,
  "y.com": `
    b bob leitor leitor2 leitor3 newsletter2 outra.pessoa real w x x9 z
  `,
  "y.com.br": `
    leitor3
  `,
  "y.iam.gserviceaccount.com": `
    x
  `,
  "y.org": `
    ze
  `,
  "yahoo-inc.com": `
    dmarchelp
  `,
  "yahoo.com": `
    sac.loja vjpixel
  `,
  "yahoo.com.br": `
    a juridico
  `,
  "z.com": `
    leitora z
  `,
};

const EXACT_SET = new Set(
  Object.entries(EXACT).flatMap(([domain, locals]) => locals.trim().split(/\s+/).map((l) => `${l}@${domain}`)),
);

// Têm a forma de e-mail e não são: asset retina (`logo@2x.png`) e unit
// systemd instanciada (`app@prod.service`). Só esses formatos: domínio real
// seguido de extensão continua sendo endereço.
const NOT_EMAIL = /@(?:\d+(?:\.\d+)?x\.(?:png|jpe?g|gif|webp|avif|svg|ico)|[^@.]+\.service)$/i;

export function isNotAnEmail(token) {
  return NOT_EMAIL.test(token);
}

/**
 * #16649: provedores de e-mail pessoal. Endereço neles é tratado como de pessoa
 * física: não é oferecido como newsletter sem sinal de envio em massa, a
 * rejeição fica fora do git e não ganha isenção estrutural no guard de PII.
 */
const PERSONAL_PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "gmail.com.br", "hotmail.com", "hotmail.com.br", "outlook.com", "outlook.com.br",
  "live.com", "msn.com", "yahoo.com", "yahoo.com.br", "ymail.com", "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "pm.me", "uol.com.br", "bol.com.br", "terra.com.br", "ig.com.br", "globo.com",
  "globomail.com", "aol.com", "gmx.com",
]);

export function isPersonalProviderEmail(email) {
  const e = String(email).toLowerCase();
  return PERSONAL_PROVIDERS.has(e.slice(e.lastIndexOf("@") + 1));
}

/** `true` se o endereço pode aparecer no repo. */
export function isAllowedEmail(email) {
  const e = String(email).toLowerCase();
  const domain = e.slice(e.lastIndexOf("@") + 1);
  return isNotAnEmail(e) || RESERVED.test(domain) || DOMAINS.has(domain) || domain.endsWith(".diar.ia.br") || EXACT_SET.has(e);
}
