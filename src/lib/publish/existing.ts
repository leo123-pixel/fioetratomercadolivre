import type { Sql } from "../sql";

/**
 * Anúncios que já existem no Mercado Livre para um produto ADS, para evitar anúncio duplicado.
 *
 * Fontes (somente leitura do banco; nada é consultado no ML aqui):
 * - INTEGRATOR: publicado por este integrador (marketplace_listings vigente);
 * - LINKED: anúncio criado fora do integrador e vinculado ao produto (vinculação de legados);
 * - SKU: SELLER_SKU "ADS-<id>" no anúncio;
 * - GTIN: código de barras do anúncio igual ao EAN/DUN do produto;
 * - SUGGESTED: sugestão de vínculo do inventário (ex.: código do fabricante + marca).
 *
 * O inventário de anúncios da conta (legacy_listings) é relido periodicamente: um anúncio criado no ML
 * há poucos minutos pode ainda não aparecer. Encerrados/excluídos não contam.
 */
export type ExistingSource = "INTEGRATOR" | "LINKED" | "SKU" | "GTIN" | "SUGGESTED";

export interface ExistingListing {
  productId: number;
  itemId: string;
  variationId: string;
  variationLabel: string | null;
  title: string | null;
  status: string | null;
  permalink: string | null;
  price: string | null;
  source: ExistingSource;
  /** Rascunho do integrador que criou o anúncio (somente INTEGRATOR). */
  draftId: number | null;
}

export const EXISTING_SOURCE_LABEL: Record<ExistingSource, string> = {
  INTEGRATOR: "publicado pelo integrador",
  LINKED: "vinculado a este produto",
  SKU: "SKU do produto no anúncio",
  GTIN: "mesmo código de barras (EAN)",
  SUGGESTED: "provável (código do fabricante/marca)",
};

const EXISTING_SQL = `
WITH p AS (
  SELECT id, ads_product_id, NULLIF(ltrim(COALESCE(ean, ''), '0'), '') AS ean, NULLIF(ltrim(COALESCE(dun14, ''), '0'), '') AS dun
  FROM products WHERE id = ANY($1::int[])
), integ AS (
  SELECT ml.product_id, ml.marketplace_item_id AS item_id, '' AS variation_id, NULL::text AS variation_label,
         COALESCE(ml.remote_title, d.title, d.family_name) AS title, ml.status, ml.permalink, ml.price::text AS price,
         'INTEGRATOR' AS source, ml.listing_draft_id AS draft_id
  FROM marketplace_listings ml
  JOIN p ON p.id = ml.product_id
  JOIN listing_drafts d ON d.id = ml.listing_draft_id
  WHERE ml.status NOT IN ('closed', 'deleted')
), legacy AS (
  SELECT p.id AS product_id, ll.marketplace_item_id AS item_id, ll.variation_id, ll.variation_label, ll.title, ll.status, ll.permalink,
         ll.price::text AS price,
         CASE WHEN m.id IS NOT NULL THEN 'LINKED'
              WHEN ll.seller_sku = 'ADS-' || p.ads_product_id THEN 'SKU'
              WHEN EXISTS (SELECT 1 FROM unnest(ll.gtins) g WHERE ltrim(g, '0') IN (p.ean, p.dun)) THEN 'GTIN'
              ELSE 'SUGGESTED' END AS source,
         NULL::int AS draft_id
  FROM p
  JOIN legacy_listings ll ON ll.removed_at IS NULL AND COALESCE(ll.status, '') NOT IN ('closed', 'deleted')
  LEFT JOIN marketplace_product_mappings m ON m.active AND m.mapping_type = 'ITEM'
       AND m.marketplace_item_id = ll.marketplace_item_id AND m.variation_id = ll.variation_id
  WHERE (
          -- vínculo confirmado (anúncio de kit não conta como o mesmo produto)
          (m.product_id = p.id AND NOT EXISTS (SELECT 1 FROM marketplace_mapping_components c WHERE c.mapping_id = m.id))
          -- sem vínculo: evidências do inventário
       OR (m.id IS NULL AND (
              ll.suggested_product_id = p.id
           OR ll.seller_sku = 'ADS-' || p.ads_product_id
           OR EXISTS (SELECT 1 FROM unnest(ll.gtins) g WHERE ltrim(g, '0') IN (p.ean, p.dun))))
        )
    -- anúncios do próprio integrador já aparecem em "integ"
    AND NOT EXISTS (SELECT 1 FROM marketplace_listings x WHERE x.marketplace_item_id = ll.marketplace_item_id)
    AND NOT EXISTS (SELECT 1 FROM legacy_listing_rejections r
                    WHERE r.marketplace_item_id = ll.marketplace_item_id AND r.variation_id = ll.variation_id AND r.product_id = p.id)
)
SELECT product_id AS "productId", item_id AS "itemId", variation_id AS "variationId", variation_label AS "variationLabel",
       title, status, permalink, price, source, draft_id AS "draftId"
FROM (SELECT * FROM integ UNION ALL SELECT * FROM legacy) x
ORDER BY product_id,
         CASE source WHEN 'INTEGRATOR' THEN 0 WHEN 'LINKED' THEN 1 WHEN 'SKU' THEN 2 WHEN 'GTIN' THEN 3 ELSE 4 END,
         item_id, variation_id`;

/** Anúncios existentes por produto (produtos sem anúncio ficam fora do mapa). */
export async function findExistingListings(sql: Sql, productIds: number[]): Promise<Map<number, ExistingListing[]>> {
  const out = new Map<number, ExistingListing[]>();
  const ids = [...new Set(productIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return out;
  const rows = await sql.query<ExistingListing>(EXISTING_SQL, [ids]);
  for (const r of rows) {
    const list = out.get(r.productId) ?? [];
    list.push(r);
    out.set(r.productId, list);
  }
  return out;
}

/** Anúncios existentes de um produto, exceto o próprio anúncio do rascunho informado. */
export async function existingListingsFor(sql: Sql, productId: number, ownDraftId?: number): Promise<ExistingListing[]> {
  const list = (await findExistingListings(sql, [productId])).get(productId) ?? [];
  return ownDraftId ? list.filter((l) => l.draftId !== ownDraftId) : list;
}

/** Quando o inventário de anúncios da conta foi lido do ML pela última vez. */
export async function inventoryReadAt(sql: Sql): Promise<Date | null> {
  const [row] = await sql.query<{ updatedAt: Date }>(`SELECT updated_at AS "updatedAt" FROM app_settings WHERE key = 'legacy_discovery_last'`);
  return row?.updatedAt ?? null;
}

/** Texto curto para mensagens de erro/aviso: "MLB123 (ativo), MLB456 (pausado)". */
export function describeExisting(list: ExistingListing[]): string {
  const ids = [...new Set(list.map((l) => `${l.itemId}${l.status ? ` (${l.status})` : ""}`))];
  return ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` e mais ${ids.length - 5}` : "");
}
