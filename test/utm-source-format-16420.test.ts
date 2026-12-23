// test/utm-source-format-16420.test.ts — `utm_source` de cadastro público tem
// formato e tamanho limitados, e o nome do canal é normalizado antes do alarme.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CLIENT_UTM_BIO_SOURCES,
  CLIENT_UTM_INTERNAL_ORGANIC_SOURCES,
  CLIENT_UTM_SOCIAL_SOURCE_PREFIXES,
  CLIENT_UTM_SOURCE_ALLOWED_PREFIXES,
  CLIENT_UTM_SOURCE_MAX_LENGTH,
  isAllowedClientBioUtmSource,
  isAllowedClientInternalUtmSource,
  isAllowedClientSocialUtmSource,
  isAllowedClientUtmSource,
} from "../scripts/lib/shared/client-utm-allowlist.ts";
import {
  computeChannelStats,
  computeFindingsFingerprint,
  detectAcquisitionHealthFindings,
  emptyAcquisitionHealthState,
  safeChannelName,
} from "../scripts/lib/acquisition-health.ts";

const GUARDS = [
  [isAllowedClientUtmSource, CLIENT_UTM_SOURCE_ALLOWED_PREFIXES],
  [isAllowedClientSocialUtmSource, CLIENT_UTM_SOCIAL_SOURCE_PREFIXES],
  [isAllowedClientInternalUtmSource, CLIENT_UTM_INTERNAL_ORGANIC_SOURCES],
  [isAllowedClientBioUtmSource, CLIENT_UTM_BIO_SOURCES],
] as const;

test("todo canal cadastrado continua aceito, com e sem sufixo de campanha", () => {
  for (const [allowed, list] of GUARDS) {
    for (const p of list) {
      assert.equal(allowed(p), true, p);
      assert.equal(allowed(`${p}-261222_v.2`), true, p);
    }
  }
});

test("sufixo com texto livre ou longo demais é recusado", () => {
  for (const [allowed, list] of GUARDS) {
    const p = list[0];
    assert.equal(allowed(`${p}-texto livre`), false);
    assert.equal(allowed(`${p}-[x](https://example.com)`), false);
    assert.equal(allowed(`${p}-${"a".repeat(CLIENT_UTM_SOURCE_MAX_LENGTH)}`), false);
  }
});

test("nome do canal é normalizado antes do achado", () => {
  for (const ok of ["meta-ads-261222", "android.gm", "__none__"]) assert.equal(safeChannelName(ok), ok);
  assert.equal(safeChannelName("https://www.google.com/search?q=x"), "www.google.com");
  assert.match(safeChannelName("texto livre de fora"), /^canal-invalido-[0-9a-f]{8}$/);

  const stats = computeChannelStats(
    [{ utm_source: "texto livre de cadastro", status: "active", created: 1 } as never],
    null,
    null,
  );
  const { findings } = detectAcquisitionHealthFindings(stats, null, {
    ...emptyAcquisitionHealthState(),
    lastCheckedSnapshotDate: "2026-12-16",
  });
  assert.equal(findings.length, 1);
  assert.doesNotMatch(computeFindingsFingerprint(findings) + findings[0].channel, /texto livre/);
});
