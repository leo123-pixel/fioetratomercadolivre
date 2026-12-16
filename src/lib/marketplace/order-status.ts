export const ADS_STATUSES = ["RECEIVED", "PROCESSING", "READY_FOR_MAPPING", "READY_FOR_ADS", "BLOCKED", "ERROR"] as const;
export type AdsStatus = (typeof ADS_STATUSES)[number];

/**
 * Situação mostrada no painel: a preparação acima (derivada do Mercado Livre e recalculada a cada
 * leitura do pedido) substituída pelo envio à ADS quando há um envio vigente no ambiente atual —
 * do próprio pedido ou do pack inteiro. Calculada na consulta, não gravada.
 */
export const ADS_VIEW_STATUSES = [...ADS_STATUSES, "ADS_SENDING", "ADS_SENT", "ADS_SENT_CANCELLED"] as const;
export type AdsViewStatus = (typeof ADS_VIEW_STATUSES)[number];

/**
 * Envio cancelado no ML com o pedido ainda "pago" (16/12/2026: substatus network_unavailable, o ML cancelou o envio
 * segundos depois da venda porque não atende o destino; o pedido continua paid/approved na API e a venda aparece
 * cancelada no painel). Para a ADS vale como venda cancelada.
 */
export function shipmentCancelledReason(substatus: string | null | undefined): string {
  const why = substatus === "network_unavailable" ? " (rede de entrega indisponível para o destino)" : substatus ? ` (${substatus})` : "";
  return `Envio cancelado no Mercado Livre${why}: venda cancelada, não vai para a ADS`;
}

/** SQL: o envio do pedido `o` (marketplace_order_inbox) está cancelado no ML. */
export const shipmentCancelledSql = (o = "o") =>
  `EXISTS (SELECT 1 FROM marketplace_shipments sh_c WHERE sh_c.shipment_id = ${o}.shipment_id AND sh_c.status = 'cancelled')`;

/**
 * SQL: venda do ML cancelada — pedido cancelado/inválido OU envio cancelado com o pedido ainda "pago". Regra única
 * para estoque (compromissos e vendas não baixadas), envio à ADS, lista de pedidos e painel.
 */
export const saleCancelledSql = (o = "o") => `(COALESCE(${o}.order_status, '') IN ('cancelled', 'invalid') OR ${shipmentCancelledSql(o)})`;

/** Status de preparação para a ADS (não significa envio). */
export function adsStatusOf(o: { orderStatus: string | null; paymentStatus: string | null; mapping: string; unmapped: number; shipmentStatus?: string | null; shipmentSubstatus?: string | null }): { status: AdsStatus; reason: string | null } {
  if (o.orderStatus === "cancelled" || o.orderStatus === "invalid") return { status: "BLOCKED", reason: o.orderStatus === "cancelled" ? "Pedido cancelado no Mercado Livre" : "Pedido inválido no Mercado Livre" };
  if (o.shipmentStatus === "cancelled") return { status: "BLOCKED", reason: shipmentCancelledReason(o.shipmentSubstatus) };
  if (o.mapping !== "MAPPED") return { status: "READY_FOR_MAPPING", reason: `${o.unmapped} item(ns) sem produto ADS correspondente` };
  if (o.orderStatus === "paid" || o.paymentStatus === "approved") return { status: "READY_FOR_ADS", reason: null };
  return { status: "RECEIVED", reason: `Aguardando confirmação do pagamento (pedido: ${o.orderStatus ?? "?"}, pagamento: ${o.paymentStatus ?? "?"})` };
}

export function mappingStatusOf(total: number, unmapped: number): "MAPPED" | "PARTIAL" | "UNMAPPED" {
  if (!total) return "UNMAPPED";
  if (unmapped === 0) return "MAPPED";
  return unmapped === total ? "UNMAPPED" : "PARTIAL";
}
