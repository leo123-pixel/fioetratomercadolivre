import { describe, expect, it } from "vitest";
import { pruneSyncHistory } from "@/lib/maintenance/retention";
import { useTestDatabase } from "./helpers/pg";

/** Retenção do histórico de sincronização: só diagnóstico antigo sai; o que telas e rotinas leem fica. */
const t = useTestDatabase();
const sql = () => t.sql();
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const far = () => Date.now() + 60_000;

async function ids(table: string): Promise<string[]> {
  return (await sql().query<{ id: string }>(`SELECT id::text AS id FROM ${table} ORDER BY id`)).map((r) => r.id);
}

describe("Retenção do histórico de sincronização", () => {
  it("Nuvemshop: apaga decisões antigas, mantém a última de cada variante×tipo, as recentes e as ligadas a escrita por 30 dias", async () => {
    const [{ id: run }] = await sql().query<{ id: string }>(`INSERT INTO nuvemshop_sync_runs (kind, mode, trigger, requested_by) VALUES ('STOCK', 'AUTOMATIC', 'scheduler', 'teste') RETURNING id::text AS id`);
    const item = async (variant: number, kind: string, days: number, job: string | null = null) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO nuvemshop_sync_items (run_id, kind, store_id, nuvemshop_product_id, variant_id, decision, job_id, created_at)
           VALUES ($1::uuid, $2, 'S1', 1, $3, 'BLOCKED', $4::uuid, $5::timestamptz) RETURNING id::text AS id`,
          [run, kind, variant, job, ago(days)],
        )
      )[0].id;
    const oldA = await item(100, "STOCK", 10);
    const lastA = await item(100, "STOCK", 9); // a mais recente da variante, mesmo antiga: fica
    const oldPrice = await item(100, "PRICE", 10); // a última de PRICE: fica
    const oldB = await item(200, "STOCK", 5);
    const recentB = await item(200, "STOCK", 1);
    const withJob = await item(300, "STOCK", 10, "00000000-0000-4000-8000-000000000001");
    const withJobOld = await item(300, "STOCK", 40, "00000000-0000-4000-8000-000000000002");
    await item(300, "STOCK", 0);
    const r = await pruneSyncHistory(sql(), { deadline: far(), force: true });
    expect(r).toMatchObject({ ran: true, complete: true, deleted: { nuvemshop_sync_items: 3 } });
    const left = await ids("nuvemshop_sync_items");
    expect(left).toEqual(expect.arrayContaining([lastA, oldPrice, recentB, withJob]));
    for (const gone of [oldA, oldB, withJobOld]) expect(left).not.toContain(gone);
  });

  it("estoque ML: mantém a última por estoque, a última com modelo conhecido, as abertas e as ligadas a atualização", async () => {
    const [{ id: run }] = await sql().query<{ id: string }>(`INSERT INTO stock_sync_runs (mode, requested_by) VALUES ('AUTO', 'teste') RETURNING id::text AS id`);
    const prop = async (pool: string, days: number, o: { model?: string; status?: string } = {}) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO stock_sync_proposals (run_id, pool_key, marketplace_item_ids, stock_model, eligible, status, created_at)
           VALUES ($1::uuid, $2, ARRAY['MLB1'], $3, true, $4, $5::timestamptz) RETURNING id::text AS id`,
          [run, pool, o.model ?? "UP_SELLING_ITEM", o.status ?? "APPLIED", ago(days)],
        )
      )[0].id;
    const old1 = await prop("up:1", 20);
    const knownModel = await prop("up:1", 15); // última com modelo conhecido: fica
    const lastUnknown = await prop("up:1", 10, { model: "UNKNOWN", status: "SKIPPED" }); // última do estoque: fica
    const open = await prop("up:2", 20, { status: "PROPOSED" });
    const linked = await prop("up:2", 19);
    await sql().execute(`INSERT INTO stock_sync_jobs (proposal_id, pool_key, sync_mode, status, authorized_by, idempotency_key, target_quantity) VALUES ($1::bigint, 'up:2', 'AUTO', 'SUCCEEDED', 'teste', 'k1', 3)`, [linked]);
    const old2 = await prop("up:2", 18);
    const fiveDays = await prop("up:2", 5);
    const twoDays = await prop("up:2", 2); // passou de 1 dia: sai
    const recent = await prop("up:2", 0.5);
    const r = await pruneSyncHistory(sql(), { deadline: far(), force: true });
    expect(r.deleted.stock_sync_proposals).toBe(4);
    const left = await ids("stock_sync_proposals");
    expect(left).toEqual(expect.arrayContaining([knownModel, lastUnknown, open, linked, recent]));
    for (const gone of [old1, old2, fiveDays, twoDays]) expect(left).not.toContain(gone);
  });

  async function pool(key: string): Promise<string> {
    const [{ id: product }] = await sql().query<{ id: number }>(
      `INSERT INTO products (ads_product_id, name_original, inactive, raw_payload) VALUES ($1, 'PRODUTO', false, '{}'::jsonb) RETURNING id`,
      [Number(key.replace(/\D/g, ""))],
    );
    const [{ id: sku }] = await sql().query<{ id: string }>(
      `INSERT INTO inventory_skus (product_id, ads_product_id, sku_code) VALUES ($1, $1, $2) RETURNING id::text AS id`,
      [product, `ADS-${key}`],
    );
    const [{ id }] = await sql().query<{ id: string }>(
      `INSERT INTO inventory_pools (sku_id, product_id, warehouse_code, pool_key) VALUES ($1::bigint, $2::int, '01', $3) RETURNING id::text AS id`,
      [sku, product, key],
    );
    return id;
  }

  async function movement(poolId: string, type: string, days: number, key: string): Promise<string> {
    const [{ id }] = await sql().query<{ id: string }>(
      `INSERT INTO inventory_movements (event_type, pool_id, quantity, status, origin, responsibility, occurred_at, recorded_at, correlation_id, idempotency_key)
       VALUES ($1, $2::bigint, 1, 'RECORDED', $3, $4, $5::timestamptz, $5::timestamptz, 'teste', $6) RETURNING id::text AS id`,
      [type, poolId, type === "ADS_STOCK_SNAPSHOT" ? "ADS_SNAPSHOT" : "ML_ORDER_INBOX", type === "ADS_STOCK_SNAPSHOT" ? "OBSERVED" : "INTERNAL", ago(days), key],
    );
    return id;
  }

  it("Inventory Core: só leituras de saldo antigas saem do ledger; pedidos ficam; última leitura de cada estoque fica", async () => {
    const p1 = await pool("101");
    const p2 = await pool("102");
    const oldSnapMove = await movement(p1, "ADS_STOCK_SNAPSHOT", 10, "snap:a");
    const recentSnapMove = await movement(p1, "ADS_STOCK_SNAPSHOT", 3, "snap:b");
    const oldOrder = await movement(p1, "ORDER_RECEIVED", 60, "order:1");

    const snap = async (poolId: string, days: number) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO inventory_snapshots (pool_id, source, status, quantity, fetched_at, accepted, created_at)
           VALUES ($1::bigint, 'ADS_CACHE', 'KNOWN', 1, $2::timestamptz, true, $2::timestamptz) RETURNING id::text AS id`,
          [poolId, ago(days)],
        )
      )[0].id;
    const oldSnap = await snap(p1, 20);
    const recentSnap = await snap(p1, 2);
    const onlySnapP2 = await snap(p2, 30); // a única (última) do estoque: fica

    const outbox = async (status: string, days: number, key: string) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO inventory_outbox_events (aggregate_type, aggregate_id, event_type, payload, idempotency_key, status, created_at)
           VALUES ('inventory_pool', '1', 'QUOTA_CHANGED', '{}'::jsonb, $1, $2, $3::timestamptz) RETURNING id::text AS id`,
          [key, status, ago(days)],
        )
      )[0].id;
    const oldSuppressed = await outbox("SUPPRESSED_SHADOW", 10, "alloc:1");
    const oldPending = await outbox("PENDING", 10, "alloc:2");
    const recentSuppressed = await outbox("SUPPRESSED_SHADOW", 1, "alloc:3");

    const r = await pruneSyncHistory(sql(), { deadline: far(), force: true });
    expect(r).toMatchObject({ complete: true, deleted: { inventory_movements: 1, inventory_snapshots: 1, inventory_outbox_events: 1 } });
    expect(await ids("inventory_movements")).toEqual([recentSnapMove, oldOrder]);
    expect(await ids("inventory_movements")).not.toContain(oldSnapMove);
    expect(await ids("inventory_snapshots")).toEqual([recentSnap, onlySnapP2]);
    expect(await ids("inventory_snapshots")).not.toContain(oldSnap);
    expect(await ids("inventory_outbox_events")).toEqual([oldPending, recentSuppressed]);
    expect(await ids("inventory_outbox_events")).not.toContain(oldSuppressed);
  });

  it("gatilho do ledger: recusa UPDATE, DELETE de pedidos e de leituras de saldo recentes", async () => {
    const p = await pool("103");
    const order = await movement(p, "ORDER_RECEIVED", 60, "order:2");
    const recentSnap = await movement(p, "ADS_STOCK_SNAPSHOT", 3, "snap:c");
    const oldSnap = await movement(p, "ADS_STOCK_SNAPSHOT", 10, "snap:d");
    await expect(sql().execute(`DELETE FROM inventory_movements WHERE id = $1::bigint`, [order])).rejects.toThrow(/somente inclusão/);
    await expect(sql().execute(`DELETE FROM inventory_movements WHERE id = $1::bigint`, [recentSnap])).rejects.toThrow(/somente inclusão/);
    await expect(sql().execute(`UPDATE inventory_movements SET quantity = 2 WHERE id = $1::bigint`, [oldSnap])).rejects.toThrow(/somente inclusão/);
    expect(await sql().execute(`DELETE FROM inventory_movements WHERE id = $1::bigint`, [oldSnap])).toBe(1);
  });

  it("tentativas de estoque ML: saem depois de 30 dias", async () => {
    const [{ id: run }] = await sql().query<{ id: string }>(`INSERT INTO stock_sync_runs (mode, requested_by) VALUES ('AUTO', 'teste') RETURNING id::text AS id`);
    const [{ id: proposal }] = await sql().query<{ id: string }>(
      `INSERT INTO stock_sync_proposals (run_id, pool_key, marketplace_item_ids, stock_model, eligible, status) VALUES ($1::uuid, 'up:9', ARRAY['MLB9'], 'UP_SELLING_ITEM', true, 'APPLIED') RETURNING id::text AS id`,
      [run],
    );
    const [{ id: job }] = await sql().query<{ id: string }>(
      `INSERT INTO stock_sync_jobs (proposal_id, pool_key, sync_mode, status, authorized_by, idempotency_key, target_quantity) VALUES ($1::bigint, 'up:9', 'AUTO', 'SUCCEEDED', 'teste', 'k9', 3) RETURNING id::text AS id`,
      [proposal],
    );
    const attempt = async (days: number) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO stock_sync_attempts (job_id, operation, request, response, created_at) VALUES ($1::uuid, 'PUT', '{}'::jsonb, '{}'::jsonb, $2::timestamptz) RETURNING id::text AS id`,
          [job, ago(days)],
        )
      )[0].id;
    const old = await attempt(40);
    const recent = await attempt(10);
    const r = await pruneSyncHistory(sql(), { deadline: far(), force: true });
    expect(r.deleted.stock_sync_attempts).toBe(1);
    expect(await ids("stock_sync_attempts")).toEqual([recent]);
    expect(await ids("stock_sync_attempts")).not.toContain(old);
  });

  it("preço ML: preços aplicados e propostas em aberto ficam; a última de cada anúncio fica; o resto antigo sai", async () => {
    const [{ id: run }] = await sql().query<{ id: string }>(`INSERT INTO price_sync_runs (requested_by, price_table_code) VALUES ('teste', 'M') RETURNING id::text AS id`);
    const prop = async (item: string, days: number, status: string, applied = false) =>
      (
        await sql().query<{ id: string }>(
          `INSERT INTO price_sync_proposals (run_id, marketplace_item_id, price_table_code, eligible, status, applied_at, created_at)
           VALUES ($1::uuid, $2, 'M', true, $3, $4::timestamptz, $5::timestamptz) RETURNING id::text AS id`,
          [run, item, status, applied ? ago(days) : null, ago(days)],
        )
      )[0].id;
    const applied = await prop("MLB1", 30, "APPLIED", true);
    const inSync = await prop("MLB1", 20, "IN_SYNC");
    const open = await prop("MLB1", 15, "PROPOSED");
    const last = await prop("MLB1", 10, "IN_SYNC");
    const r = await pruneSyncHistory(sql(), { deadline: far(), force: true });
    expect(r.deleted.price_sync_proposals).toBe(1);
    expect(await ids("price_sync_proposals")).toEqual([applied, open, last].sort((a, b) => Number(a) - Number(b)));
    expect(await ids("price_sync_proposals")).not.toContain(inSync);
  });

  it("roda no máximo 1×/h; incompleta (sem tempo) continua no tick seguinte", async () => {
    const first = await pruneSyncHistory(sql(), { deadline: far() });
    expect(first.ran).toBe(true);
    expect((await pruneSyncHistory(sql(), { deadline: far() })).ran).toBe(false);
    const noTime = await pruneSyncHistory(sql(), { deadline: Date.now(), force: true });
    expect(noTime).toMatchObject({ ran: true, complete: false });
    expect((await pruneSyncHistory(sql(), { deadline: far() })).ran).toBe(true);
    const later = new Date(Date.now() + 61 * 60_000);
    expect((await pruneSyncHistory(sql(), { deadline: far(), now: later })).ran).toBe(true);
  });
});
