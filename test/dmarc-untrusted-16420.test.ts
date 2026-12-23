// test/dmarc-untrusted-16420.test.ts — relatório DMARC vem de fora: domínio,
// IP, tamanho e remetente são validados (#16420).
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

import { alarmFindingsFor, fetchDmarcAttachments, fetchReports, parseErrorReason } from "../scripts/dmarc-drain.ts";
import {
  aggregateDmarcReports,
  INVALID_SOURCE_IP,
  MAX_DMARC_ATTACHMENTS_PER_RUN,
  MAX_DMARC_XML_BYTES,
  renderDmarcSummaryText,
  safeSourceIp,
} from "../scripts/lib/dmarc-report.ts";
import { isAuthenticatedSender } from "../scripts/lib/sender-auth.ts";

const xml = (domain: string, ip: string, begin = "1798000000") => `<feedback>
<report_metadata><org_name>google.com</org_name><report_id>1</report_id>
<date_range><begin>${begin}</begin><end>1798086400</end></date_range></report_metadata>
<policy_published><domain>${domain}</domain><p>reject</p></policy_published>
<record><row><source_ip>${ip}</source_ip><count>5</count>
<policy_evaluated><dkim>fail</dkim><spf>fail</spf></policy_evaluated></row></record></feedback>`;

const att = (text: string, i = 0) => ({ buf: Buffer.from(text), filename: "r.xml", messageId: `m${i}` });
const findingsFor = async (text: string) => {
  const { reports } = await fetchReports("q", async () => [att(text)]);
  return alarmFindingsFor(aggregateDmarcReports(reports));
};

test("domínio fora da lista não gera finding e é contado", async () => {
  const r = await fetchReports("q", async () => [att(xml("outro texto qualquer", "192.0.2.1"))]);
  assert.equal(r.reports.length, 0);
  assert.equal(r.ignoredDomains, 1);
  assert.deepEqual(alarmFindingsFor(aggregateDmarcReports(r.reports)), []);
});

test("IP inválido não leva o texto original para a issue", async () => {
  const [f] = await findingsFor(xml("news.diar.ia.br", "texto livre do anexo"));
  assert.match(f.body, new RegExp(INVALID_SOURCE_IP));
  assert.doesNotMatch(f.title + f.body, /texto livre/);
  assert.equal(safeSourceIp("::1%texto"), INVALID_SOURCE_IP);
  assert.equal(safeSourceIp("2001:db8::1"), "2001:db8::1");
});

test("fingerprint de caso legítimo continua sendo o domínio", async () => {
  for (const d of ["diar.ia.br", "news.diar.ia.br", "News.Diar.ia.br."]) {
    const [f] = await findingsFor(xml(d, "192.0.2.1"));
    assert.equal(f.fingerprint, d.toLowerCase().replace(/\.$/, ""));
    assert.equal(f.check, "dmarc-drain");
    assert.equal(f.title, `DMARC: volume não-alinhado em ${f.fingerprint}`);
  }
});

test("data fora de faixa não derruba a rodada", async () => {
  const { reports } = await fetchReports("q", async () => [att(xml("diar.ia.br", "192.0.2.1", "9e18"))]);
  const summaries = aggregateDmarcReports(reports);
  assert.doesNotThrow(() => renderDmarcSummaryText(summaries));
  assert.doesNotThrow(() => alarmFindingsFor(summaries));
});

test("anexo que descomprime acima do limite é recusado sem derrubar a rodada", async () => {
  const big = gzipSync(Buffer.alloc(MAX_DMARC_XML_BYTES + 1, "a"));
  const r = await fetchReports("q", async () => [
    { buf: big, filename: "r.xml.gz", messageId: "big" },
    att(xml("diar.ia.br", "192.0.2.1")),
  ]);
  assert.equal(r.reports.length, 1);
  assert.equal(r.errors.length, 1);
});

test("teto de anexos por rodada", async () => {
  const r = await fetchReports("q", async () =>
    Array.from({ length: MAX_DMARC_ATTACHMENTS_PER_RUN + 3 }, (_, i) => att(xml("diar.ia.br", "192.0.2.1"), i)),
  );
  assert.equal(r.reports.length, MAX_DMARC_ATTACHMENTS_PER_RUN);
  assert.equal(r.overLimit, 3);
});

test("motivo de erro no log não repete texto do anexo", () => {
  assert.equal(parseErrorReason("Unexpected close tag 'conteudo recebido'"), "falha ao ler o anexo");
});

const ar = (value: string) => [{ name: "Authentication-Results", value: `mx.google.com; ${value}` }];

/** Endereço montado em partes: o que importa é o domínio do provedor. */
const at = (local: string, domain: string) => [local, domain].join("@");

test("provedores legítimos continuam lidos", () => {
  for (const [domain, extra] of [
    ["google.com", "dmarc=pass (p=REJECT) header.from=google.com"],
    ["microsoft.com", "spf=pass (ok) smtp.mailfrom=microsoft.com; dmarc=pass header.from=microsoft.com"],
    ["yahoo-inc.com", "dmarc=pass header.from=yahoo-inc.com"],
    ["amazonses.com", "dmarc=none"],
  ]) {
    const results = `dkim=pass header.i=@${domain} header.s=x; ${extra}`;
    assert.equal(isAuthenticatedSender(ar(results), `Relatorio <${at("dmarc", domain)}>`), true, domain);
  }
});

test("remetente sem autenticação não é aceito", () => {
  const from = at("dmarc", "example.com");
  assert.equal(isAuthenticatedSender([], from), false);
  assert.equal(isAuthenticatedSender(ar("dmarc=fail header.from=example.com"), from), false);
  assert.equal(isAuthenticatedSender(ar("dkim=pass header.i=@example.net; dmarc=none"), from), false);
  assert.equal(isAuthenticatedSender(ar("dmarc=pass header.from=example.net"), from), false);
});

test("mensagem sem autenticação: anexo nem é baixado, e a recusa é contada", async () => {
  const requested: string[] = [];
  const request = async <T,>(path: string): Promise<T> => {
    requested.push(path);
    if (path.startsWith("threads?")) return { threads: [{ id: "t1" }] } as T;
    return {
      messages: [
        {
          id: "m1",
          payload: {
            mimeType: "multipart/mixed",
            headers: [{ name: "From", value: at("x", "example.net") }],
            parts: [{ mimeType: "application/zip", filename: "r.zip", body: { attachmentId: "a1" } }],
          },
        },
      ],
    } as T;
  };
  const r = await fetchDmarcAttachments("q", request);
  assert.equal(r.refusedSenders, 1);
  assert.equal(r.attachments.length, 0);
  assert.equal(requested.some((p) => p.includes("/attachments/")), false);
});
