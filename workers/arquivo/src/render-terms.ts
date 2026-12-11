// Página pública de Termos de uso da diar.ia.br, servida em
// https://arquivo.diar.ia.br/termos (#15280).
//
// Por que ela existe: o formulário de auditoria do YouTube API Services
// (docs/youtube-api-audit-form.md, #15227) pede "Terms of Service
// Documentation", e as Developer Policies do YouTube (III.A.1) pedem que os
// termos do cliente da API avisem que usar os recursos que dependem do YouTube
// implica concordar com os Termos de Serviço do YouTube. Mora no mesmo Worker
// de `/privacidade` e `/app` pelo mesmo motivo (subdomínio de `diar.ia.br`, o
// domínio autorizado no Google).
//
// Conteúdo deliberadamente curto e descritivo: só diz o que o projeto de fato
// faz. Cláusulas que exigem decisão do editor (licença do conteúdo, limitação
// de responsabilidade, foro) ficaram de fora de propósito; acrescentar só com
// a decisão registrada numa issue.

import { renderAnalyticsHead } from "../../../scripts/lib/shared/seo-meta.ts"; // #5498: container GTM
import { CONTACT_EMAIL } from "./render-privacy.ts";

const UPDATED_AT = "11 de dezembro de 2026";


export function renderTermsPage(): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Termos de uso — diar.ia.br</title>
<meta name="description" content="Termos de uso das páginas e dos serviços da newsletter diar.ia.br, inclusive dos recursos que dependem do YouTube.">
<link rel="canonical" href="https://arquivo.diar.ia.br/termos">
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
<h1>Termos de uso</h1>
<p class="updated">diar.ia.br — atualizados em ${UPDATED_AT}</p>

<p>A <strong>diar.ia.br</strong> é uma newsletter diária sobre inteligência artificial, publicada em português. Estes termos valem para as páginas do projeto (o site, o arquivo de edições, os hubs temáticos e as enquetes), para a newsletter e para os vídeos do canal do projeto no YouTube.</p>

<h2>O que oferecemos</h2>
<ul>
  <li>A edição diária e a edição mensal da newsletter, por e-mail, para quem se cadastra.</li>
  <li>O arquivo público das edições já publicadas.</li>
  <li>Os vídeos do canal <a href="https://www.youtube.com/@diariabr">@diariabr</a> no YouTube, com o comentário do editor sobre a notícia principal de cada edição.</li>
</ul>
<p>O cadastro é gratuito e pode ser cancelado a qualquer momento pelo link no rodapé de qualquer edição.</p>

<h2>YouTube</h2>
<p>Os vídeos do projeto são publicados no YouTube com os YouTube API Services. Ao usar os recursos do projeto que dependem do YouTube, você concorda com os <a href="https://www.youtube.com/t/terms">Termos de Serviço do YouTube</a>. O tratamento de dados feito pelo Google segue a <a href="https://policies.google.com/privacy">Política de Privacidade do Google</a>.</p>

<h2>Links para outros sites</h2>
<p>As edições apontam para notícias, lançamentos e materiais de outros sites. Esses sites têm termos e políticas próprios, que não controlamos.</p>

<h2>Privacidade</h2>
<p>Quais dados o projeto coleta, para que usa e com quem compartilha, inclusive os dados obtidos do YouTube, está descrito na <a href="https://arquivo.diar.ia.br/privacidade">Política de Privacidade</a>.</p>

<h2>Mudanças</h2>
<p>Se estes termos mudarem de forma relevante, a data de atualização no topo muda junto.</p>

<h2>Contato</h2>
<p>Dúvidas sobre estes termos: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

<footer><p><a href="https://diar.ia.br">diar.ia.br</a> · <a href="https://arquivo.diar.ia.br/">Arquivo de edições</a> · <a href="https://arquivo.diar.ia.br/privacidade">Política de Privacidade</a></p></footer>
</body>
</html>`;
}
