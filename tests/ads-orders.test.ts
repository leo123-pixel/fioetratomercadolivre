import { describe, expect, it, vi } from "vitest";
import { GET as adsStateRoute, POST as adsActionRoute } from "@/app/api/orders/[id]/ads/route";
import { POST as mappingsRoute } from "@/app/api/mappings/route";
import { AUTO_SEND_CONFIRMATION, getAutoSendSettings, runAdsAutoSend, updateAutoSendSettings } from "@/lib/ads/auto-send";
import { AdsWriteBlockedError } from "@/lib/ads/client";
import { saveAdsOrderSettings, settingsKey, type AdsOrderSettings } from "@/lib/ads/commercial";
import { createAdsCustomer, lookupAdsCustomer } from "@/lib/ads/customers";
import { buildAdsOrder, externalIdFor } from "@/lib/ads/order-payload";
import { reconcileSubmission, refreshAdsStatus, sendOrderToAds } from "@/lib/ads/order-submission";
import { fetchOrderBilling, parseBillingInfo, validDocument } from "@/lib/marketplace/billing";
import { saveMapping } from "@/lib/marketplace/mappings";
import { getOrder, listOrders, processOrder, processShipment } from "@/lib/marketplace/orders";
import { BASE, makeRequest } from "./helpers/fixtures";
import { adminCookies } from "./helpers/meli-mock";
import { order as mlOrder, SELLER } from "./helpers/meli-events-mock";
import { useTestDatabase } from "./helpers/pg";
import { seedConnection } from "./helpers/seed";

const t = useTestDatabase();
const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const HOM = "https://hom.adsapi.com.br";
const CPF = "52998224725";

const SETTINGS: AdsOrderSettings = {
  operacaoId: "01",
  canalId: "03",
  formaDePagamentoId: "05",
  prazoId: "001",
  representanteId: null,
  tabela: "F",
  categoriaItem: "N",
  freightMode: "none",
  discountMode: "none",
  itemPriceMode: "sale_price",
  dueDateBase: "payment_approved",
  customerSetorId: "01",
  customerClasseId: "02",
  customerDefaultPhone: "4133334444",
  customerDefaultEmail: null,
};

type AdsPost = { path: string; body: unknown };
interface World {
  orders: Map<string, Record<string, unknown>>;
  billing: Record<string, unknown>;
  clientes: { clienteId: number; cnpjCpf: string; setorId?: string; nome?: string }[];
  adsOrders: Map<string, number>;
  adsPosts: AdsPost[];
  adsGets: string[];
  mlCalls: { method: string; path: string }[];
  postMode: ("ok" | "timeout" | "400" | "500" | "timeout_created")[];
  nextPedido: number;
  /** Envios do ML (GET /shipments/{id}); sem cadastro = 404. */
  shipments: Map<string, Record<string, unknown>>;
  /** GET /packs/{id} do ML falha (indisponível). */
  packDown: boolean;
}

/** ML (somente leitura) + ADS simulados em um único fetch. Nenhuma rede real. */
function mockWorld(over: Partial<World> = {}): World {
  const w: World = {
    orders: new Map(),
    shipments: new Map(),
    billing: {
      buyer: {
        billing_info: {
          name: "Maria",
          last_name: "Silva",
          identification: { type: "CPF", number: CPF },
          address: { street_name: "Rua das Flores", street_number: "100", city_name: "São Paulo", state: { code: "BR-SP", name: "São Paulo" }, zip_code: "01001-000", neighborhood: "Centro" },
          taxes: { taxpayer_type: { description: "Consumidor Final" } },
        },
      },
    },
    clientes: [],
    adsOrders: new Map(),
    adsPosts: [],
    adsGets: [],
    mlCalls: [],
    postMode: [],
    nextPedido: 9001,
    packDown: false,
    ...over,
  };
  const json = (b: unknown, status = 200) => new Response(b === undefined ? null : JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.origin === "https://api.mercadolibre.com") {
        w.mlCalls.push({ method, path: url.pathname });
        if (method !== "GET") throw new Error(`Escrita no ML: ${method} ${url.pathname}`);
        const o = url.pathname.match(/^\/orders\/(\d+)$/);
        if (o) return w.orders.has(o[1]) ? json(w.orders.get(o[1])) : json({ message: "not found" }, 404);
        if (url.pathname.startsWith("/orders/billing-info/MLB/")) return json(w.billing);
        const pk = url.pathname.match(/^\/packs\/(\d+)$/);
        if (pk) {
          if (w.packDown) return json({ message: "erro" }, 500);
          const orders = [...w.orders.values()].filter((x) => String(x.pack_id) === pk[1]).map((x) => ({ id: x.id }));
          return orders.length ? json({ id: Number(pk[1]), status: "released", orders, shipment: { id: 48421550402 } }) : json({ message: "not found" }, 404);
        }
        const sh = url.pathname.match(/^\/shipments\/(\d+)$/);
        if (sh) return w.shipments.has(sh[1]) ? json(w.shipments.get(sh[1])) : json({ message: "not found" }, 404);
        return json({ message: "não simulado" }, 599);
      }
      if (url.origin === HOM || url.origin === "https://ads.test" || url.origin === "https://adsapi.com.br") {
        const path = url.pathname.replace(/^\/api\/v1\/\d+\//, "");
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "null"));
          w.adsPosts.push({ path, body });
          if (path === "clientes") {
            const id = 500 + w.clientes.length;
            w.clientes.push({ clienteId: id, cnpjCpf: body.cnpjCpf });
            return json({ clienteId: id }, 201);
          }
          if (path === "pedidos") {
            const mode = w.postMode.shift() ?? "ok";
            if (mode === "timeout") throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
            if (mode === "timeout_created") {
              w.adsOrders.set(body.idExterno, w.nextPedido++);
              throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
            }
            if (mode === "400") return json({ title: "One or more validation errors occurred.", errors: { Itens: ["Produto inexistente"] } }, 400);
            if (mode === "500") return json({ message: "erro interno" }, 500);
            const id = w.nextPedido++;
            w.adsOrders.set(body.idExterno, id);
            return json({ pedidoId: id }, 201);
          }
          return json({}, 404);
        }
        w.adsGets.push(path + url.search);
        if (path === "clientes") {
          const doc = url.searchParams.get("cnpjcpf");
          const items = doc ? w.clientes.filter((c) => c.cnpjCpf === doc) : w.clientes;
          return json({ items, page: 1, pageSize: 20, total: items.length, hasNext: false });
        }
        if (path === "cidades") return json([{ cidade_id: "1", descricao: "SAO PAULO", uf: "SP", codigoIbge: "3550308", datahora: "2020-01-01T00:00:00" }]);
        if (path === "prazos") return json([{ codigo: "001", descricao: "30 DIAS", parcelas: 1, parcela01: 30, inativo: false }]);
        if (path === "pedidos/status") return json([{ pedidoId: Number(url.searchParams.get("pedidoIds")), status: "Em analise", nf: 0 }]);
        const ext = path.match(/^pedidos\/(.+)$/);
        if (ext) return w.adsOrders.has(ext[1]) ? json({ pedidoId: w.adsOrders.get(ext[1]) }) : json({ title: "Not Found" }, 404);
        if (path === "operacoes") return json([{ codigo: "01", descricao: "VENDA", inativo: false }]);
        if (path === "origem-pedido") return json([{ origem_id: "03", descricao: "MARKETPLACE" }]);
        if (path === "formas-de-pagamento") return json([{ codigo: "05", descricao: "MERCADO PAGO", inativo: false }]);
        if (path === "representantes") return json([{ codigo: "R1", nome: "REP", inativo: false, usuario: "x", senha: "NAO-DEVE-SAIR" }]);
        if (path === "classes") return json([{ classeId: "02", descricao: "VAREJO", inativo: false }]);
        return json([], 200);
      }
      throw new Error(`Chamada inesperada: ${url.href}`);
    }),
  );
  return w;
}

async function seedProduct(ads: number, price = "99.90") {
  const sql = t.sql();
  const [{ id }] = await sql.query<{ id: number }>(`INSERT INTO products (ads_product_id, name_original, raw_payload) VALUES ($1, $2, '{}') RETURNING id`, [ads, `PRODUTO ${ads}`]);
  await sql.execute(`INSERT INTO price_tables (code, description, raw_payload) VALUES ('F', 'FIO & TRATO', '{}') ON CONFLICT DO NOTHING`);
  await sql.execute(`INSERT INTO product_prices (product_id, ads_product_id, branch_id, price_table_code, price, raw_payload) VALUES ($1, $2, '01', 'F', $3::numeric, '{}')`, [id, ads, price]);
  return id;
}

async function seedPublishedListing(itemId: string, ads: number) {
  const sql = t.sql();
  const productId = await seedProduct(ads);
  const [{ id: draftId }] = await sql.query<{ id: number }>(`INSERT INTO listing_drafts (product_id, status) VALUES ($1, 'PUBLISHED') RETURNING id`, [productId]);
  await sql.execute(
    `INSERT INTO marketplace_listings (product_id, ads_product_id, listing_draft_id, marketplace_account_id, marketplace_item_id, category_id, price, quantity, status)
     VALUES ($1, $2, $3, $4, $5, 'MLB264861', 99.9, 3, 'active')`,
    [productId, ads, draftId, SELLER, itemId],
  );
  return productId;
}

async function saveSettings(s: AdsOrderSettings = SETTINGS) {
  await t.sql().execute(`INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [settingsKey(), JSON.stringify(s)]);
}

/** Pedido pago, item mapeado, comprador identificado na ADS: pronto para enviar. */
async function readyOrder(w: World, orderId = "2000019348156016", over: Record<string, unknown> = {}) {
  await seedConnection({ expiresInMs: 3_600_000 });
  if (!(await t.sql().query(`SELECT 1 FROM marketplace_listings WHERE marketplace_item_id = 'MLB1000'`)).length) await seedPublishedListing("MLB1000", 1804);
  await saveSettings();
  // Cada pedido no seu próprio pack (o ML põe pack_id em quase todos), como numa compra avulsa.
  w.orders.set(orderId, mlOrder(orderId, { pack_id: Number(`1${orderId.slice(1)}`), shipping: null, buyer: { id: 777, nickname: "COMPRADOR", billing_info: { id: "BI123" } }, ...over }));
  if (!w.clientes.some((c) => c.cnpjCpf === CPF)) w.clientes.push({ clienteId: 321, cnpjCpf: CPF });
  await processOrder(t.sql(), orderId);
  const [{ id }] = await t.sql().query<{ id: string }>(`SELECT id::text AS id FROM marketplace_order_inbox WHERE marketplace_order_id = $1`, [orderId]);
  const billing = await fetchOrderBilling(t.sql(), id);
  await lookupAdsCustomer(t.sql(), billing.docNumber!, id);
  return id;
}

function useHomologation() {
  process.env.ADS_API_BASE_URL = HOM;
}

describe("dados fiscais do comprador (billing info)", () => {
  it("novo endpoint: lê documento, nome e endereço; valida CPF/CNPJ", () => {
    const b = parseBillingInfo({ buyer: { billing_info: { name: "Maria", last_name: "Silva", identification: { type: "CPF", number: "529.982.247-25" }, address: { street_name: "Rua A", street_number: "1", city_name: "São Paulo", state: { code: "BR-SP" }, zip_code: "01001000", neighborhood: "Centro" } } } }, "BI1");
    expect(b).toMatchObject({ docType: "CPF", docNumber: CPF, name: "Maria Silva", address: { state: "SP", zip: "01001000" } });
    expect(validDocument(CPF)).toBe(true);
    expect(validDocument("11111111111")).toBe(false);
    expect(validDocument("11222333000181")).toBe(true);
  });

  it("formato legado (additional_info) também é aceito", () => {
    const b = parseBillingInfo({ billing_info: { doc_type: "CNPJ", doc_number: "11222333000181", additional_info: [{ type: "BUSINESS_NAME", value: "LOJA X LTDA" }, { type: "STATE_REGISTRATION", value: "123" }] } }, null);
    expect(b).toMatchObject({ docType: "CNPJ", name: "LOJA X LTDA", stateRegistration: "123" });
  });

  it("dados fiscais incompletos: registra o que falta e bloqueia o envio; nada é inventado", async () => {
    const w = mockWorld();
    useHomologation();
    w.billing = { buyer: { billing_info: { name: "Maria", identification: { type: "CPF", number: CPF }, address: { city_name: "São Paulo" } } } };
    const id = await readyOrder(w);
    const b = await fetchOrderBilling(t.sql(), id);
    expect(b.status).toBe("INCOMPLETE");
    expect(b.missing).toEqual(expect.arrayContaining(["endereco.rua", "endereco.numero", "endereco.cep", "endereco.uf"]));
    // Sem cliente na ADS e sem endereço: o cadastro é recusado sem nenhum POST.
    w.clientes.length = 0;
    await lookupAdsCustomer(t.sql(), CPF, id);
    await expect(createAdsCustomer(t.sql(), id, SETTINGS, "admin:test")).rejects.toMatchObject({ code: "incomplete" });
    expect(w.adsPosts).toHaveLength(0);
  });
});

describe("cliente na ADS", () => {
  it("cliente existente: vinculado pelo CPF e usado como clienteId no pedido", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.customer).toMatchObject({ status: "FOUND", adsClienteId: 321 });
    expect(built.payload).toMatchObject({ clienteId: 321, clienteCnpjCpf: CPF });
  });

  it("cliente inexistente: prepara o cadastro, cadastra em homologação uma única vez (sem duplicar)", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    w.clientes.length = 0;
    expect((await lookupAdsCustomer(t.sql(), CPF, id)).status).toBe("NOT_FOUND");
    const c = await createAdsCustomer(t.sql(), id, SETTINGS, "admin:test");
    expect(c).toMatchObject({ status: "CREATED", adsClienteId: 500 });
    const post = w.adsPosts.find((p) => p.path === "clientes")!.body as Record<string, unknown>;
    expect(post).toMatchObject({ cnpjCpf: CPF, setorId: "01", classeId: "02", telefone: "4133334444", endereco: { codigoIbge: "3550308", cep: "01001000", uf: "SP" } });
    expect(String(post.observacao)).toContain("Telefone/e-mail da loja");
    await createAdsCustomer(t.sql(), id, SETTINGS, "admin:test");
    expect(w.adsPosts.filter((p) => p.path === "clientes")).toHaveLength(1);
  });
});

describe("mapeamento de produtos", () => {
  it("produto mapeado pelo anúncio publicado: item do pedido usa o produtoId ADS", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.payload?.itens).toEqual([
      { produtoId: 1804, categoria: "N", codigoTabelaDePreco: "F", quantidade: 1, precoUnitario: 99.9, precoTabela: 99.9, percentualDesconto: 0, valorLiquido: 99.9, observacao: null },
    ]);
    expect(built.ok).toBe(true);
  });

  it("produto não mapeado: UNMAPPED, sem vínculo por título, e o envio fica bloqueado", async () => {
    const w = mockWorld();
    const id = await readyOrder(w, "2000000000000777", { order_items: [{ item: { id: "MLB7777", title: "PRODUTO 1804", seller_sku: "XYZ-1" }, quantity: 2, unit_price: 49.95 }], total_amount: 99.9 });
    const [o] = await t.sql().query<{ mapping: string; ads: string }>(`SELECT mapping_status AS mapping, ads_import_status AS ads FROM marketplace_order_inbox WHERE id = $1`, [id]);
    expect(o).toEqual({ mapping: "UNMAPPED", ads: "READY_FOR_MAPPING" });
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.issues.map((i) => i.code)).toContain("unmapped_items");
    expect(built.ok).toBe(false);
  });

  it("mapeamento manual do anúncio: atualiza o pedido e é reutilizado em pedidos futuros", async () => {
    const w = mockWorld();
    const id = await readyOrder(w, "2000000000000777", { order_items: [{ item: { id: "MLB7777", title: "X", seller_sku: null }, quantity: 2, unit_price: 49.95 }], total_amount: 99.9 });
    const productId = await seedProduct(4321);
    const r = await saveMapping(t.sql(), { scope: "ITEM", itemId: "MLB7777", productId, createdBy: "admin:test" });
    expect(r.remapped).toMatchObject({ mapped: 1, orders: 1 });
    const [o] = await t.sql().query<{ mapping: string; ads: string }>(`SELECT mapping_status AS mapping, ads_import_status AS ads FROM marketplace_order_inbox WHERE id = $1`, [id]);
    expect(o).toEqual({ mapping: "MAPPED", ads: "READY_FOR_ADS" });
    // Pedido novo do mesmo anúncio já chega mapeado (ITEM_LINK).
    w.orders.set("2000000000000888", mlOrder("2000000000000888", { order_items: [{ item: { id: "MLB7777", seller_sku: null }, quantity: 1, unit_price: 49.95 }], total_amount: 49.95, shipping: null }));
    await processOrder(t.sql(), "2000000000000888");
    const [line] = await t.sql().query<{ method: string; ads: number }>(
      `SELECT i.mapping_method AS method, i.ads_product_id AS ads FROM marketplace_order_items i JOIN marketplace_order_inbox o ON o.id = i.order_id WHERE o.marketplace_order_id = '2000000000000888'`,
    );
    expect(line).toEqual({ method: "ITEM_LINK", ads: 4321 });
  });

  it("SKU validado e associação só da linha (MANUAL, preservada ao reler o pedido)", async () => {
    const w = mockWorld();
    const id = await readyOrder(w, "2000000000000999", { order_items: [{ item: { id: "MLB5555", seller_sku: "FT-OX-20" }, quantity: 1, unit_price: 10 }, { item: { id: "MLB6666", seller_sku: null }, quantity: 1, unit_price: 89.9 }], total_amount: 99.9 });
    const p1 = await seedProduct(1111);
    const p2 = await seedProduct(2222);
    await saveMapping(t.sql(), { scope: "SKU", sellerSku: "FT-OX-20", productId: p1, createdBy: "admin:test" });
    await saveMapping(t.sql(), { scope: "ORDER_LINE", orderInboxId: id, lineKey: "MLB6666:", productId: p2, createdBy: "admin:test" });
    await processOrder(t.sql(), "2000000000000999");
    const lines = await t.sql().query<{ item: string; method: string; ads: number }>(`SELECT marketplace_item_id AS item, mapping_method AS method, ads_product_id AS ads FROM marketplace_order_items WHERE order_id = $1 ORDER BY id`, [id]);
    expect(lines).toEqual([
      { item: "MLB5555", method: "SKU_LINK", ads: 1111 },
      { item: "MLB6666", method: "MANUAL", ads: 2222 },
    ]);
  });

  it("rota de mapeamento exige administrador e mesma origem", async () => {
    mockWorld();
    expect((await mappingsRoute(makeRequest("/api/mappings", { method: "POST", body: { scope: "ITEM", productId: 1, itemId: "MLB1" } }))).status).toBe(401);
    expect((await mappingsRoute(makeRequest("/api/mappings", { method: "POST", cookies: adminCookies(), body: { scope: "ITEM", productId: 1, itemId: "MLB1" } }))).status).toBe(403);
  });
});

describe("validação do pedido", () => {
  it("pagamento não aprovado e pedido cancelado bloqueiam", async () => {
    const w = mockWorld();
    const a = await readyOrder(w, "2000000000000101", { status: "payment_required", payments: [{ id: 1, status: "pending" }] });
    expect((await buildAdsOrder(t.sql(), a)).issues.map((i) => i.code)).toContain("payment_not_approved");
    const b = await readyOrder(w, "2000000000000102", { status: "cancelled" });
    expect((await buildAdsOrder(t.sql(), b)).issues.map((i) => i.code)).toContain("order_cancelled");
  });

  it("envio relê o pedido no ML: cancelado depois da validação não é enviado; ML indisponível não envia", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w, "2000000000000104");
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    w.orders.set("2000000000000104", { ...w.orders.get("2000000000000104")!, status: "cancelled" });
    await expect(sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).rejects.toMatchObject({ code: "not_valid" });
    const b = await readyOrder(w, "2000000000000105");
    const hashB = (await buildAdsOrder(t.sql(), b)).payloadHash!;
    w.orders.delete("2000000000000105");
    await expect(sendOrderToAds(t.sql(), b, { payloadHash: hashB, requestedBy: "admin:test" })).rejects.toMatchObject({ code: "refresh_failed" });
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(0);
  });

  it("divergência de valores entre itens e total do pedido ML bloqueia", async () => {
    const w = mockWorld();
    const id = await readyOrder(w, "2000000000000103", { total_amount: 120 });
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.issues.find((i) => i.code === "ml_total_mismatch")?.blocking).toBe(true);
    expect(built.ok).toBe(false);
  });

  it("totais, parcelas, idExterno (≤17) e referências: pedido e pack não são confundidos", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.externalId).toBe("M2000019348156016");
    expect(built.externalId.length).toBeLessThanOrEqual(17);
    expect(externalIdFor("123456789012345678901")).toHaveLength(17);
    expect(built.payload).toMatchObject({ total: 99.9, desconto: 0, frete: 0, pedidoCliente: "2000019348156016", observacao: "ML 2000019348156016 pack 1000019348156016" });
    expect(built.group).toMatchObject({ isPack: false, packId: "1000019348156016", leadId: id });
    expect(built.payload!.parcelas).toEqual([{ parcela: 1, vencimento: expect.stringMatching(/^2026-12-05/), valor: 99.9 }]);
  });

  it("configuração comercial: códigos são validados contra a ADS (inexistente é recusado; senha de representante nunca sai)", async () => {
    mockWorld();
    await seedProduct(1804);
    await expect(saveAdsOrderSettings(t.sql(), { ...SETTINGS, operacaoId: "99" })).rejects.toMatchObject({ issues: [{ field: "operacaoId" }] });
    await expect(saveAdsOrderSettings(t.sql(), SETTINGS)).resolves.toMatchObject({ operacaoId: "01" });
    const { fetchCommercialOptions } = await import("@/lib/ads/commercial");
    expect(JSON.stringify(await fetchCommercialOptions(t.sql()))).not.toContain("NAO-DEVE-SAIR");
  });
});

describe("envio manual para a ADS (homologação)", () => {
  it("envio bem-sucedido: confirma pedidoId da ADS, registra histórico e consulta a situação", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    const s = await sendOrderToAds(t.sql(), id, { payloadHash: built.payloadHash!, requestedBy: "admin:test" });
    expect(s).toMatchObject({ status: "SENT", adsPedidoId: 9001, externalId: "M2000019348156016", environment: "homologacao" });
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);
    expect(JSON.stringify(s.payload)).not.toContain(CPF); // payload registrado com documento mascarado
    expect((await refreshAdsStatus(t.sql(), id)).adsStatus).toBe("Em analise");
    // Painel: deixa de aparecer como "Pronto para ADS" — na lista, no filtro e na tela do pedido.
    const ready = await listOrders(t.sql(), { adsStatus: "READY_FOR_ADS" });
    expect(ready.items.map((o) => o.id)).not.toContain(id);
    const sent = await listOrders(t.sql(), { adsStatus: "ADS_SENT" });
    expect(sent.items.map((o) => o.id)).toEqual([id]);
    expect(sent.counts).toMatchObject({ ADS_SENT: 1 });
    expect((await getOrder(t.sql(), id))!.order).toMatchObject({ adsImportStatus: "ADS_SENT", adsStatusReason: "Pedido ADS 9001 · Em analise" });
    // Nada é escrito no Mercado Livre.
    expect(w.mlCalls.every((c) => c.method === "GET")).toBe(true);
  });

  it("pedido duplicado: segundo envio não faz novo POST; idExterno já existente na ADS também não", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" });
    const again = await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" });
    expect(again.status).toBe("SENT");
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);

    const id2 = await readyOrder(w, "2000000000000555");
    w.adsOrders.set("M2000000000000555", 7777); // criado na ADS por outro caminho
    const s2 = await sendOrderToAds(t.sql(), id2, { payloadHash: (await buildAdsOrder(t.sql(), id2)).payloadHash!, requestedBy: "admin:test" });
    expect(s2).toMatchObject({ status: "SENT", adsPedidoId: 7777 });
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);
  });

  it("timeout: resultado desconhecido, sem reenvio automático; conciliação pelo idExterno resolve", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    w.postMode.push("timeout_created");
    expect((await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).status).toBe("UNKNOWN");
    await expect(sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).rejects.toMatchObject({ code: "needs_reconcile" });
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);
    expect(await reconcileSubmission(t.sql(), id)).toMatchObject({ status: "SENT", adsPedidoId: 9001 });
  });

  it("timeout sem criação: conciliação não encontra, encerra como FAILED e permite novo envio explícito", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    w.postMode.push("timeout");
    await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" });
    expect((await reconcileSubmission(t.sql(), id)).status).toBe("FAILED");
    expect((await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).status).toBe("SENT");
  });

  it("erro da ADS (400): FAILED com a resposta registrada; 500: UNKNOWN", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    w.postMode.push("400");
    const s = await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" });
    expect(s.status).toBe("FAILED");
    expect(s.lastError).toContain("Produto inexistente");
    w.postMode.push("500");
    expect((await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).status).toBe("UNKNOWN");
    const attempts = await t.sql().query<{ op: string; status: number | null }>(`SELECT operation AS op, http_status AS status FROM ads_order_attempts WHERE operation = 'POST' ORDER BY id`);
    expect(attempts).toEqual([
      { op: "POST", status: 400 },
      { op: "POST", status: 500 },
    ]);
  });

  it("payload alterado depois da visualização é recusado", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    await expect(sendOrderToAds(t.sql(), id, { payloadHash: "0".repeat(64), requestedBy: "admin:test" })).rejects.toMatchObject({ code: "payload_changed" });
    expect(w.adsPosts).toHaveLength(0);
  });

  it("bloqueio de escrita fora da homologação (produção) e com ADS_WRITE_DISABLED", async () => {
    const w = mockWorld();
    process.env.ADS_API_BASE_URL = "https://adsapi.com.br";
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    await expect(sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).rejects.toBeInstanceOf(AdsWriteBlockedError);
    await expect(createAdsCustomer(t.sql(), id, SETTINGS, "admin:test")).rejects.toBeInstanceOf(AdsWriteBlockedError);
    useHomologation();
    process.env.ADS_WRITE_DISABLED = "true";
    try {
      await expect(sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).rejects.toBeInstanceOf(AdsWriteBlockedError);
    } finally {
      delete process.env.ADS_WRITE_DISABLED;
    }
    expect(w.adsPosts).toHaveLength(0);
    // Pela rota: 403.
    process.env.ADS_API_BASE_URL = "https://adsapi.com.br";
    const res = await adsActionRoute(makeRequest(`/api/orders/${id}/ads`, { method: "POST", cookies: adminCookies(), headers: { origin: BASE }, body: { action: "send", confirm: "ENVIAR", payloadHash: hash } }), ctx({ id }));
    expect(res.status).toBe(403);
  });

  it("rota: exige administrador, mesma origem e confirmação explícita; estado não expõe o CPF completo", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    expect((await adsStateRoute(makeRequest(`/api/orders/${id}/ads`), ctx({ id }))).status).toBe(401);
    const noConfirm = await adsActionRoute(makeRequest(`/api/orders/${id}/ads`, { method: "POST", cookies: adminCookies(), headers: { origin: BASE }, body: { action: "send", payloadHash: "a".repeat(64) } }), ctx({ id }));
    expect(noConfirm.status).toBe(400);
    const state = await adsStateRoute(makeRequest(`/api/orders/${id}/ads`, { cookies: adminCookies() }), ctx({ id }));
    const text = await state.text();
    expect(state.status).toBe(200);
    expect(text).not.toContain(CPF);
    expect(JSON.parse(text).validation.ok).toBe(true);
    expect(w.adsPosts).toHaveLength(0); // consultar estado nunca escreve na ADS
  });
});

describe("mapeamento assistido: busca por palavras e sugestões por código de barras", () => {
  it("busca de produto aceita palavras em qualquer ordem", async () => {
    mockWorld();
    await t.sql().execute(`INSERT INTO products (ads_product_id, name_original, ean, raw_payload) VALUES (7001, 'MATRIX SPRAY MIRACLE CREATOR 190ML', '7899706196442', '{}')`);
    const { GET: productsList } = await import("@/app/api/products/route");
    const search = async (q: string) =>
      (await (await productsList(makeRequest(`/api/products?q=${encodeURIComponent(q)}`, { cookies: adminCookies() }))).json()).items.map((i: { adsProductId: number }) => i.adsProductId);
    expect(await search("spray matrix miracle")).toEqual([7001]);
    expect(await search("matrix 190ml")).toEqual([7001]);
    expect(await search("matrix shampoo")).toEqual([]);
  });

  it("sugere o produto ADS com o mesmo EAN do GTIN do anúncio e confirma em lote", async () => {
    const w = mockWorld();
    const id = await readyOrder(w, "2000000000000700", { order_items: [{ item: { id: "MLB7542614106", title: "Spray Matrix", seller_sku: "matrix-miracle" }, quantity: 1, unit_price: 99.9 }] });
    await t.sql().execute(`INSERT INTO products (ads_product_id, name_original, ean, raw_payload) VALUES (7001, 'MATRIX SPRAY MIRACLE CREATOR 190ML', '07899706196442', '{}')`);
    const original = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.origin === "https://api.mercadolibre.com" && url.pathname === "/items") {
          return new Response(JSON.stringify([{ code: 200, body: { id: "MLB7542614106", attributes: [{ id: "GTIN", value_name: "7899706196442" }] } }]), { status: 200 });
        }
        return original(input, init);
      }),
    );
    const { suggestByBarcode } = await import("@/lib/marketplace/mappings");
    const [s] = await suggestByBarcode(t.sql());
    expect(s).toMatchObject({ itemId: "MLB7542614106", gtins: ["7899706196442"], candidates: [{ adsProductId: 7001 }] });
    const { POST: bulk } = await import("@/app/api/mappings/bulk/route");
    const res = await bulk(makeRequest("/api/mappings/bulk", { method: "POST", cookies: adminCookies(), headers: { origin: BASE }, body: { items: [{ itemId: "MLB7542614106", productId: s.candidates[0].productId }] } }));
    expect(res.status).toBe(200);
    expect((await res.json()).remapped).toMatchObject({ mapped: 1, orders: 1 });
    const [o] = await t.sql().query<{ mapping: string }>(`SELECT mapping_status AS mapping FROM marketplace_order_inbox WHERE id = $1`, [id]);
    expect(o.mapping).toBe("MAPPED");
  });
});

describe("setor do cliente (sem rota própria na ADS)", () => {
  it("lista os setores em uso pelos clientes da ADS, sem dados pessoais, e recusa setor inexistente no ambiente", async () => {
    const w = mockWorld();
    await seedProduct(1804);
    w.clientes.push({ clienteId: 1, cnpjCpf: "11222333000181", setorId: "10", nome: "CLIENTE PESSOA REAL" }, { clienteId: 2, cnpjCpf: CPF, setorId: "10" }, { clienteId: 3, cnpjCpf: "52998224700", setorId: "20" });
    const { fetchCommercialOptions } = await import("@/lib/ads/commercial");
    const o = await fetchCommercialOptions(t.sql());
    expect(o.setores).toEqual([
      { code: "10", label: "usado por 2 cliente(s) ativo(s)" },
      { code: "20", label: "usado por 1 cliente(s) ativo(s)" },
    ]);
    expect(o.setoresComplete).toBe(true);
    expect(JSON.stringify(o)).not.toMatch(/CLIENTE PESSOA REAL|11222333000181/);
    await expect(saveAdsOrderSettings(t.sql(), { ...SETTINGS, customerSetorId: "681" })).rejects.toMatchObject({ issues: [{ field: "customerSetorId" }] });
    await expect(saveAdsOrderSettings(t.sql(), { ...SETTINGS, customerSetorId: "10" })).resolves.toMatchObject({ customerSetorId: "10" });
  });
});

describe("telefone do cliente (ADS exige; ML não informa)", () => {
  it("sem telefone do comprador e sem telefone padrão: cadastro bloqueado antes de chamar a ADS", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    w.clientes.length = 0;
    await lookupAdsCustomer(t.sql(), CPF, id);
    await expect(createAdsCustomer(t.sql(), id, { ...SETTINGS, customerDefaultPhone: null }, "admin:test")).rejects.toMatchObject({ code: "incomplete" });
    expect(w.adsPosts).toHaveLength(0);
  });

  it("telefone do comprador, quando o ML informa, tem prioridade; número mascarado é descartado", () => {
    const real = parseBillingInfo({ buyer: { billing_info: { identification: { type: "CPF", number: CPF }, phone: { area_code: "41", number: "99998888" } } } }, null);
    expect(real.address.phone).toBe("4199998888");
    const masked = parseBillingInfo({ buyer: { billing_info: { identification: { type: "CPF", number: CPF }, phone: { area_code: "XX", number: "XXXXXXX" } } } }, null);
    expect(masked.address.phone).toBeNull();
  });

  it("telefone padrão inválido é recusado na configuração", async () => {
    mockWorld();
    await seedProduct(1804);
    await expect(saveAdsOrderSettings(t.sql(), { ...SETTINGS, customerDefaultPhone: "123" })).rejects.toMatchObject({ issues: [{ field: "customerDefaultPhone" }] });
  });
});

describe("produção: trava explícita e separação por ambiente", () => {
  const PROD = "https://adsapi.com.br";

  it("produção sem ADS_PRODUCTION_WRITE_ENABLED: bloqueada; com a variável: envia e registra o ambiente", async () => {
    const w = mockWorld();
    process.env.ADS_API_BASE_URL = PROD;
    const id = await readyOrder(w);
    const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
    await expect(sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" })).rejects.toBeInstanceOf(AdsWriteBlockedError);
    process.env.ADS_PRODUCTION_WRITE_ENABLED = "true";
    try {
      const sub = await sendOrderToAds(t.sql(), id, { payloadHash: hash, requestedBy: "admin:test" });
      expect(sub).toMatchObject({ status: "SENT", environment: "producao" });
    } finally {
      delete process.env.ADS_PRODUCTION_WRITE_ENABLED;
    }
  });

  it("produção exige a confirmação reforçada ENVIAR PRODUCAO", async () => {
    const w = mockWorld();
    process.env.ADS_API_BASE_URL = PROD;
    process.env.ADS_PRODUCTION_WRITE_ENABLED = "true";
    try {
      const id = await readyOrder(w);
      const hash = (await buildAdsOrder(t.sql(), id)).payloadHash!;
      const call = (confirm: string) =>
        adsActionRoute(makeRequest(`/api/orders/${id}/ads`, { method: "POST", cookies: adminCookies(), headers: { origin: BASE }, body: { action: "send", confirm, payloadHash: hash } }), ctx({ id }));
      expect((await call("ENVIAR")).status).toBe(400);
      expect(w.adsPosts).toHaveLength(0);
      expect((await call("ENVIAR PRODUCAO")).status).toBe(200);
      expect(w.adsPosts.filter((x) => x.path === "pedidos")).toHaveLength(1);
    } finally {
      delete process.env.ADS_PRODUCTION_WRITE_ENABLED;
    }
  });

  it("o que foi feito na homologação não vale na produção: cliente, configuração e envio são separados", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const sent = await sendOrderToAds(t.sql(), id, { payloadHash: (await buildAdsOrder(t.sql(), id)).payloadHash!, requestedBy: "admin:test" });
    expect(sent).toMatchObject({ status: "SENT", environment: "homologacao" });

    process.env.ADS_API_BASE_URL = PROD;
    const before = await buildAdsOrder(t.sql(), id);
    // Sem configuração validada na produção e sem cliente identificado na produção: bloqueado.
    expect(before.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["settings_missing", "customer_not_identified"]));
    expect(before.customer).toBeNull();

    process.env.ADS_PRODUCTION_WRITE_ENABLED = "true";
    try {
      await saveSettings();
      await lookupAdsCustomer(t.sql(), CPF, id);
      const after = await buildAdsOrder(t.sql(), id);
      expect(after.ok).toBe(true);
      // O envio da homologação não impede (nem é confundido com) o envio da produção.
      const prodSub = await sendOrderToAds(t.sql(), id, { payloadHash: after.payloadHash!, requestedBy: "admin:test" });
      expect(prodSub).toMatchObject({ status: "SENT", environment: "producao" });
      expect(prodSub.id).not.toBe(sent.id);
    } finally {
      delete process.env.ADS_PRODUCTION_WRITE_ENABLED;
    }
  });
});

describe("operações comerciais", () => {
  it("junta as operações das consultas com e sem o filtro mobile (sem duplicar)", async () => {
    mockWorld();
    await seedProduct(1804);
    const original = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith("/operacoes")) {
          const m = url.searchParams.get("mobile");
          const ops = m === "false" ? [{ codigo: "001", descricao: "VENDA DE MERCADORIA", inativo: false }, { codigo: "908", descricao: "VENDA MOBILE", inativo: false }] : [{ codigo: "908", descricao: "VENDA MOBILE", inativo: false }];
          return new Response(JSON.stringify(ops), { status: 200, headers: { "content-type": "application/json" } });
        }
        return original(input, init);
      }),
    );
    const { fetchCommercialOptions } = await import("@/lib/ads/commercial");
    const o = await fetchCommercialOptions(t.sql());
    expect(o.operacoes.map((x) => x.code)).toEqual(["001", "908"]);
  });
});

describe("cliente inativo na ADS", () => {
  it("cliente criado/encontrado como inativo: aviso na validação (a API não permite ativar)", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    (w.clientes[0] as unknown as { inativo: boolean }).inativo = true;
    await lookupAdsCustomer(t.sql(), CPF, id);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.issues).toContainEqual(expect.objectContaining({ code: "customer_inactive", blocking: false }));
  });
});

describe("código IBGE da cidade", () => {
  it("usa a lista oficial do IBGE guardada no projeto, sem depender de rede", async () => {
    mockWorld();
    useHomologation();
    const { resolveIbge } = await import("@/lib/ads/customers");
    const original = globalThis.fetch;
    const hosts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        hosts.push(url.hostname);
        return original(input, init);
      }),
    );
    // A ADS simulada só conhece "SAO PAULO": Ipaussu vem da lista oficial, sem nenhuma chamada externa.
    expect(await resolveIbge("Ipaussu", "SP")).toBe("3520905");
    expect(await resolveIbge("São Paulo", "SP")).toBe("3550308");
    expect(await resolveIbge("SAO JOSE DOS CAMPOS", "SP")).toBe("3549904");
    expect(hosts).toEqual([]);
    // Nome inexistente: tenta a ADS e, sem correspondência exata, não inventa.
    expect(await resolveIbge("Cidade Inexistente", "SP")).toBeNull();
    expect(hosts.every((h) => h !== "servicodados.ibge.gov.br")).toBe(true);
  });

  it("distrito informado como cidade: resolve pelo CEP, guarda no pedido e não consulta de novo", async () => {
    const w = mockWorld();
    useHomologation();
    w.billing = {
      buyer: { billing_info: { name: "Lilian", last_name: "Paiva", identification: { type: "CPF", number: CPF }, address: { street_name: "Avenida Jk", street_number: "20", city_name: "Realeza", state: { code: "BR-MG" }, zip_code: "36909300", neighborhood: "realeza" } } },
    };
    const id = await readyOrder(w);
    const original = globalThis.fetch;
    const cepCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname === "brasilapi.com.br") {
          cepCalls.push(url.pathname);
          return new Response(JSON.stringify({ cep: "36909300", state: "MG", city: "Manhuaçu", ibge: { city: "3139409", state: "31" } }), { status: 200 });
        }
        if (url.hostname === "viacep.com.br") {
          cepCalls.push(url.pathname);
          return new Response("{}", { status: 503 });
        }
        return original(input, init);
      }),
    );
    const { buildCustomerDraft } = await import("@/lib/ads/customers");
    const { getOrderBilling } = await import("@/lib/marketplace/billing");
    const draft = await buildCustomerDraft((await getOrderBilling(t.sql(), id))!, SETTINGS, { sql: t.sql(), orderInboxId: id });
    expect(draft.missing).not.toContain("endereco.codigoIbge");
    expect((draft.request.endereco as { codigoIbge: string }).codigoIbge).toBe("3139409");
    expect(draft.city).toMatchObject({ code: "3139409", name: "Manhuaçu", source: "CEP", billingCity: "Realeza" });
    // Só o CEP sai do integrador.
    expect(cepCalls.every((p) => p.endsWith("36909300") || p.endsWith("36909300/json/"))).toBe(true);
    const stored = await getOrderBilling(t.sql(), id);
    expect(stored?.cityIbge).toMatchObject({ code: "3139409", source: "CEP" });
    cepCalls.length = 0;
    await buildCustomerDraft(stored!, SETTINGS, { sql: t.sql(), orderInboxId: id });
    expect(cepCalls).toEqual([]);
  });

  it("CEP sem resposta: escolha manual (lista oficial da UF), mantida ao reconsultar os dados fiscais", async () => {
    const w = mockWorld();
    useHomologation();
    w.billing = {
      buyer: { billing_info: { name: "Lilian", last_name: "Paiva", identification: { type: "CPF", number: CPF }, address: { street_name: "Avenida Jk", street_number: "20", city_name: "Realeza", state: { code: "BR-MG" }, zip_code: "36909300", neighborhood: "realeza" } } },
    };
    const id = await readyOrder(w);
    const { buildCustomerDraft, setCustomerCity } = await import("@/lib/ads/customers");
    const { getOrderBilling } = await import("@/lib/marketplace/billing");
    // Nenhuma fonte de CEP simulada responde: não inventa.
    const draft = await buildCustomerDraft((await getOrderBilling(t.sql(), id))!, SETTINGS, { sql: t.sql(), orderInboxId: id });
    expect(draft.city).toBeNull();
    expect(draft.missing).toContain("endereco.codigoIbge");
    await expect(setCustomerCity(t.sql(), id, "3550308")).rejects.toMatchObject({ code: "invalid_city" }); // São Paulo/SP ≠ MG
    await expect(setCustomerCity(t.sql(), id, "9999999")).rejects.toMatchObject({ code: "invalid_city" });
    // Pela rota (a tela usa esta ação): o código de 7 dígitos é aceito.
    const res = await adsActionRoute(
      makeRequest(`/api/orders/${id}/ads`, { method: "POST", cookies: adminCookies(), headers: { origin: BASE }, body: { action: "set_city", ibge: "3139409" } }),
      ctx({ id }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).city).toMatchObject({ name: "Manhuaçu", source: "MANUAL" });
    await fetchOrderBilling(t.sql(), id);
    const again = await buildCustomerDraft((await getOrderBilling(t.sql(), id))!, SETTINGS);
    expect(again.city).toMatchObject({ code: "3139409", source: "MANUAL" });
    expect(again.missing).not.toContain("endereco.codigoIbge");
  });
});

describe("ADS momentaneamente indisponível", () => {
  it("consultas (GET) são repetidas em 503; envio (POST) nunca é repetido automaticamente", async () => {
    mockWorld();
    useHomologation();
    const { adsCall } = await import("@/lib/ads/client");
    const original = globalThis.fetch;
    const calls: string[] = [];
    let failures = 2;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.origin === HOM) {
          calls.push(`${init?.method ?? "GET"} ${url.pathname.split("/").pop()}`);
          if (failures-- > 0) return new Response("Service Unavailable", { status: 503 });
          return new Response("[]", { status: 200 });
        }
        return original(input, init);
      }),
    );
    expect((await adsCall("GET", "prazos")).status).toBe(200);
    expect(calls).toEqual(["GET prazos", "GET prazos", "GET prazos"]);
    calls.length = 0;
    failures = 1;
    expect((await adsCall("POST", "pedidos", { body: {} })).status).toBe(503);
    expect(calls).toEqual(["POST pedidos"]);
  });
});

describe("ADS lenta", () => {
  it("consulta que esgota o tempo não é repetida (evita estourar o limite da função)", async () => {
    mockWorld();
    useHomologation();
    const { adsCall } = await import("@/lib/ads/client");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      }),
    );
    await expect(adsCall("GET", "prazos")).rejects.toMatchObject({ kind: "timeout" });
    expect(calls).toBe(1);
  });
});

describe("pack com vários pedidos (compra no carrinho)", () => {
  const PACK = "2000015849433181";
  const LEAD = "2000019324431820"; // menor order_id: guarda o comprador e o envio
  const OTHER = "2000019324435196";
  const paid = (id: number, amount: number) => [
    { id, status: "approved", status_detail: "accredited", payment_type: "account_money", payment_method_id: "account_money", installments: 1, transaction_amount: amount, total_paid_amount: amount, shipping_cost: 0, date_created: "2026-11-05T12:00:30.000-03:00", date_approved: "2026-11-05T12:00:40.000-03:00", date_last_modified: "2026-11-05T12:00:40.000-03:00" },
  ];
  const lead = () =>
    mlOrder(LEAD, {
      pack_id: Number(PACK),
      order_items: [{ item: { id: "MLB2000", title: "Produto 2", seller_sku: null }, quantity: 2, unit_price: 15 }],
      total_amount: 30,
      paid_amount: 30,
      payments: paid(72, 30),
      shipping: { id: 48421550402 },
      buyer: { id: 777, nickname: "COMPRADOR", billing_info: { id: "BI123" } },
    });
  const other = { pack_id: Number(PACK), order_items: [{ item: { id: "MLB1000", title: "Lápis", seller_sku: null }, quantity: 1, unit_price: 16.09 }], total_amount: 16.09, paid_amount: 16.09, payments: paid(71, 16.09), shipping: { id: 48421550402 } };

  it("vira UM pedido na ADS: itens de todos, frete do envio compartilhado uma vez, um único envio por qualquer pedido", async () => {
    const w = mockWorld();
    useHomologation();
    await seedPublishedListing("MLB2000", 1805);
    w.orders.set(LEAD, lead()); // ainda não chegou ao integrador
    const idOther = await readyOrder(w, OTHER, other);
    await saveSettings({ ...SETTINGS, freightMode: "buyer_paid" });

    // Conferência no ML importa o pedido que faltava; o comprador fica no pedido principal.
    const first = await buildAdsOrder(t.sql(), idOther);
    expect(first.group).toMatchObject({ isPack: true, packId: PACK, leadOrderId: LEAD });
    expect(first.group.orders.map((o) => o.orderId)).toEqual([LEAD, OTHER]);
    expect(first.issues.map((i) => i.code)).toContain("billing_missing");
    await fetchOrderBilling(t.sql(), first.group.leadId);

    // Os dois pedidos apontam o mesmo envio de R$ 5,99: entra uma vez só.
    w.shipments.set("48421550402", { id: 48421550402, status: "ready_to_ship", shipping_option: { cost: 5.99 } });
    for (const id of [LEAD, OTHER]) await processOrder(t.sql(), id);
    const built = await buildAdsOrder(t.sql(), idOther);
    expect(built.issues.filter((i) => i.blocking)).toEqual([]);
    expect(built.externalId).toBe(`P${PACK}`);
    expect(built.totals).toMatchObject({ itemsAds: 46.09, mlTotal: 46.09, mlPaid: 46.09, adsTotal: 52.08 });
    expect(built.payload).toMatchObject({ idExterno: `P${PACK}`, frete: 5.99, total: 52.08, pedidoCliente: PACK, observacao: `ML pack ${PACK}` });
    expect(built.payload!.observacaoNF).toContain(`${LEAD}, ${OTHER}`);
    expect(built.payload!.itens.map((i) => [i.produtoId, i.quantidade, i.valorLiquido]).sort()).toEqual([
      [1804, 1, 16.09],
      [1805, 2, 30],
    ]);

    // Mesmo payload visto de qualquer pedido do pack.
    const fromLead = await buildAdsOrder(t.sql(), first.group.leadId);
    expect(fromLead.payloadHash).toBe(built.payloadHash);

    const s = await sendOrderToAds(t.sql(), idOther, { payloadHash: built.payloadHash!, requestedBy: "admin:test" });
    expect(s).toMatchObject({ status: "SENT", externalId: `P${PACK}`, orderId: first.group.leadId });
    const again = await sendOrderToAds(t.sql(), first.group.leadId, { payloadHash: built.payloadHash!, requestedBy: "admin:test" });
    expect(again.id).toBe(s.id);
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);
    expect((await refreshAdsStatus(t.sql(), idOther)).adsStatus).toBe("Em analise");

    // A tela de qualquer pedido do pack mostra o envio do pack.
    const res = await adsStateRoute(makeRequest(`/api/orders/${idOther}/ads`, { cookies: adminCookies() }), ctx({ id: idOther }));
    const state = await res.json();
    expect(state.group).toMatchObject({ isPack: true, leadOrderId: LEAD });
    expect(state.submissions.map((x: { id: string }) => x.id)).toEqual([s.id]);
    expect(w.mlCalls.every((c) => c.method === "GET")).toBe(true);

    // Lista de pedidos: os dois pedidos do pack aparecem como enviados.
    const list = await listOrders(t.sql(), { q: PACK });
    expect(list.items.map((o) => [o.marketplaceOrderId, o.adsImportStatus]).sort()).toEqual([
      [LEAD, "ADS_SENT"],
      [OTHER, "ADS_SENT"],
    ]);
    expect(list.items[0].adsStatusReason).toBe("Pedido ADS 9001 · Em analise");
  });

  it("pedido do pack já enviado sozinho: o pack não é enviado de novo", async () => {
    const w = mockWorld();
    useHomologation();
    await seedPublishedListing("MLB2000", 1805);
    const idOther = await readyOrder(w, OTHER, other);
    const single = await buildAdsOrder(t.sql(), idOther); // o ML ainda só mostra este pedido no pack
    expect(single.group.isPack).toBe(false);
    await sendOrderToAds(t.sql(), idOther, { payloadHash: single.payloadHash!, requestedBy: "admin:test" });

    w.orders.set(LEAD, lead());
    const built = await buildAdsOrder(t.sql(), idOther);
    expect(built.group.isPack).toBe(true);
    expect(built.issues.find((i) => i.code === "pack_member_sent")).toMatchObject({ blocking: true });
    await expect(sendOrderToAds(t.sql(), built.group.leadId, { payloadHash: "x".repeat(64), requestedBy: "admin:test" })).rejects.toMatchObject({ code: "member_already_sent" });
    expect(w.adsPosts.filter((p) => p.path === "pedidos")).toHaveLength(1);

    // Só o pedido enviado aparece como enviado; o outro continua pendente.
    const list = await listOrders(t.sql(), { q: PACK });
    expect(Object.fromEntries(list.items.map((o) => [o.marketplaceOrderId, o.adsImportStatus]))).toEqual({ [LEAD]: "READY_FOR_ADS", [OTHER]: "ADS_SENT" });
  });

  it("sem confirmar os pedidos do pack no ML, o envio fica bloqueado", async () => {
    const w = mockWorld({ packDown: true });
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.ok).toBe(false);
    expect(built.issues.find((i) => i.code === "pack_unverified")).toMatchObject({ blocking: true });
  });
});

describe("pedido cancelado no ML depois de enviado à ADS", () => {
  it("vira alerta na lista e no pedido até a ADS mostrar o pedido cancelado", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    const built = await buildAdsOrder(t.sql(), id);
    await sendOrderToAds(t.sql(), id, { payloadHash: built.payloadHash!, requestedBy: "admin:test" });

    // O comprador cancela; o pedido é relido do ML.
    w.orders.set("2000019348156016", { ...w.orders.get("2000019348156016")!, status: "cancelled", date_last_updated: "2026-11-06T12:00:00.000-03:00" });
    await processOrder(t.sql(), "2000019348156016");

    const list = await listOrders(t.sql(), { adsStatus: "ADS_SENT_CANCELLED" });
    expect(list.items.map((o) => o.id)).toEqual([id]);
    expect(list.counts).toMatchObject({ ADS_SENT_CANCELLED: 1 });
    expect(list.items[0].adsStatusReason).toMatch(/^Pedido ADS 9001 cancelado no Mercado Livre depois do envio: cancele no ADSNET/);
    expect((await getOrder(t.sql(), id))!.order).toMatchObject({ adsImportStatus: "ADS_SENT_CANCELLED" });

    // Cancelado no ADSNET: a consulta da situação na ADS encerra o alerta.
    await t.sql().execute(`UPDATE ads_order_submissions SET ads_status = 'Cancelado' WHERE order_id = $1::bigint`, [id]);
    expect((await getOrder(t.sql(), id))!.order).toMatchObject({ adsImportStatus: "ADS_SENT", adsStatusReason: "Pedido ADS 9001 · Cancelado" });

    // Cancelado sem nunca ter ido à ADS continua só "Bloqueado".
    const other = await readyOrder(w, "2000000000000104", { status: "cancelled" });
    expect((await getOrder(t.sql(), other))!.order).toMatchObject({ adsImportStatus: "BLOCKED" });
  });
});

describe("envio cancelado no ML com o pedido ainda pago (16/12/2026: network_unavailable)", () => {
  const SHIP = "48850969230";
  const cancelledShipment = { id: Number(SHIP), status: "cancelled", substatus: "network_unavailable", logistic: { type: "xd_drop_off", mode: "me2" } };

  it("bloqueia a preparação e o envio (manual e automático)", async () => {
    const w = mockWorld();
    useHomologation();
    w.shipments.set(SHIP, cancelledShipment);
    const id = await readyOrder(w, "2000020252903258", { shipping: { id: Number(SHIP) } });
    const { order } = (await getOrder(t.sql(), id))!;
    expect(order).toMatchObject({ orderStatus: "paid", adsImportStatus: "BLOCKED" });
    expect(order.adsStatusReason).toMatch(/^Envio cancelado no Mercado Livre \(rede de entrega indisponível/);
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.ok).toBe(false);
    expect(built.issues.map((i) => i.code)).toContain("shipment_cancelled");
    // Mesmo com a preparação gravada como pronta (leitura anterior ao cancelamento), o envio automático não sai.
    await t.sql().execute(`UPDATE marketplace_order_inbox SET ads_import_status = 'READY_FOR_ADS', date_created = now() - interval '1 hour' WHERE id = $1::bigint`, [id]);
    w.orders.set("2000020252903258", { ...w.orders.get("2000020252903258")!, date_created: new Date(Date.now() - 3_600_000).toISOString() });
    await updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SEND" }, delayMinutes: 0, confirmation: AUTO_SEND_CONFIRMATION }, "admin:test");
    await runAdsAutoSend(t.sql(), { deadline: Date.now() + 120_000 });
    expect(w.adsPosts).toHaveLength(0);
  });

  it("webhook do envio cancelado bloqueia o pedido; se já foi à ADS, vira alerta", async () => {
    const w = mockWorld();
    useHomologation();
    w.shipments.set(SHIP, { ...cancelledShipment, status: "ready_to_ship", substatus: null });
    const id = await readyOrder(w, "2000020252903258", { shipping: { id: Number(SHIP) } });
    const built = await buildAdsOrder(t.sql(), id);
    expect(built.ok).toBe(true);
    await sendOrderToAds(t.sql(), id, { payloadHash: built.payloadHash!, requestedBy: "admin:test" });

    w.shipments.set(SHIP, cancelledShipment);
    await processShipment(t.sql(), SHIP);
    const [row] = await t.sql().query<{ ads: string }>(`SELECT ads_import_status AS ads FROM marketplace_order_inbox WHERE id = $1::bigint`, [id]);
    expect(row.ads).toBe("BLOCKED");
    const list = await listOrders(t.sql(), { adsStatus: "ADS_SENT_CANCELLED" });
    expect(list.items.map((o) => o.id)).toEqual([id]);
    expect(list.items[0].adsStatusReason).toMatch(/^Pedido ADS 9001: envio cancelado no Mercado Livre \(venda cancelada\): cancele no ADSNET/);
  });
});

describe("envio automático à ADS (simulação)", () => {
  const simulate = async (on = true) => {
    await updateAutoSendSettings(t.sql(), { mercadolivre: { mode: on ? "SIMULATE" : "OFF" }, delayMinutes: 0 }, "admin:test");
    return runAdsAutoSend(t.sql(), { deadline: Date.now() + 60_000 });
  };
  const results = () =>
    t.sql().query<{ decision: string; ext: string; issues: { code: string }[]; customer: string | null; total: string | null }>(
      `SELECT decision, external_id AS ext, issues, customer_status AS customer, total::text AS total FROM ads_auto_send_results ORDER BY id`,
    );
  const recent = (id: string) => t.sql().execute(`UPDATE marketplace_order_inbox SET date_created = now() - interval '1 hour' WHERE id = $1::bigint`, [id]);

  it("desligado por padrão: nada é avaliado", async () => {
    const w = mockWorld();
    await recent(await readyOrder(w));
    expect((await getAutoSendSettings(t.sql())).mercadolivre.mode).toBe("OFF");
    expect(await runAdsAutoSend(t.sql(), { deadline: Date.now() + 60_000 })).toMatchObject({ ran: false });
    expect(await results()).toHaveLength(0);
  });

  it("pedido pronto: lê os dados do comprador sozinho e registra 'enviaria', sem nenhum POST na ADS; não reavalia sem mudança", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    await recent(id);
    await t.sql().execute(`DELETE FROM marketplace_order_billing`); // a simulação consulta de novo, como o operador
    const r = await simulate();
    expect(r.evaluated.mercadolivre).toBe(1);
    const [row] = await results();
    expect(row).toMatchObject({ decision: "WOULD_SEND", ext: expect.stringMatching(/^[MP]/), customer: "FOUND" });
    expect(Number(row.total)).toBeGreaterThan(0);
    expect(w.adsPosts).toHaveLength(0);
    expect((await simulate()).evaluated.mercadolivre).toBe(0);
  });

  it("cliente inexistente com cadastro completo: 'cadastraria o cliente e enviaria' (nenhum cliente criado)", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    w.clientes.length = 0;
    await t.sql().execute(`DELETE FROM ads_customers`);
    await recent(id);
    await simulate();
    expect((await results())[0]).toMatchObject({ decision: "WOULD_CREATE_CUSTOMER", customer: "NOT_FOUND" });
    expect(w.adsPosts).toHaveLength(0);
  });

  it("sem configuração comercial: bloqueado com o motivo; depois de corrigir, é reavaliado", async () => {
    const w = mockWorld();
    const id = await readyOrder(w);
    await recent(id);
    await t.sql().execute(`DELETE FROM app_settings WHERE key = $1`, [settingsKey()]);
    await simulate();
    const [blocked] = await results();
    expect(blocked.decision).toBe("BLOCKED");
    expect(blocked.issues.map((i) => i.code)).toContain("settings_missing");
    // Bloqueado volta a ser avaliado depois de 30 min (o operador pode ter corrigido).
    await saveSettings();
    await t.sql().execute(`UPDATE ads_auto_send_results SET evaluated_at = now() - interval '31 minutes'`);
    await simulate();
    expect((await results())[0].decision).toBe("WOULD_SEND");
    expect(w.adsPosts).toHaveLength(0);
  });
});

describe("envio automático à ADS (envio real)", () => {
  const send = async (over: Record<string, unknown> = {}) => {
    await updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SEND" }, delayMinutes: 0, confirmation: AUTO_SEND_CONFIRMATION, ...over }, "admin:test");
    return runAdsAutoSend(t.sql(), { deadline: Date.now() + 120_000 });
  };
  const results = () =>
    t.sql().query<{ decision: string; mode: string; pedido: number | null; issues: { code: string }[] }>(
      `SELECT decision, mode, ads_pedido_id AS pedido, issues FROM ads_auto_send_results ORDER BY id`,
    );
  // Pedido recente no ML (a releitura antes do envio regrava a data vinda do ML) e no integrador.
  const recent = async (id: string, w: World) => {
    const when = new Date(Date.now() - 3_600_000).toISOString();
    for (const [k, o] of w.orders) w.orders.set(k, { ...o, date_created: when });
    await t.sql().execute(`UPDATE marketplace_order_inbox SET date_created = $2::timestamptz WHERE id = $1::bigint`, [id, when]);
  };
  const posts = (w: World, path: string) => w.adsPosts.filter((p) => p.path === path);

  it("ligar o envio real exige a frase de confirmação", async () => {
    await expect(updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SEND" } }, "admin:test")).rejects.toMatchObject({ code: "confirmation_required" });
    await expect(updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SEND" }, confirmation: "sim" }, "admin:test")).rejects.toMatchObject({ code: "confirmation_required" });
    expect((await getAutoSendSettings(t.sql())).mercadolivre.mode).toBe("OFF");
    await updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SEND" }, confirmation: "enviar automaticamente" }, "admin:test");
    expect((await getAutoSendSettings(t.sql())).mercadolivre.mode).toBe("SEND");
    // Já ligado: mudar outro parâmetro não pede a frase de novo.
    await updateAutoSendSettings(t.sql(), { maxSendsPerTick: 3 }, "admin:test");
  });

  it("pedido pronto: envia sozinho (mesma submissão do envio manual) e não duplica no ciclo seguinte", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    await recent(id, w);
    const r = await send();
    expect(r.sent.mercadolivre).toBe(1);
    expect(posts(w, "pedidos")).toHaveLength(1);
    expect((await results())[0]).toMatchObject({ decision: "SENT", mode: "SEND" });
    const [sub] = await t.sql().query<{ status: string; by: string; pedido: number }>(
      `SELECT status, requested_by AS by, ads_pedido_id AS pedido FROM ads_order_submissions`,
    );
    expect(sub).toMatchObject({ status: "SENT", by: "system:auto-send" });
    expect((await results())[0].pedido).toBe(sub.pedido);
    expect((await send()).evaluated.mercadolivre).toBe(0);
    expect(posts(w, "pedidos")).toHaveLength(1);
  });

  it("cliente novo: cadastra e envia; aprovados na simulação são enviados ao ligar o envio real", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    w.clientes.length = 0;
    await t.sql().execute(`DELETE FROM ads_customers`);
    await recent(id, w);
    await updateAutoSendSettings(t.sql(), { mercadolivre: { mode: "SIMULATE" }, delayMinutes: 0 }, "admin:test");
    await runAdsAutoSend(t.sql(), { deadline: Date.now() + 60_000 });
    expect((await results())[0].decision).toBe("WOULD_CREATE_CUSTOMER");
    expect(w.adsPosts).toHaveLength(0);
    await send();
    expect(posts(w, "clientes")).toHaveLength(1);
    expect(posts(w, "pedidos")).toHaveLength(1);
    expect((await results())[0]).toMatchObject({ decision: "SENT" });
  });

  it("ADS recusa: registra a falha, interrompe os envios do ciclo, alerta e não reenvia sozinho", async () => {
    const w = mockWorld();
    useHomologation();
    const a = await readyOrder(w, "2000019348156016");
    const b = await readyOrder(w, "2000019348156017");
    await recent(a, w);
    await recent(b, w);
    w.postMode.push("400");
    await send();
    expect(posts(w, "pedidos")).toHaveLength(1); // o segundo não foi tentado neste ciclo
    const rows = await results();
    expect(rows.map((x) => x.decision).sort()).toEqual(["SEND_FAILED", "WOULD_SEND"]);
    const [alert] = await t.sql().query<{ value: { code: string } }>(`SELECT value FROM app_settings WHERE key = 'meli_last_alert'`);
    expect(alert.value.code).toBe("ADS_AUTO_SEND_SEND_FAILED");
    // Ciclo seguinte: o recusado não é repetido; o outro é enviado.
    await send();
    expect(posts(w, "pedidos")).toHaveLength(2);
    expect((await results()).map((x) => x.decision).sort()).toEqual(["SEND_FAILED", "SENT"]);
  });

  it("cancelado no ML depois da última leitura: relê antes de enviar, não cadastra cliente nem envia", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    w.clientes.length = 0;
    await t.sql().execute(`DELETE FROM ads_customers`);
    await recent(id, w);
    // O ML cancelou, mas o evento ainda não foi processado: no integrador o pedido continua pago.
    const [orderId] = [...w.orders.keys()];
    w.orders.set(orderId, { ...w.orders.get(orderId)!, status: "cancelled" });
    await send();
    expect(w.adsPosts).toHaveLength(0);
    const [row] = await results();
    expect(row.decision).toBe("BLOCKED");
    expect(row.issues.map((i) => i.code)).toContain("order_cancelled");
    const [o] = await t.sql().query<{ status: string }>(`SELECT order_status AS status FROM marketplace_order_inbox WHERE id = $1::bigint`, [id]);
    expect(o.status).toBe("cancelled");
  });

  it("timeout na ADS: resultado incerto, alerta e nunca é reenviado sozinho", async () => {
    const w = mockWorld();
    useHomologation();
    const id = await readyOrder(w);
    await recent(id, w);
    w.postMode.push("timeout");
    await send();
    expect((await results())[0]).toMatchObject({ decision: "SEND_UNKNOWN" });
    const [alert] = await t.sql().query<{ value: { code: string } }>(`SELECT value FROM app_settings WHERE key = 'meli_last_alert'`);
    expect(alert.value.code).toBe("ADS_AUTO_SEND_SEND_UNKNOWN");
    await send();
    await send();
    expect(posts(w, "pedidos")).toHaveLength(1);
  });

  it("limite de envios por ciclo: o excedente fica para o ciclo seguinte", async () => {
    const w = mockWorld();
    useHomologation();
    const a = await readyOrder(w, "2000019348156016");
    const b = await readyOrder(w, "2000019348156017");
    await recent(a, w);
    await recent(b, w);
    expect((await send({ maxSendsPerTick: 1 })).sent.mercadolivre).toBe(1);
    expect(posts(w, "pedidos")).toHaveLength(1);
    expect((await send({ maxSendsPerTick: 1 })).sent.mercadolivre).toBe(1);
    expect(posts(w, "pedidos")).toHaveLength(2);
  });
});
