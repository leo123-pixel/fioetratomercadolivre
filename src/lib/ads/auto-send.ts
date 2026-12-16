import "server-only";
import { z } from "zod";
import { logger } from "../logger";
import { raiseAlert } from "../marketplace/alerts";
import { fetchOrderBilling, getOrderBilling, validDocument, type StoredBilling } from "../marketplace/billing";
import { saleCancelledSql } from "../marketplace/order-status";
import { submissionJoin } from "../marketplace/orders";
import { buildNsAdsOrder, getNsBilling, lookupNsCustomer, nsCustomerContext, refreshNsOrderForAds, sendNsOrderToAds } from "../nuvemshop/ads-orders";
import { clientForConnectedStore, getConnectedStore } from "../nuvemshop/store";
import type { Sql } from "../sql";
import { getStockSettings } from "../stock/settings";
import { AdsWriteBlockedError, adsEnvironment } from "./client";
import { getAdsOrderSettings, type AdsOrderSettings, type SalesChannel } from "./commercial";
import { buildCustomerDraft, createAdsCustomer, createAdsCustomerFromBilling, getAdsCustomer, lookupAdsCustomer, type AdsCustomer, type CustomerDraft } from "./customers";
import { adsHoursState } from "./hours";
import { refreshGroupFromMl, resolveOrderGroup } from "./order-group";
import { buildAdsOrder, type Issue } from "./order-payload";
import { sendOrderToAds, SubmissionError } from "./order-submission";

/**
 * Envio automático de pedidos à ADS (Mercado Livre e Nuvemshop), por canal:
 * - SIMULATE: para cada pedido pago e ainda não enviado, faz o caminho do envio manual só com leituras (dados fiscais
 *   do comprador, cliente na ADS, montagem e validação) e registra o que faria. Em 02/12/2026 a simulação acertou os
 *   8 pedidos do ML que o operador enviou à mão depois (mesmo total, mesmo cadastro de cliente).
 * - SEND: além disso, envia de verdade os pedidos SEM NENHUM BLOQUEIO, com as mesmas funções do envio manual
 *   (createAdsCustomer / sendOrderToAds / sendNsOrderToAds): mesma validação, mesmo hash do payload, consulta do
 *   idExterno antes do POST (sem duplicar) e resultado incerto nunca reenviado. Bloqueados ficam para o operador.
 *   Falha ou resultado incerto suspende os envios do canal naquele ciclo e gera alerta. Ligar exige confirmação.
 */

export const AUTO_SEND_MODES = ["OFF", "SIMULATE", "SEND"] as const;
export type AutoSendMode = (typeof AUTO_SEND_MODES)[number];
export type AutoSendDecision = "WOULD_SEND" | "WOULD_CREATE_CUSTOMER" | "BLOCKED" | "ERROR" | "SENT" | "SEND_FAILED" | "SEND_UNKNOWN";
/** Frase exigida para ligar o envio real de um canal. */
export const AUTO_SEND_CONFIRMATION = "ENVIAR AUTOMATICAMENTE";
const ACTOR = "system:auto-send";

export class AutoSendError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AutoSendError";
  }
}

const channelSchema = z.object({ mode: z.enum(AUTO_SEND_MODES) });
const settingsSchema = z.object({
  mercadolivre: channelSchema.default({ mode: "OFF" }),
  nuvemshop: channelSchema.default({ mode: "OFF" }),
  /** Espera depois da criação do pedido: o ML junta o carrinho (pack) e cancelamentos imediatos não viram envio. */
  delayMinutes: z.number().int().min(0).max(1440).default(15),
  /** Pedidos avaliados por canal em cada tick (cada um consulta o ML/Nuvemshop e a ADS). */
  maxPerTick: z.number().int().min(1).max(50).default(10),
  /** Só pedidos criados nos últimos N dias. */
  lookbackDays: z.number().int().min(1).max(30).default(3),
  /** Envios reais por canal em cada tick (modo SEND); o resto fica para o próximo ciclo. */
  maxSendsPerTick: z.number().int().min(1).max(20).default(5),
});
export type AutoSendSettings = z.infer<typeof settingsSchema>;

export const autoSendPatchSchema = z
  .object({
    mercadolivre: channelSchema.optional(),
    nuvemshop: channelSchema.optional(),
    delayMinutes: z.number().int().min(0).max(1440).optional(),
    maxPerTick: z.number().int().min(1).max(50).optional(),
    lookbackDays: z.number().int().min(1).max(30).optional(),
    maxSendsPerTick: z.number().int().min(1).max(20).optional(),
    /** Obrigatória ao ligar o envio real (AUTO_SEND_CONFIRMATION). */
    confirmation: z.string().max(60).optional(),
  })
  .strict();

const KEY = "ads_auto_send";

export async function getAutoSendSettings(sql: Sql): Promise<AutoSendSettings> {
  const [row] = await sql.query<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  const parsed = settingsSchema.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : settingsSchema.parse({});
}

export async function updateAutoSendSettings(sql: Sql, patch: z.infer<typeof autoSendPatchSchema>, actor: string): Promise<AutoSendSettings> {
  const current = await getAutoSendSettings(sql);
  const { confirmation, ...changes } = patch;
  const enabling = (["mercadolivre", "nuvemshop"] as const).filter((c) => changes[c]?.mode === "SEND" && current[c].mode !== "SEND");
  if (enabling.length && confirmation?.trim().toUpperCase() !== AUTO_SEND_CONFIRMATION) {
    throw new AutoSendError("confirmation_required", `Para ligar o envio real à ADS, digite ${AUTO_SEND_CONFIRMATION}`);
  }
  const next = settingsSchema.parse({ ...current, ...changes });
  await sql.execute(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify(next)],
  );
  logger.info("Envio automático à ADS: configuração alterada", { actor, before: current, after: next });
  return next;
}

interface Verdict {
  decision: AutoSendDecision;
  issues: Issue[];
}

/**
 * O que o envio automático faria com o resultado da validação. Só sai sozinho o pedido sem nenhum bloqueio; o único
 * bloqueio que o automático resolve é o cliente inexistente na ADS, e só com o cadastro completo (inclusive o
 * município pelo código IBGE) — senão, fica para o operador.
 */
export async function verdictOf(ok: boolean, issues: Issue[], customer: AdsCustomer | null, draft: () => Promise<CustomerDraft | null>): Promise<Verdict> {
  if (ok) return { decision: "WOULD_SEND", issues };
  const blocking = issues.filter((i) => i.blocking);
  if (blocking.length && blocking.every((i) => i.code === "customer_not_identified") && customer?.status === "NOT_FOUND") {
    const d = await draft().catch(() => null);
    if (d && !d.missing.length && d.city) return { decision: "WOULD_CREATE_CUSTOMER", issues };
    const missing = d ? [...d.missing, ...(d.city ? [] : ["município (código IBGE)"])] : [];
    return {
      decision: "BLOCKED",
      issues: [...issues, { code: "customer_draft_incomplete", message: missing.length ? `Cadastro do cliente incompleto: ${missing.join(", ")}` : "Não foi possível montar o cadastro do cliente", blocking: true }],
    };
  }
  return { decision: "BLOCKED", issues };
}

interface ResultRow {
  channel: SalesChannel;
  environment: string;
  externalId: string;
  orderRefs: string[];
  label: string | null;
  /** SEND só quando o envio real foi tentado; avaliação (ou envio adiado) = SIMULATE. */
  mode: "SIMULATE" | "SEND";
  decision: AutoSendDecision;
  issues: Issue[];
  total: number | null;
  customerStatus: string | null;
  adsPedidoId?: number | null;
  /** ML: pedido principal do pack (comprador, cliente e envio). */
  lead?: string;
  /** Nuvemshop: dados do comprador (cadastro do cliente). */
  billing?: StoredBilling | null;
}

async function saveResult(sql: Sql, r: ResultRow): Promise<void> {
  await sql.execute(
    `INSERT INTO ads_auto_send_results (channel, environment, external_id, order_refs, order_label, mode, decision, issues, total, customer_status, ads_pedido_id, evaluated_at)
     VALUES ($1, $2, $3, $4::text[], $5, $10, $6, $7::jsonb, $8::numeric, $9, $11::int, now())
     ON CONFLICT (channel, environment, external_id) DO UPDATE SET order_refs = EXCLUDED.order_refs, order_label = EXCLUDED.order_label,
       mode = EXCLUDED.mode, decision = EXCLUDED.decision, issues = EXCLUDED.issues, total = EXCLUDED.total,
       customer_status = EXCLUDED.customer_status, ads_pedido_id = EXCLUDED.ads_pedido_id, evaluated_at = now()`,
    [r.channel, r.environment, r.externalId, r.orderRefs, r.label, r.decision, JSON.stringify(r.issues), r.total, r.customerStatus, r.mode, r.adsPedidoId ?? null],
  );
}

/** Cliente já identificado no cache local; senão consulta a ADS (somente GET). */
async function ensureCustomerLooked(sql: Sql, billing: StoredBilling | null, lookup: (doc: string) => Promise<unknown>): Promise<void> {
  const doc = billing?.docNumber;
  if (!doc || !validDocument(doc)) return;
  const cached = await getAdsCustomer(sql, doc);
  if (cached && (cached.status === "FOUND" || cached.status === "CREATED")) return;
  await lookup(doc);
}

/**
 * Reavaliação: pedido sem resultado; ou mudou depois da última avaliação; ou ficou bloqueado/com erro há mais de
 * 30 min (o operador pode ter corrigido vínculo, configuração ou cliente). Aprovados ficam até o pedido mudar, desde
 * que avaliados no modo atual: ao ligar o envio real, os aprovados na simulação voltam para serem enviados. Envio com
 * falha ou incerto não é repetido sozinho (o operador resolve pelo pedido).
 */
const STALE_RESULT = (channel: string, refExpr: string, updatedExpr: string, modeParam: string) => `NOT EXISTS (
  SELECT 1 FROM ads_auto_send_results r WHERE r.channel = '${channel}' AND r.environment = $1 AND ${refExpr} = ANY(r.order_refs)
    AND r.evaluated_at > ${updatedExpr}
    AND (r.decision IN ('SENT', 'SEND_FAILED', 'SEND_UNKNOWN')
         OR (r.decision IN ('WOULD_SEND', 'WOULD_CREATE_CUSTOMER') AND r.mode = ${modeParam}::text)
         OR (r.decision IN ('BLOCKED', 'ERROR') AND r.evaluated_at > now() - interval '30 minutes')))`;

const resultMode = (mode: AutoSendMode) => (mode === "SEND" ? "SEND" : "SIMULATE");

async function mlCandidates(sql: Sql, env: string, s: AutoSendSettings, mode: AutoSendMode): Promise<string[]> {
  return (
    await sql.query<{ id: string }>(
      `SELECT o.id::text AS id FROM marketplace_order_inbox o ${submissionJoin("$1")}
       WHERE sub.status IS NULL
         AND o.ads_import_status IN ('READY_FOR_ADS', 'READY_FOR_MAPPING')
         AND (o.order_status = 'paid' OR o.payment_status = 'approved')
         AND NOT ${saleCancelledSql("o")}
         AND COALESCE(o.date_created, o.received_at) > now() - make_interval(days => $2::int)
         AND COALESCE(o.date_created, o.received_at) < now() - make_interval(mins => $3::int)
         AND ${STALE_RESULT("mercadolivre", "o.id::text", "o.updated_at", "$5")}
       ORDER BY COALESCE(o.date_created, o.received_at), o.id LIMIT $4::int`,
      [env, s.lookbackDays, s.delayMinutes, s.maxPerTick, resultMode(mode)],
    )
  ).map((r) => r.id);
}

async function nsCandidates(sql: Sql, env: string, storeId: string, s: AutoSendSettings, mode: AutoSendMode): Promise<string[]> {
  return (
    await sql.query<{ id: string }>(
      `SELECT o.order_id::text AS id FROM nuvemshop_orders o
       WHERE o.store_id = $5 AND o.payment_status = 'paid' AND COALESCE(o.status, '') <> 'cancelled' AND o.cancelled_at IS NULL
         AND o.ads_confirmed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM nuvemshop_ads_submissions x WHERE x.store_id = o.store_id AND x.order_id = o.order_id
                         AND x.environment = $1 AND x.status IN ('SENT', 'SENDING', 'UNKNOWN'))
         AND COALESCE(o.remote_created_at, o.created_at) > now() - make_interval(days => $2::int)
         AND COALESCE(o.remote_created_at, o.created_at) < now() - make_interval(mins => $3::int)
         AND ${STALE_RESULT("nuvemshop", "o.order_id::text", "o.updated_at", "$6")}
       ORDER BY COALESCE(o.remote_created_at, o.created_at), o.order_id LIMIT $4::int`,
      [env, s.lookbackDays, s.delayMinutes, s.maxPerTick, storeId, resultMode(mode)],
    )
  ).map((r) => r.id);
}

async function evaluateMl(sql: Sql, env: string, id: string, settings: AdsOrderSettings | null, mode: AutoSendMode): Promise<ResultRow> {
  // O comprador e o cliente ficam no pedido principal do pack; a montagem resolve o pack a partir de qualquer membro.
  const group = await resolveOrderGroup(sql, id, { verify: false });
  // Envio real: a avaliação usa a situação atual no ML (cancelado depois da última leitura não cadastra cliente nem
  // é enviado). O envio em si relê de novo logo antes do POST (sendOrderToAds).
  if (mode === "SEND") await refreshGroupFromMl(sql, group);
  const lead = group.leadId;
  let billing = await getOrderBilling(sql, lead);
  if (!billing) billing = await fetchOrderBilling(sql, lead);
  await ensureCustomerLooked(sql, billing, (doc) => lookupAdsCustomer(sql, doc, lead));
  const built = await buildAdsOrder(sql, id, { settings });
  const v = await verdictOf(built.ok, built.issues, built.customer, () => (built.billing ? buildCustomerDraft(built.billing, settings, { sql, orderInboxId: lead }) : Promise.resolve(null)));
  return {
    channel: "mercadolivre",
    environment: env,
    externalId: built.externalId,
    orderRefs: built.group.memberIds,
    label: built.group.isPack ? built.group.packId : built.marketplaceOrderId,
    mode: "SIMULATE",
    decision: v.decision,
    issues: v.issues,
    total: built.totals.adsTotal,
    customerStatus: built.customer?.status ?? null,
    lead,
  };
}

async function evaluateNs(sql: Sql, env: string, storeId: string, orderId: string, settings: AdsOrderSettings | null, client: () => Promise<Parameters<typeof refreshNsOrderForAds>[1]>): Promise<ResultRow> {
  let billing = await getNsBilling(sql, storeId, orderId);
  // Pedido que chegou pelo webhook não traz o comprador: lê o pedido completo na loja (o mesmo "Reler pedido").
  if (!billing) billing = (await refreshNsOrderForAds(sql, await client(), storeId, orderId)).billing;
  await ensureCustomerLooked(sql, billing, () => lookupNsCustomer(sql, storeId, orderId));
  const built = await buildNsAdsOrder(sql, storeId, orderId, { settings });
  const ctx = nsCustomerContext(sql, storeId, orderId);
  const v = await verdictOf(built.ok, built.issues, built.customer, () =>
    built.billing ? buildCustomerDraft(built.billing, settings, { sql, saveCity: ctx.saveCity, channelLabel: ctx.channelLabel }) : Promise.resolve(null),
  );
  return {
    channel: "nuvemshop",
    environment: env,
    externalId: built.externalId,
    orderRefs: [orderId],
    label: built.number,
    mode: "SIMULATE",
    decision: v.decision,
    issues: v.issues,
    total: built.totals.adsTotal,
    customerStatus: built.customer?.status ?? null,
    billing: built.billing,
  };
}

function errorRow(channel: SalesChannel, env: string, ref: string, err: unknown): ResultRow {
  const message = err instanceof Error ? err.message.slice(0, 300) : "Erro inesperado";
  return {
    channel,
    environment: env,
    // Sem idExterno (a montagem falhou antes): chave pelo pedido, substituída quando a avaliação passar.
    externalId: `${channel === "mercadolivre" ? "inbox" : "ns"}:${ref}`,
    orderRefs: [ref],
    label: null,
    mode: "SIMULATE",
    decision: "ERROR",
    issues: [{ code: "evaluation_error", message, blocking: true }],
    total: null,
    customerStatus: null,
  };
}

/** Resultado do envio (a mesma submissão do envio manual) → decisão registrada. */
function fromSubmission(row: ResultRow, sub: { status: string; adsPedidoId: number | null; lastError: string | null }): ResultRow {
  if (sub.status === "SENT") return { ...row, mode: "SEND", decision: "SENT", adsPedidoId: sub.adsPedidoId };
  if (sub.status === "FAILED") return { ...row, mode: "SEND", decision: "SEND_FAILED", issues: [...row.issues, { code: "send_failed", message: sub.lastError ?? "A ADS recusou o pedido", blocking: true }] };
  return {
    ...row,
    mode: "SEND",
    decision: "SEND_UNKNOWN",
    issues: [...row.issues, { code: "send_unknown", message: sub.lastError ?? "Resultado do envio incerto: confira na ADS pelo idExterno (nunca é reenviado sozinho)", blocking: true }],
  };
}

/** Erro lançado no envio real. Antes do POST (validação, payload mudou) = bloqueado; envio em andamento/incerto = incerto. */
function sendErrorRow(row: ResultRow, err: unknown): ResultRow {
  const message = err instanceof Error ? err.message.slice(0, 300) : "Erro inesperado";
  if (err instanceof SubmissionError && (err.code === "needs_reconcile" || err.code === "in_progress")) {
    return { ...row, mode: "SEND", decision: "SEND_UNKNOWN", issues: [...row.issues, { code: err.code, message, blocking: true }] };
  }
  if (err instanceof SubmissionError && (err.code === "not_valid" || err.code === "payload_changed" || err.code === "member_already_sent" || err.code === "refresh_failed")) {
    return { ...row, mode: "SEND", decision: "BLOCKED", issues: [...row.issues, { code: err.code, message, blocking: true }] };
  }
  return { ...row, mode: "SEND", decision: "ERROR", issues: [...row.issues, { code: err instanceof AdsWriteBlockedError ? "write_blocked" : "send_error", message, blocking: true }] };
}

/** Cliente inexistente: cadastra (mesma função do botão "Cadastrar cliente"). Não concluído = fica para o operador. */
function customerFailed(row: ResultRow, c: AdsCustomer): ResultRow | null {
  if (c.status === "CREATED" || c.status === "FOUND") return null;
  return {
    ...row,
    mode: "SEND",
    decision: "BLOCKED",
    customerStatus: c.status,
    issues: [...row.issues, { code: "customer_create_failed", message: `Cadastro do cliente na ADS não concluído: ${c.lastError ?? c.status}`, blocking: true }],
  };
}

async function sendMl(sql: Sql, row: ResultRow, settings: AdsOrderSettings | null): Promise<ResultRow> {
  const lead = row.lead!;
  if (row.decision === "WOULD_CREATE_CUSTOMER") {
    const failed = customerFailed(row, await createAdsCustomer(sql, lead, settings, ACTOR));
    if (failed) return failed;
  }
  const built = await buildAdsOrder(sql, lead, { settings });
  const customerStatus = built.customer?.status ?? row.customerStatus;
  if (!built.ok || !built.payloadHash) return { ...row, mode: "SEND", decision: "BLOCKED", issues: built.issues, customerStatus };
  return fromSubmission({ ...row, customerStatus }, await sendOrderToAds(sql, lead, { payloadHash: built.payloadHash, requestedBy: ACTOR }));
}

async function sendNs(sql: Sql, storeId: string, orderId: string, row: ResultRow, settings: AdsOrderSettings | null): Promise<ResultRow> {
  if (row.decision === "WOULD_CREATE_CUSTOMER") {
    const billing = row.billing ?? (await getNsBilling(sql, storeId, orderId));
    const failed = customerFailed(row, await createAdsCustomerFromBilling(sql, billing, settings, ACTOR, nsCustomerContext(sql, storeId, orderId)));
    if (failed) return failed;
  }
  const built = await buildNsAdsOrder(sql, storeId, orderId, { settings });
  const customerStatus = built.customer?.status ?? row.customerStatus;
  if (!built.ok || !built.payloadHash) return { ...row, mode: "SEND", decision: "BLOCKED", issues: built.issues, customerStatus };
  return fromSubmission({ ...row, customerStatus }, await sendNsOrderToAds(sql, storeId, orderId, { payloadHash: built.payloadHash, requestedBy: ACTOR }));
}

const CHANNEL_LABEL: Record<SalesChannel, string> = { mercadolivre: "Mercado Livre", nuvemshop: "Nuvemshop" };

/**
 * Percorre os candidatos de um canal: avalia e, no modo SEND, envia os aprovados até o limite do ciclo. Uma falha ou
 * resultado incerto suspende os envios do canal até o próximo ciclo (os demais só são avaliados) e gera alerta.
 */
async function runChannel(
  sql: Sql,
  channel: SalesChannel,
  mode: AutoSendMode,
  s: AutoSendSettings,
  ids: string[],
  timeLeft: () => number,
  fns: { evaluate: (id: string) => Promise<ResultRow>; send: (id: string, row: ResultRow) => Promise<ResultRow>; error: (id: string, err: unknown) => ResultRow },
): Promise<{ evaluated: number; sent: number }> {
  let evaluated = 0;
  let sent = 0;
  let attempts = 0;
  let halted = false;
  for (const id of ids) {
    if (timeLeft() < 5_000) break;
    let row = await fns.evaluate(id).catch((err) => fns.error(id, err));
    const approved = row.decision === "WOULD_SEND" || row.decision === "WOULD_CREATE_CUSTOMER";
    // Envio adiado (limite do ciclo, pouco tempo ou envios suspensos): fica registrado como avaliação e volta no próximo ciclo.
    if (mode === "SEND" && approved && !halted && attempts < s.maxSendsPerTick && timeLeft() > 10_000) {
      attempts++;
      const evaluatedRow = row;
      row = await fns.send(id, evaluatedRow).catch((err) => sendErrorRow(evaluatedRow, err));
      if (row.decision === "SENT") sent++;
      else if (row.decision !== "BLOCKED") {
        halted = true;
        const why = row.issues.at(-1)?.message ?? row.decision;
        await raiseAlert(sql, `ADS_AUTO_SEND_${row.decision}`, `Envio automático à ADS (${CHANNEL_LABEL[channel]}) interrompido no pedido ${row.label ?? id}: ${why}`, {
          channel,
          externalId: row.externalId,
          decision: row.decision,
        });
      }
    }
    await clearErrorRow(sql, row, id);
    await saveResult(sql, row);
    evaluated++;
  }
  return { evaluated, sent };
}

export interface AutoSendTickResult {
  ran: boolean;
  reason: string | null;
  evaluated: { mercadolivre: number; nuvemshop: number };
  sent: { mercadolivre: number; nuvemshop: number };
}

/** Chamado pelo agendador. Só roda com algum canal ligado e dentro do horário da ADS (consulta e grava na ADS). */
export async function runAdsAutoSend(sql: Sql, opts: { deadline: number; order?: SalesChannel[] }): Promise<AutoSendTickResult> {
  const evaluated = { mercadolivre: 0, nuvemshop: 0 };
  const sent = { mercadolivre: 0, nuvemshop: 0 };
  const s = await getAutoSendSettings(sql);
  if (s.mercadolivre.mode === "OFF" && s.nuvemshop.mode === "OFF") return { ran: false, reason: "Envio automático desligado", evaluated, sent };
  let env: string;
  try {
    env = adsEnvironment().environment;
  } catch {
    return { ran: false, reason: "ADS não configurada", evaluated, sent };
  }
  const hours = adsHoursState(await getStockSettings(sql));
  if (!hours.open) return { ran: false, reason: hours.reason, evaluated, sent };
  const timeLeft = () => opts.deadline - Date.now();

  const runMl = async () => {
    if (s.mercadolivre.mode === "OFF" || timeLeft() < 5_000) return;
    const settings = await getAdsOrderSettings(sql, "mercadolivre");
    const r = await runChannel(sql, "mercadolivre", s.mercadolivre.mode, s, await mlCandidates(sql, env, s, s.mercadolivre.mode), timeLeft, {
      evaluate: (id) => evaluateMl(sql, env, id, settings, s.mercadolivre.mode),
      send: (_id, row) => sendMl(sql, row, settings),
      error: (id, err) => errorRow("mercadolivre", env, id, err),
    });
    evaluated.mercadolivre = r.evaluated;
    sent.mercadolivre = r.sent;
  };
  const runNs = async () => {
    if (s.nuvemshop.mode === "OFF" || timeLeft() < 5_000) return;
    const store = await getConnectedStore(sql).catch(() => null);
    if (store?.connectionStatus !== "ACTIVE") return;
    const settings = await getAdsOrderSettings(sql, "nuvemshop");
    let conn: Awaited<ReturnType<typeof clientForConnectedStore>> | null = null;
    const client = async () => (conn ??= await clientForConnectedStore(sql)).client;
    const r = await runChannel(sql, "nuvemshop", s.nuvemshop.mode, s, await nsCandidates(sql, env, store.storeId, s, s.nuvemshop.mode), timeLeft, {
      evaluate: (id) => evaluateNs(sql, env, store.storeId, id, settings, client),
      send: (id, row) => sendNs(sql, store.storeId, id, row, settings),
      error: (id, err) => errorRow("nuvemshop", env, id, err),
    });
    evaluated.nuvemshop = r.evaluated;
    sent.nuvemshop = r.sent;
  };
  // Ordem alternada a cada ciclo de 5 min: com fila no Mercado Livre, a Nuvemshop não fica sem vez (02/12/2026, os
  // pedidos 1379–1383 esperaram vários ciclos enquanto o ML usava todo o tempo da etapa).
  const nsFirst = opts.order ? opts.order[0] === "nuvemshop" : Math.floor(Date.now() / 300_000) % 2 === 1;
  for (const run of nsFirst ? [runNs, runMl] : [runMl, runNs]) await run();
  // Histórico curto: serve para conferir os pedidos recentes (o envio em si fica nas tabelas de envio).
  await sql.execute(`DELETE FROM ads_auto_send_results WHERE evaluated_at < now() - interval '30 days'`);
  return { ran: true, reason: null, evaluated, sent };
}

/** Avaliação que passou depois de um erro: remove a linha de erro (chave provisória) do mesmo pedido. */
async function clearErrorRow(sql: Sql, row: ResultRow, ref: string): Promise<void> {
  if (row.decision === "ERROR") return;
  await sql.execute(`DELETE FROM ads_auto_send_results WHERE channel = $1 AND environment = $2 AND decision = 'ERROR' AND external_id = $3`, [
    row.channel,
    row.environment,
    `${row.channel === "mercadolivre" ? "inbox" : "ns"}:${ref}`,
  ]);
}

export interface AutoSendResultView {
  channel: SalesChannel;
  externalId: string;
  orderRefs: string[];
  label: string | null;
  mode: "SIMULATE" | "SEND";
  decision: AutoSendDecision;
  issues: Issue[];
  total: string | null;
  customerStatus: string | null;
  evaluatedAt: Date;
  /** Envio que existe hoje para o pedido (automático ou feito à mão depois da simulação). */
  sentStatus: string | null;
  adsPedidoId: number | null;
  sentBy: string | null;
}

/** Resultados do envio automático (mais recentes primeiro), com o envio que existir para o mesmo pedido. */
export async function listAutoSendResults(sql: Sql, opts: { channel?: SalesChannel; decision?: AutoSendDecision; limit?: number } = {}) {
  let env: string | null = null;
  try {
    env = adsEnvironment().environment;
  } catch {
    /* ADS não configurada: lista vazia */
  }
  const rows = await sql.query<AutoSendResultView>(
    `SELECT r.channel, r.external_id AS "externalId", r.order_refs AS "orderRefs", r.order_label AS label, r.mode, r.decision, r.issues,
            r.total::text AS total, r.customer_status AS "customerStatus", r.evaluated_at AS "evaluatedAt",
            COALESCE(ml.status, ns.status) AS "sentStatus", COALESCE(ml.ads_pedido_id, ns.ads_pedido_id, r.ads_pedido_id) AS "adsPedidoId",
            COALESCE(ml.requested_by, ns.requested_by) AS "sentBy"
     FROM ads_auto_send_results r
     LEFT JOIN LATERAL (SELECT s.status, s.ads_pedido_id, s.requested_by FROM ads_order_submissions s
                        WHERE r.channel = 'mercadolivre' AND s.environment = r.environment AND s.status IN ('SENT', 'SENDING', 'UNKNOWN')
                          AND s.order_id::text = ANY(r.order_refs) ORDER BY s.created_at LIMIT 1) ml ON true
     LEFT JOIN LATERAL (SELECT s.status, s.ads_pedido_id, s.requested_by FROM nuvemshop_ads_submissions s
                        WHERE r.channel = 'nuvemshop' AND s.environment = r.environment AND s.status IN ('SENT', 'SENDING', 'UNKNOWN')
                          AND s.order_id::text = ANY(r.order_refs) ORDER BY s.created_at LIMIT 1) ns ON true
     WHERE r.environment = $1 AND ($2::text IS NULL OR r.channel = $2) AND ($3::text IS NULL OR r.decision = $3)
     ORDER BY r.evaluated_at DESC LIMIT $4::int`,
    [env, opts.channel ?? null, opts.decision ?? null, Math.min(500, opts.limit ?? 200)],
  );
  const counts = await sql.query<{ channel: SalesChannel; decision: AutoSendDecision; n: number }>(
    `SELECT channel, decision, count(*)::int AS n FROM ads_auto_send_results WHERE environment = $1 GROUP BY 1, 2`,
    [env],
  );
  return { environment: env, rows, counts };
}
