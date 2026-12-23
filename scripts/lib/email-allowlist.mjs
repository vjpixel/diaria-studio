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

/** Domínios de enchimento usados em teste, e os do próprio projeto. */
const DOMAINS = new Set(
  `
  email.com x.com a.com b.com c.com d.com e.com f.com g.com h.com j.com t.com y.com z.com b.co
  y.com.br x.com.br d.com.br x.com.correct x.com.total x.org y.org bar.com foo.com qux.com qux.org
  ex.com test.com test.org outro.com dominio.com dominio.com.br empresa.com empresa.com.br
  exemplo.com exemplo.com.br exemplo.law exemploadvocacia.adv.br exemploadvocacia.com.br
  exemploadvocacia2.adv.br tjexemplo.jus.br
  escritorio.adv.br corp.com kit.example diar.ia.br diar.ia memelab.com.br
  advento.com.br agencia.com algum-dominio.com bikeexample.net clinica.med.br clrctest.com.br
  conta.com contest.com.br email.com.br email.computador.org endereco.avulso evil.com
  evilmail.grokbot.com fooexample.com fulanil.adv.br fulanil.com fulanil.com.br github-like.com
  host.com leitora.com lojaonline.com.br mail.agentexpto.com mail.agentexpto.com.br mail.fulanil.com
  mail.fulanil.com.br mail.fulanil.eng.br mail.grokbot.com.evil naoegmail.com notsubstack.com
  outrodominio.com padaria.com.br qualquerdominio.com.br realexample.org testing.io
  web.eia.diaria.local.evil.com webmail.com y.iam.gserviceaccount.com corp.gmail.com
`.trim().split(/\s+/),
);

/** Endereços exatos (parte local por domínio): fictícios, do projeto ou institucionais. */
const EXACT = {
  "7min.ai": `
    news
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
  "beehiiv.com": `
    no-reply
  `,
  "clarice.ai": `
    colaborador.real collab-1787632203829-4ltker felipe regular-1787632203829 ti
  `,
  "contabilizei.com.br": `
    atendimento help suporte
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
  "feeds.io": `
    cyberman
  `,
  "github.com": `
    git notifications x
  `,
  "gmail.com": `
    % a a.b a.b.c a.bc a.na+x ab ab.c abc advento adverso.silva advogado.fulano ago1 ago2 ago3 alguem
    alice alto ana ana.lgpd ana.silva anasilva2 apixel assinante.dup assinantedup ativo1 ativo2 b
    bia.forte biaforte bob bounced c carlos.lead carloslead cc.cc cccc comum comum1 comum2
    contato.fulano d d.e d.i.a.r.i.a.editor de decaido editor.teste editorteste outra.conta diaria.editor diaria.editor+news
    diaria.editor+x.y diariaeditor diariaeditor+news dobro dupla.a duplaa elig eng1 engajado-agendado
    engajado-alto engajado-baixo engajado-livre erro estranho falhou falhou1 falhou2 fantasma fica flaky
    fora foradoenvio fulano fulano.real fulano.secreto gemea.a gemeaa googledrive-conta
    googledrive-vjpixel inelegivel joao.paga joao.silva joaopaga john.doe johndoe juridico.teste leitor
    leitor.ficticio leitor.ficticio+x leitor.qualquer leitor.real leitor1 leitor2 leitor3 leitor4
    leitor5 leitor6 leitor7 leitora leitora-sem-stripe leitora.clarice leitora.exemplo leitorficticio
    lucas.pedido lucas.saiu lucaspedido lucassaiu m maria maria.paga maria.silva maria.souza mariapaga
    mariasouza mariasouza+news mariasouza+x menos10-novo menos20-novo mid n nao-confirmado naotem+test
    naoteste-real nbob new ninguem ninguem.aqui nome.sobrenome nomesobrenome noreply novo.real
    nunca-confirma nvjpixel oab123 ok old organico outra+pessoa outra+vjpixel outrapessoa outro
    outro.real p paga.conta pagaconta pendente-404 pessoa pessoa.real pixel qualquer radvogado
    ramp-antigo ramp-recente real sem-data sem.corpo sementrega seuemail sintetica so-brevo supres.sor
    supressor test test-1787632203829 testadora teste teste-1 teste-abc teste-x teste123 unsub user+tag
    user.name username+promo vitor vj.pixel vjpixel vjpixel+... vjpixel+anything vjpixel+diaria
    vjpixel+eiateste260728 vjpixel+gtm-teste1 vjpixel+gtm-teste2 vjpixel+gtm-x vjpixel+kittest
    vjpixel+newsletter vjpixel+preflightgoogle vjpixel+preflightmicrosoft vjpixel+probe-...
    vjpixel+probe-6336-260826 vjpixel+seqexec vjpixel+seqteste vjpixel+test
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
  "hotmail.com": `
    a b e maria.adv vendas.loja vjpixel
  `,
  "icloud.com": `
    a contato.fulano
  `,
  "kit.com": `
    help novo
  `,
  "leapfrog.works": `
    jobalerts
  `,
  "mail.beehiiv.com": `
    agentpulse aibreakfast aidrop cyberman diaria evolvingai marktechpost-newsletter other theaipulse
  `,
  "mail.gmail.com": `
    cadxyz
  `,
  "mail.grokbot.com": `
    private y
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
  "outlook.com": `
    a a.b a.b+t ab adv.joao c forade marketing.fulano nome.sobrenome nomesobrenome vjpixel
  `,
  "outlook.com.br": `
    a
  `,
  "proton.me": `
    a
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
  "thedeepview.co": `
    newsletter
  `,
  "thenewscc.com.br": `
    created newsletter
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
  "yahoo-inc.com": `
    dmarchelp
  `,
  "yahoo.com": `
    sac.loja vjpixel
  `,
  "yahoo.com.br": `
    a juridico
  `,
};

const EXACT_SET = new Set(
  Object.entries(EXACT).flatMap(([domain, locals]) => locals.trim().split(/\s+/).map((l) => `${l}@${domain}`)),
);

/** `true` se o endereço pode aparecer no repo. */
export function isAllowedEmail(email) {
  const e = String(email).toLowerCase();
  const domain = e.slice(e.lastIndexOf("@") + 1);
  return RESERVED.test(domain) || DOMAINS.has(domain) || domain.endsWith(".diar.ia.br") || EXACT_SET.has(e);
}
