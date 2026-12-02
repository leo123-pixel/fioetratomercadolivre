import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { acquireLease, releaseLease } from "../imports/jobs";
import { getEnv } from "../env";
import { logger } from "../logger";
import { MeliAuthError } from "../meli/tokens";
import { syncAllListings } from "../publish/listings";
import { getSql, type Sql } from "../sql";
import { autoPriceState, getPriceSettings, type PriceTickCache, runAutoPriceSync } from "../stock/prices";
import { discoverLegacyListings } from "../stock/legacy";
import { runStockSyncTick } from "../stock/reconcile";
import { getStore } from "../store";
import { raiseAlert } from "./alerts";
import { getMarketplaceConfig } from "./config";
import { classifyError } from "./errors";
import { processEvents } from "./events";
import { recoverMissedFeeds } from "./missed-feeds";
import { recoverRecentOrders } from "./orders";
import { runAdsAutoSend } from "../ads/auto-send";
import { pruneSyncHistory } from "../maintenance/retention";
import { getConnectedStore as getNuvemshopStore } from "../nuvemshop/store";
import { runNuvemshopTick } from "../nuvemshop/scheduler";

/**
 * Agendamento server-side, independente de navegador aberto:
 *   - Supabase pg_cron (a cada 5 min) → POST /api/marketplace/scheduler/tick com x-scheduler-token
 *     (URL e token gravados pela aplicação em app_settings.meli_scheduler);
 *   - Vercel Cron diário no mesmo endpoint (rede de segurança; exige CRON_SECRET);
 *   - "chute" oportunista quando o painel ou o webhook percebem que o último tick está atrasado.
 * Cada tick: processa a fila de eventos e roda as rotinas periódicas que estiverem vencidas
 * (reconciliação de anúncios, missed_feeds, varredura de pedidos), cada uma com lease próprio.
 */
export const TICK_PATH = "/api/marketplace/scheduler/tick";
export type SyncJobType = "LISTINGS_RECONCILE" | "MISSED_FEEDS" | "ORDERS_RECOVERY";
export type Trigger = "scheduler" | "manual" | "cron";

export function schedulerToken(): string {
  return createHmac("sha256", getEnv().SESSION_SECRET).update("meli-scheduler-tick:v1").digest("base64url");
}

export function verifySchedulerToken(candidate: string | null): boolean {
  if (!candidate) return false;
  const expected = Buffer.from(schedulerToken());
  const given = Buffer.from(candidate);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Grava (se mudou) a URL e o token que o pg_cron usa para chamar o tick. */
export async function ensureSchedulerRegistration(sql: Sql): Promise<void> {
  const value = JSON.stringify({ url: new URL(TICK_PATH, getEnv().APP_BASE_URL).toString(), token: schedulerToken() });
  await sql.execute(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('meli_scheduler', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now() WHERE app_settings.value IS DISTINCT FROM EXCLUDED.value`,
    [value],
  );
}

function intervalFor(type: SyncJobType): number {
  const c = getMarketplaceConfig();
  return type === "LISTINGS_RECONCILE" ? c.listingSyncIntervalMin : type === "MISSED_FEEDS" ? c.missedFeedsIntervalMin : c.ordersRecoveryIntervalMin;
}

/** A rotina está vencida? (última execução iniciada há mais que o intervalo). */
export async function isDue(sql: Sql, type: SyncJobType): Promise<boolean> {
  const [row] = await sql.query<{ due: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM marketplace_sync_jobs WHERE type = $1::text
       AND started_at > now() - make_interval(mins => $2::int) - interval '20 seconds') AS due`,
    [type, intervalFor(type)],
  );
  return row?.due === true;
}

export interface SyncJobResult {
  id: string | null;
  type: SyncJobType;
  status: "COMPLETED" | "PARTIAL" | "FAILED" | "BUSY";
  processed: number;
  changed: number;
  failed: number;
  details: Record<string, unknown>;
  error?: string;
}

/** Executa uma rotina periódica registrando-a em marketplace_sync_jobs (com lease contra execuções simultâneas). */
/** Tempo máximo de trabalho de uma rotina disparada manualmente (as rotas manuais têm limite de 60 s). */
export const JOB_BUDGET_MS = 40_000;
/** Tick: a rota tem até 300 s (plano pago); 4 min de trabalho deixam folga e não sobrepõem o próximo tick (5 min). */
export const TICK_BUDGET_MS = 240_000;
/** Cada rotina periódica (pedidos, reconciliação, feeds perdidos) usa no máximo isto do tick. */
const TICK_JOB_BUDGET_MS = 60_000;
/** Reservado ao preço automático no fim do tick, quando ligado. */
const PRICE_RESERVE_MS = 60_000;
/**
 * Reservado ao ciclo da Nuvemshop no fim do tick, quando há loja conectada (não depende da conta ML).
 * Era 60 s: o passo de estoque ficava com o que sobrava dos webhooks/pedidos/preço e não terminava o cálculo.
 */
const NUVEMSHOP_RESERVE_MS = 100_000;
/** Tempo máximo da retenção do histórico por tick. */
const RETENTION_BUDGET_MS = 20_000;
/** Envio automático de pedidos à ADS: cada pedido consulta ML/Nuvemshop e a ADS; cada envio leva ~3–5 s. */
const AUTO_SEND_BUDGET_MS = 45_000;
/** Releitura automática da lista de anúncios da conta (inventário usado por estoque e preço). */
const INVENTORY_REFRESH_MIN = 60;
const INVENTORY_BUDGET_MS = 45_000;

/**
 * Mantém o inventário da conta atualizado sem botão: anúncios novos (publicados pelo integrador ou direto no
 * ML) entram na sincronização de estoque e preço. Roda a cada INVENTORY_REFRESH_MIN; uma varredura que não
 * coube no prazo continua no tick seguinte (itens relidos recentemente são pulados). Somente leitura no ML.
 */
async function refreshInventoryIfDue(sql: Sql, deadline: number): Promise<void> {
  const [row] = await sql.query<{ due: boolean }>(
    `SELECT (s.value IS NULL OR COALESCE((s.value->>'complete')::boolean, false) = false
             OR s.updated_at < now() - make_interval(mins => $1::int)) AS due
     FROM (SELECT 1) one LEFT JOIN app_settings s ON s.key = 'legacy_discovery_last'`,
    [INVENTORY_REFRESH_MIN],
  );
  if (!row?.due) return;
  const owner = randomUUID();
  if (!(await acquireLease(sql, owner, "legacy-discovery"))) return;
  try {
    await discoverLegacyListings(sql, { deadline: Math.min(deadline, Date.now() + INVENTORY_BUDGET_MS), refreshMinutes: INVENTORY_REFRESH_MIN - 10 });
  } finally {
    await releaseLease(sql, owner, "legacy-discovery").catch(() => undefined);
  }
}

export async function runSyncJob(sql: Sql, type: SyncJobType, trigger: Trigger, opts: { deadline?: number } = {}): Promise<SyncJobResult> {
  const deadline = opts.deadline ?? Date.now() + JOB_BUDGET_MS;
  const owner = randomUUID();
  const lease = `ml-sync:${type}`;
  if (!(await acquireLease(sql, owner, lease))) return { id: null, type, status: "BUSY", processed: 0, changed: 0, failed: 0, details: {} };
  // Execução anterior que morreu sem finalizar.
  await sql.execute(
    `UPDATE marketplace_sync_jobs SET status = 'FAILED', finished_at = now(), error_message = 'Execução interrompida'
     WHERE type = $1::text AND status = 'RUNNING'`,
    [type],
  );
  const [{ id }] = await sql.query<{ id: string }>(`INSERT INTO marketplace_sync_jobs (type, trigger) VALUES ($1::text, $2::text) RETURNING id::text AS id`, [type, trigger]);
  let result: SyncJobResult;
  try {
    if (type === "LISTINGS_RECONCILE") {
      // Descoberta de anúncios sem vínculo: sempre no acionamento manual; no agendador, no máximo a cada hora.
      const r = await syncAllListings(sql, { source: "sync", jobId: id }, { deadline, discover: trigger === "manual" ? "force" : "auto" });
      const partial = r.failed > 0 || r.pending > 0 || r.discovery === "partial";
      result = { id, type, status: partial ? "PARTIAL" : "COMPLETED", processed: r.checked, changed: r.changed, failed: r.failed, details: { ...r } };
    } else if (type === "MISSED_FEEDS") {
      const r = await recoverMissedFeeds(sql, undefined, { deadline });
      const topicFailures = Object.keys(r.topicErrors).length;
      result = { id, type, status: topicFailures || r.skippedTopics.length ? "PARTIAL" : "COMPLETED", processed: r.fetched, changed: r.stored, failed: topicFailures, details: { ...r } };
    } else {
      const r = await recoverRecentOrders(sql, { deadline });
      result = { id, type, status: r.complete ? "COMPLETED" : "PARTIAL", processed: r.checked, changed: r.enqueued, failed: 0, details: { ...r } };
    }
  } catch (err) {
    const c = classifyError(err);
    result = { id, type, status: "FAILED", processed: 0, changed: 0, failed: 1, details: { code: c.code, auth: c.auth }, error: c.message };
    logger.error("Rotina periódica do Mercado Livre falhou", { type, jobId: id, code: c.code });
    if (c.auth || err instanceof MeliAuthError) await raiseAlert(sql, "meli_auth_failure", `Falha de autenticação no Mercado Livre durante ${type}: ${c.code}`, { type });
    else await raiseAlert(sql, `sync_failed:${type}`, `Rotina ${type} falhou: ${c.message}`, { type });
  } finally {
    await releaseLease(sql, owner, lease).catch(() => undefined);
  }
  await sql.execute(
    `UPDATE marketplace_sync_jobs SET status = $2::text, finished_at = now(), total_processed = $3::int, total_changed = $4::int,
       total_failed = $5::int, details = $6::jsonb, error_message = $7::text WHERE id = $1::uuid`,
    [id, result.status, result.processed, result.changed, result.failed, JSON.stringify(result.details), result.error ?? null],
  );
  return result;
}

/** Limpeza: JSON original de pedidos expirado (LGPD) e eventos antigos já concluídos. */
async function housekeeping(sql: Sql): Promise<void> {
  const cfg = getMarketplaceConfig();
  await sql.execute(`DELETE FROM marketplace_order_raw WHERE expires_at < now()`);
  // Dados fiscais do comprador seguem a mesma retenção do JSON original (LGPD).
  await sql.execute(`DELETE FROM marketplace_order_billing WHERE fetched_at < now() - make_interval(days => $1::int)`, [cfg.orderRawRetentionDays]);
  await sql.execute(
    `DELETE FROM marketplace_webhook_events WHERE status IN ('COMPLETED', 'IGNORED') AND received_at < now() - make_interval(days => $1::int)`,
    [cfg.eventRetentionDays],
  );
}

async function checkBacklog(sql: Sql): Promise<void> {
  const mins = getMarketplaceConfig().backlogAlertMinutes;
  const [row] = await sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM marketplace_webhook_events
     WHERE status IN ('PENDING', 'RETRYING', 'PROCESSING') AND received_at < now() - make_interval(mins => $1::int)`,
    [mins],
  );
  if (row && row.n > 0) await raiseAlert(sql, "event_backlog", `${row.n} evento(s) do Mercado Livre aguardando há mais de ${mins} minutos`, { count: row.n });
}

export interface TickResult {
  events: { processed: number; byStatus: Record<string, number> };
  jobs: SyncJobResult[];
}

export async function runTick(sql: Sql, trigger: Trigger): Promise<TickResult> {
  await sql.execute(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('meli_scheduler_last_tick', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ trigger, at: new Date().toISOString() })],
  );
  // Prazo total do tick: a função tem limite de 60 s; o que não couber fica para o próximo tick.
  const deadline = Date.now() + TICK_BUDGET_MS;
  const left = () => deadline - Date.now();
  await ensureSchedulerRegistration(sql).catch((err) => logger.warn("Falha ao registrar o agendador", { err }));
  // Um evento pode levar alguns segundos (pedido + envio): o orçamento é checado antes de cada um.
  // 10 s para a fila primeiro; o que sobrar do ciclo volta para ela no fim (depois de estoque e preço).
  const events = await processEvents({ sql, budgetMs: 10_000 });
  // Retenção do histórico das sincronizações: no começo do tick (no fim nunca sobra tempo), no máximo 1×/h;
  // a primeira limpeza grande continua nos ticks seguintes até terminar.
  await pruneSyncHistory(sql, { deadline: Date.now() + RETENTION_BUDGET_MS }).catch((err) => logger.warn("Falha na retenção do histórico", { err }));
  const jobs: SyncJobResult[] = [];
  // Sem conta conectada as rotinas não têm o que consultar; os eventos continuam guardados.
  const conn = await getStore().getCurrentConnection();
  const connected = conn?.status === "ACTIVE" && !!conn.refreshTokenEnc;
  for (const type of ["ORDERS_RECOVERY", "LISTINGS_RECONCILE", "MISSED_FEEDS"] as SyncJobType[]) {
    if (left() < 12_000) break;
    if (connected && (await isDue(sql, type))) jobs.push(await runSyncJob(sql, type, trigger, { deadline: Math.min(deadline, Date.now() + TICK_JOB_BUDGET_MS) }));
  }
  // Estoque: retentativas de atualizações já autorizadas e a automação (desligada por padrão; ver src/lib/stock).
  // O estoque recebe o tempo menos a reserva do preço (quando a automação de preço está ligada); se o estoque
  // terminar antes, o preço aproveita o resto.
  if (connected && left() > 75_000) {
    await refreshInventoryIfDue(sql, deadline - 30_000).catch((err) => logger.warn("Falha ao reler os anúncios da conta", { err }));
  }
  const ns = await getNuvemshopStore(sql).catch(() => null);
  const nsActive = ns?.connectionStatus === "ACTIVE";
  // O ML usa o prazo menos a reserva da Nuvemshop (o ciclo Nuvemshop roda no fim, com tempo garantido).
  const mlDeadline = nsActive ? deadline - NUVEMSHOP_RESERVE_MS : deadline;
  const mlLeft = () => mlDeadline - Date.now();
  if (connected && mlLeft() > 15_000) {
    const priceAuto = autoPriceState(await getPriceSettings(sql)).active;
    const reserve = Math.min(PRICE_RESERVE_MS, Math.floor(TICK_BUDGET_MS / 3));
    const stockDeadline = priceAuto ? mlDeadline - reserve : mlDeadline;
    await runStockSyncTick(sql, stockDeadline).catch((err) => logger.error("Falha na sincronização de estoque", { err }));
    // Várias rodadas de preço enquanto houver tempo (cada uma confere um lote; para quando tudo foi conferido).
    const priceCache: PriceTickCache = {};
    for (let round = 0; priceAuto && round < 8 && mlLeft() > 14_000; round++) {
      const r = await runAutoPriceSync(sql, { deadline: mlDeadline, cache: priceCache }).catch((err) => {
        logger.error("Falha na sincronização automática de preço", { err });
        return null;
      });
      if (!r?.ran) break;
    }
  }
  // Nuvemshop (Fase 2): webhooks, pedidos, preço, estoque e escritas. Falhas não afetam o restante do tick.
  if (nsActive && left() > 20_000) {
    await runNuvemshopTick(sql, deadline - 8_000).catch((err) => logger.error("Falha no ciclo Nuvemshop", { err }));
  }
  // Envio automático de pedidos à ADS (por enquanto só SIMULAÇÃO: nada é gravado na ADS; ver src/lib/ads/auto-send.ts).
  if (left() > 25_000) {
    await runAdsAutoSend(sql, { deadline: Math.min(deadline - 10_000, Date.now() + AUTO_SEND_BUDGET_MS) }).catch((err) =>
      logger.warn("Falha na simulação do envio automático de pedidos", { err }),
    );
  }
  // O tempo que sobrar vai para a fila (inclui eventos gerados pelas rotinas, como pedidos recuperados).
  if (left() > 10_000) {
    const more = await processEvents({ sql, budgetMs: left() - 8_000 });
    events.processed += more.processed;
  }
  await housekeeping(sql).catch((err) => logger.warn("Falha na limpeza periódica", { err }));
  await checkBacklog(sql).catch(() => undefined);
  return { events: { processed: events.processed, byStatus: events.byStatus }, jobs };
}

let tickRunner: (trigger: Trigger) => void = (trigger) =>
  after(() =>
    runTick(getSql(), trigger).then(
      () => undefined,
      (err) => logger.error("Erro no tick do agendador", { err }),
    ),
  );

/** Agenda um tick para depois da resposta HTTP atual. */
export function scheduleTick(trigger: Trigger): void {
  tickRunner(trigger);
}

/** Se o agendador externo não roda há mais de 10 minutos, executa um tick depois da resposta. */
export async function kickIfStale(sql: Sql): Promise<boolean> {
  try {
    const [row] = await sql.query<{ stale: boolean }>(
      `SELECT COALESCE((SELECT updated_at < now() - interval '10 minutes' FROM app_settings WHERE key = 'meli_scheduler_last_tick'), true) AS stale`,
    );
    if (!row?.stale) return false;
    // Marca antes para que várias visualizações simultâneas não disparem vários ticks.
    await sql.execute(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('meli_scheduler_last_tick', '{"trigger":"kick"}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    );
    scheduleTick("scheduler");
    return true;
  } catch (err) {
    logger.warn("Falha ao verificar o agendador", { err });
    return false;
  }
}

/** Somente testes. */
export function setTickRunnerForTesting(fn: ((trigger: Trigger) => void) | null) {
  if (process.env.NODE_ENV !== "test") throw new Error("setTickRunnerForTesting só pode ser usado em testes");
  tickRunner =
    fn ??
    ((trigger) =>
      after(() =>
        runTick(getSql(), trigger).then(
          () => undefined,
          (err) => logger.error("Erro no tick do agendador", { err }),
        ),
      ));
}
