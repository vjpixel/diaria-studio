/**
 * Importar por efeito colateral nos testes que esperam a sonda da Clarice
 * LIGADA: aponta o kill switch para um config fixo, para o CI não depender do
 * `clarice_probe.enabled` do `platform.config.json` real (que o editor pode
 * desligar). Os subprocessos das CLIs herdam o env.
 */
import { resolve } from "node:path";

import { CLARICE_PROBE_CONFIG_PATH_ENV } from "../../scripts/lib/diaria/clarice-correct-engine.ts";

process.env[CLARICE_PROBE_CONFIG_PATH_ENV] = resolve(import.meta.dirname, "..", "fixtures", "clarice-probe-on.json");
