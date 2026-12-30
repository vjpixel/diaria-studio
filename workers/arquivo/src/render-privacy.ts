// Página pública de Política de Privacidade da diar.ia.br, servida em
// https://arquivo.diar.ia.br/privacidade (#5262).
//
// Por que ela existe e por que MORA AQUI: a verificação de marca da tela de
// consentimento OAuth do Google (pré-requisito do Basic Access da Google Ads
// API — ver docs/google-ads-api-setup.md) mantém o botão "Verificar marca"
// DESABILITADO enquanto o app não declarar uma página inicial e um link de
// Política de Privacidade públicos num domínio autorizado. O apex
// `diar.ia.br` é custom hostname da Beehiiv e não aceita Worker Route
// (memória do projeto), então a página vive num subdomínio que já é nosso —
// o domínio autorizado registrado no Google é `diar.ia.br`, que cobre os
// subdomínios.
//
// Conteúdo deliberadamente descritivo do que o pipeline REALMENTE faz: cada
// terceiro citado abaixo corresponde a uma credencial em `.env.example` que
// toca dado de leitor. Ao ligar/desligar um canal, atualizar esta lista —
// política que descreve serviço que não usamos mais é pior que política
// curta.

import { renderAnalyticsHead } from "../../../scripts/lib/shared/seo-meta.ts"; // #5498: container GTM
import { QUIZ_NIVEL_TTL_SECONDS } from "../../../scripts/lib/shared/quiz-nivel.ts";

const UPDATED_AT = "30 de dezembro de 2026";

const CONTACT_EMAIL = "diariaeditor@gmail.com";
// #15280: a página /termos (render-terms.ts) usa o mesmo contato.
export { CONTACT_EMAIL };

export function renderPrivacyPage(): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Política de Privacidade — diar.ia.br</title>
<meta name="description" content="Como a newsletter diar.ia.br coleta, usa e protege os dados de quem assina e de quem visita as páginas do projeto.">
<link rel="canonical" href="https://arquivo.diar.ia.br/privacidade">
<style>
:root { color-scheme: light dark; }
body {
  margin: 0 auto; padding: 2.5rem 1.25rem 4rem; max-width: 44rem;
  font: 1rem/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #1a1a1a; background: #fff;
}
@media (prefers-color-scheme: dark) {
  body { color: #e8e8e8; background: #16161a; }
  a { color: #8ab4f8; }
}
h1 { font-size: 1.9rem; line-height: 1.2; margin: 0 0 .4rem; }
h2 { font-size: 1.2rem; margin: 2.4rem 0 .6rem; }
.updated { color: #6b6b6b; font-size: .9rem; margin: 0 0 2rem; }
@media (prefers-color-scheme: dark) { .updated { color: #9a9a9a; } }
ul { padding-left: 1.2rem; }
li { margin: .35rem 0; }
a { color: #1a56db; }
footer { margin-top: 3rem; font-size: .9rem; }
</style>
${renderAnalyticsHead()}
</head>
<body>
<h1>Política de Privacidade</h1>
<p class="updated">diar.ia.br — atualizada em ${UPDATED_AT}</p>

<p>A <strong>diar.ia.br</strong> é uma newsletter diária sobre inteligência artificial, publicada em português. Esta política descreve, em linguagem direta, quais dados o projeto coleta, por que coleta e com quem compartilha.</p>

<h2>Quais dados coletamos</h2>
<ul>
  <li><strong>Seu e-mail</strong>, quando você assina a newsletter. É o único dado obrigatório.</li>
  <li><strong>Nome</strong>, quando você escolhe informá-lo no cadastro ou ele acompanha um cadastro importado.</li>
  <li><strong>Interações com os e-mails</strong>: se a edição foi aberta e quais links foram clicados.</li>
  <li><strong>Respostas voluntárias</strong>: enquetes (como o "É IA?"), pesquisas, o comentário opcional no fim do quiz de nível de IA e mensagens que você nos envia.</li>
  <li><strong>Dados de acesso às páginas</strong> do projeto: endereço de origem da visita, tipo de navegador e páginas vistas. Nas páginas com o pixel da Meta, a visita também é registrada por navegador, para medir e direcionar nossos anúncios.</li>
  <li><strong>Dados técnicos do cadastro e da reativação</strong>: toda vez que você assina a newsletter ou reativa a assinatura por um link nosso, o endereço IP e a identificação técnica do navegador e do dispositivo (user agent) usados nesse momento são enviados à Meta, junto do seu e-mail em forma de hash (um código irreversível), para medir se os anúncios geram cadastros e direcionar nossos anúncios. Isso acontece em todo cadastro e em toda reativação, tenha o seu navegador o cookie de medição da Meta ou não. Quando o cookie existe (por exemplo, depois de um anúncio ou de visitar uma página com o pixel da Meta), o identificador dele também vai para a Meta, e nesse caso o IP, o user agent e o identificador ficam guardados junto do seu cadastro. O identificador de visitante das nossas páginas (veja <a href="#cookies">Cookies</a>), quando existe, também é guardado junto do seu cadastro e enviado à Meta com esses dados.</li>
  <li><strong>Inscrição na aula gratuita</strong>: nome, e-mail, WhatsApp e tipo de aparelho (iPhone, Android ou outro), guardados no Kit. Se você fez o quiz de nível de IA e a página de inscrição tiver o resultado (pelo link do resultado ou por ter sido feito no mesmo navegador nos últimos 30 dias), vão junto o nível, a autoavaliação quando houver e um código que identifica aquela vez em que você fez o quiz. Depois da inscrição, o e-mail, o telefone e o primeiro nome também são enviados à Meta pelo pixel, em forma de hash, para medir e direcionar nossos anúncios.</li>
</ul>

<h2>Para que usamos</h2>
<ul>
  <li>Enviar a edição diária e a edição mensal a quem pediu para recebê-las.</li>
  <li>Entender quais assuntos interessam, para decidir a pauta — é por isso que medimos abertura e clique.</li>
  <li>Manter a entregabilidade: e-mails inválidos são identificados e removidos para que a newsletter não caia em spam de quem quer lê-la.</li>
  <li>Medir de onde vêm os novos leitores, inclusive de anúncios, para saber onde vale investir.</li>
  <li>Direcionar nossos anúncios na Meta: usamos dados de visitas e cadastros e listas de assinantes e de inscritos na aula para mostrar anúncios a essas pessoas, deixar de mostrá-los a elas ou encontrar pessoas com perfil parecido.</li>
</ul>
<p>Não vendemos nem alugamos seus dados de contato, e não os usamos para publicidade de outras empresas. Esses dados são enviados aos serviços listados abaixo.</p>

<h2>Com quem compartilhamos</h2>
<p>Usamos serviços de terceiros para operar o projeto. Cada um recebe apenas o necessário para a função que exerce:</p>
<ul>
  <li><strong>Beehiiv</strong> — hospeda a newsletter, o cadastro e o envio das edições.</li>
  <li><strong>Kit</strong> — hospeda o cadastro e o envio das edições para quem assina pelas páginas mais recentes do projeto.</li>
  <li><strong>Brevo</strong> — envio de campanhas de e-mail específicas, incluindo a edição mensal.</li>
  <li><strong>MillionVerifier</strong> — verifica se um endereço de e-mail existe, antes do envio.</li>
  <li><strong>Cloudflare</strong> — hospeda as páginas do projeto (arquivo, hubs temáticos, enquetes) e registra dados de acesso.</li>
  <li><strong>Google, Meta e Microsoft</strong> — anúncios de divulgação da newsletter, das nossas aulas e dos nossos cursos, e medição de sua eficácia (incluindo confirmar que um cadastro feito depois de um anúncio realmente aconteceu). A Meta também recebe dados para direcionar esses anúncios. Quando você digita seu e-mail em uma página nossa, a tag do Google pode enviá-lo ao Google em forma de hash, para medir os anúncios.</li>
  <li><strong>Google Drive</strong> — guarda cópias de trabalho dos dados de assinantes e de inscritos nas nossas aulas.</li>
  <li><strong>apoia.se</strong> e <strong>Stripe</strong> — processam contribuições de quem apoia o projeto financeiramente. Não temos acesso aos dados do seu cartão.</li>
</ul>

<h2 id="youtube">YouTube</h2>
<p>A diar.ia.br usa os <strong>YouTube API Services</strong> para publicar os vídeos do próprio canal, o <a href="https://www.youtube.com/@diariabr">@diariabr</a>: envio do vídeo, capa, legenda, horário de publicação, título e descrição, playlist e o comentário com o link da edição escrita. O acesso foi autorizado pela conta dona do canal e só age sobre esse canal. Não acessamos a conta de nenhuma outra pessoa no YouTube.</p>
<ul>
  <li><strong>O que lemos do nosso canal</strong>: dados dos nossos vídeos (identificador, título, situação da publicação, legendas e comentários), para conferir o que já foi publicado, e estatísticas agregadas do canal pelas YouTube Analytics e Reporting APIs (visualizações, tempo assistido, inscritos ganhos e perdidos, retenção, fontes de tráfego, termos de busca, impressões e taxa de cliques da capa), para decidir a pauta. Os comentários de outras pessoas nos nossos vídeos são lidos só para conferir se o comentário do canal já foi publicado e não são guardados. Não montamos perfil de quem assiste aos vídeos.</li>
  <li><strong>O que lemos de outros canais</strong>: só dados públicos de vídeos, sem acessar a conta de ninguém. Na pesquisa de títulos, guardamos título, nome do canal, visualizações, duração, idioma e data de publicação; num comparativo ocasional de capas, guardamos título, visualizações, número de inscritos do canal e uma cópia local das miniaturas de vídeos selecionados. Usamos esses dados só internamente, para escolher títulos e capas dos nossos vídeos.</li>
  <li><strong>Por quanto tempo</strong>: os dados de outros canais são apagados 30 dias depois da coleta; da pesquisa de títulos sobram só totais sem título, canal ou identificador de vídeo (quantos vídeos, soma e mediana de visualizações, palavras mais frequentes). Os dados do nosso canal ficam guardados sem prazo automático de exclusão enquanto o acesso estiver autorizado.</li>
  <li><strong>Com quem compartilhamos</strong>: com ninguém. Os dados obtidos do YouTube não são vendidos nem cedidos a terceiros.</li>
</ul>
<p>O tratamento feito pelo Google segue a <a href="https://policies.google.com/privacy">Política de Privacidade do Google</a>. O uso do YouTube segue os <a href="https://www.youtube.com/t/terms">Termos de Serviço do YouTube</a>.</p>
<p>O acesso pode ser revogado a qualquer momento na <a href="https://security.google.com/settings/security/permissions">página de permissões da conta Google</a>; revogado, o projeto deixa de conseguir publicar no canal e de ler os dados descritos acima. Pedidos de exclusão dos dados obtidos pelo YouTube e dúvidas: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

<h2>Por quanto tempo guardamos</h2>
<p>Mantemos seu e-mail enquanto você for assinante. Se você se inscreveu só em uma aula, guardamos nome, e-mail, WhatsApp e tipo de aparelho até você pedir a exclusão. O registro das respostas e do resultado do quiz de nível de IA, sem nome nem e-mail, é apagado ${QUIZ_NIVEL_TTL_SECONDS / 86400} dias depois de gravado, ou antes, no pedido de exclusão, quando dá para ligá-lo ao seu cadastro. O comentário do quiz, se você escrever um, é guardado à parte, com o nível, o código daquela vez no quiz e o código da visita. É um texto livre, que leva o que você escrever nele, inclusive nome ou e-mail: só a diar.ia.br lê, e ele não é publicado. É apagado ${QUIZ_NIVEL_TTL_SECONDS / 86400} dias depois de enviado, ou antes, no pedido de exclusão, quando dá para ligá-lo a você. Se você se inscreveu na aula depois do quiz e o resultado foi junto, o nível, a autoavaliação e o código do quiz ficam no seu cadastro no Kit, sem prazo, até você pedir a exclusão. Em inscrições feitas pelo link do resultado até dezembro de 2026, o endereço dessa página, que levava o nível, a autoavaliação e o código do quiz, pode ter ficado no Kit como origem da inscrição e continuar lá depois da exclusão. Ao cancelar, o endereço é mantido em uma lista de supressão — não para continuar contatando você, mas justamente para garantir que não voltemos a enviar mensagens. Métricas de abertura e clique são conservadas em forma histórica para análise editorial. Os dados técnicos guardados junto do cadastro ficam enquanto você for assinante; o que vai para a Meta passa a ser tratado conforme a política dela. Quando você pede a exclusão, apagamos seus dados dos sistemas em uso, com algumas exceções: o endereço na lista de supressão, que impede novos envios; registros de apoio e de compra; mensagens trocadas com você; e registros técnicos e de controle. Na resposta ao pedido, dizemos o que foi apagado, o que ficou e por quê. Cópias de segurança e versões antigas de arquivos podem continuar guardadas por mais tempo, e não as usamos para entrar em contato com você.</p>

<h2>Seus direitos</h2>
<p>Pela Lei Geral de Proteção de Dados (LGPD), você pode a qualquer momento pedir acesso aos seus dados, correção, portabilidade ou exclusão, e revogar o consentimento.</p>
<ul>
  <li><strong>Para parar de receber</strong>: o link de cancelamento no rodapé de qualquer edição resolve, imediatamente e sem justificativa.</li>
  <li><strong>Para os demais pedidos</strong>: escreva para <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</li>
</ul>

<h2 id="cookies">Cookies</h2>
<p>As páginas próprias do projeto usam um identificador de visitante próprio e cookies de medição de anúncios (como os da Meta), para saber se um cadastro veio de um anúncio e, no caso da Meta, para direcionar nossos anúncios. Nas páginas com o pixel da Meta, esse identificador próprio também é enviado a ela. Não usamos esses dados para publicidade de outras empresas; a Meta trata os dados do pixel conforme a política dela. O resultado do quiz de nível de IA guarda esse identificador (o código da visita) e pode ser ligado à sua inscrição, se você se inscrever. O último resultado também fica guardado no seu navegador. Quando você segue do resultado para a página da aula ou do curso, o endereço leva o nível, a autoavaliação e o código do quiz. A página os tira do endereço antes de o pixel da Meta registrar a visita e, na página da aula, os guarda na aba do navegador para a inscrição. Até dezembro de 2026, o pixel pode ter recebido o endereço com esses dados. O site principal e os serviços de terceiros listados acima podem usar cookies próprios, sujeitos às políticas de cada um.</p>

<h2>Crianças</h2>
<p>O projeto não é dirigido a menores de 13 anos e não coleta dados dessa faixa etária de forma consciente.</p>

<h2>Mudanças</h2>
<p>Se esta política mudar de forma relevante, a data de atualização no topo muda junto e avisamos na newsletter.</p>

<h2>Contato</h2>
<p>Dúvidas sobre privacidade ou sobre esta política: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

<footer><p><a href="https://diar.ia.br">diar.ia.br</a> · <a href="https://arquivo.diar.ia.br/">Arquivo de edições</a> · <a href="https://arquivo.diar.ia.br/termos">Termos de uso</a></p></footer>
</body>
</html>`;
}
