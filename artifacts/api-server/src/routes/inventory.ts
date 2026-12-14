import { Router, type Request, type Response } from "express";
import { query } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { createInboxAndPush, findInventoryResponsibleUserIds } from "../lib/notifications.js";
import { fallbackInventoryRoles, shouldConsiderInventoryLowStock } from "../lib/notification-rules.js";
import { requireAdmin } from "../lib/auth-middleware.js";

const router = Router();

// MULTI_STORE_INVENTORY_SOURCE_V2
const DEALME_ERP_BASE_URL = String(process.env.DEALME_ERP_BASE_URL || "").replace(/\/+$/, "");
const DEALME_INVENTORY_API_KEY = String(process.env.DEALME_INVENTORY_API_KEY || "");
const BUZZPICK_ERP_BASE_URL = String(process.env.BUZZPICK_ERP_BASE_URL || "").replace(/\/+$/, "");
const BUZZPICK_INVENTORY_API_KEY = String(process.env.BUZZPICK_INVENTORY_API_KEY || "");

const LOW_STOCK_THRESHOLD = 10;
const ALERT_DEDUP_HOURS = 24;
const NO_MOVEMENT_DAYS = 10;

type SourceStore = "dealme" | "buzzpick";

interface InventorySource {
  key: SourceStore;
  label: string;
  baseUrl: string;
  apiKey: string;
}

const INVENTORY_SOURCES: InventorySource[] = [
  {
    key: "dealme",
    label: "Dealme",
    baseUrl: DEALME_ERP_BASE_URL,
    apiKey: DEALME_INVENTORY_API_KEY,
  },
  {
    key: "buzzpick",
    label: "Buzzpick",
    baseUrl: BUZZPICK_ERP_BASE_URL,
    apiKey: BUZZPICK_INVENTORY_API_KEY,
  },
];

interface InventoryVariant {
  variantId: string;
  name: string;
  sku: string | null;
  options: Record<string, string>;
  physicalQty: number | null;
  reservedQty: number | null;
  availableQty: number | null;
  stockStatus: string;
  updatedAt: string | null;
}

function normalizeVariants(input: unknown): InventoryVariant[] {
  if (!Array.isArray(input)) return [];
  const qty = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  return input.flatMap((v): InventoryVariant[] => {
    if (!v || typeof v !== "object" || typeof v.variantId !== "string" || !v.variantId) return [];
    const stockStatus = typeof v.stockStatus === "string" ? v.stockStatus : "unknown";
    return [{
      variantId: v.variantId,
      name: typeof v.name === "string" ? v.name : "",
      sku: typeof v.sku === "string" ? v.sku : null,
      options: v.options && typeof v.options === "object" && !Array.isArray(v.options)
        ? Object.fromEntries(Object.entries(v.options).filter(([, value]) => typeof value === "string")) as Record<string, string> : {},
      physicalQty: qty(v.physicalQty),
      reservedQty: qty(v.reservedQty),
      availableQty: stockStatus === "current" ? qty(v.availableQty) : null,
      stockStatus,
      updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : null,
    }];
  });
}

interface InventoryProduct {
  variants: InventoryVariant[];
  id: number;
  sourceProductId: string;
  sourceStore: SourceStore;
  storeName: string;
  name: string;
  sku: string;
  unit: string;
  physicalQty: number;
  currentStock: number;
  reservedQty: number;
  availableStock: number;
  minStock: number;
  sellingPrice: null;
  costPrice: null;
  warehouseLocation: string;
  isBundle: boolean;
  updatedAt: string;
}

interface ErpInventoryItem {
  variants?: unknown;
  productId: string;
  name: string;
  sku: string;
  physicalQty: number;
  reservedQty: number;
  availableQty: number;
  shortageQty: number;
  updatedAt: string | null;
}

interface ErpInventoryResponse {
  success: boolean;
  data: ErpInventoryItem[];
  pagination?: { total: number; page: number; limit: number; totalPages: number };
}

interface ErpSalesRateItem {
  productId: string;
  name: string;
  sku: string;
  sold7: number;
  sold14: number;
  sold30: number;
  dailyRate7: number;
  dailyRate14: number;
  dailyRate30: number;
  lastSaleAt: string | null;
}

interface ErpSalesRateResponse {
  success: boolean;
  data: ErpSalesRateItem[];
  windowDays: number;
  generatedAt: string;
}

interface SalesRateResult {
  source: InventorySource;
  payload: ErpSalesRateResponse;
}

// Dealme IDs must remain unchanged because tasks and stock-state records already
// reference them. Buzzpick uses the negative integer range, which guarantees that
// it can never collide with existing positive Dealme IDs.
function stableNumericProductId(sourceId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < sourceId.length; i++) {
    hash ^= sourceId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) & 0x7fffffff) || 1;
}

function sourceNumericProductId(source: SourceStore, sourceId: string): number {
  const positiveId = stableNumericProductId(sourceId);
  return source === "dealme" ? positiveId : -positiveId;
}

function enabledSources(): InventorySource[] {
  return INVENTORY_SOURCES.filter((source) => source.baseUrl && source.apiKey);
}

async function fetchInventorySource(source: InventorySource): Promise<InventoryProduct[]> {
  const products: InventoryProduct[] = [];
  const seenProductIds = new Set<string>();
  const requestedLimit = 500;

  let page = 1;
  let totalPages = 1;

  do {
    const url = new URL("/api/inventory/media-buying", source.baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("limit", String(requestedLimit));

    const response = await fetch(url, {
      headers: { "X-Inventory-Api-Key": source.apiKey },
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(
        `${source.label} inventory API failed on page ${page}: ${response.status}`
      );
    }

    const payload = (await response.json()) as ErpInventoryResponse;
    const pageItems = Array.isArray(payload.data) ? payload.data : [];

    for (const item of pageItems) {
      const sourceProductId = String(item.productId || "").trim();

      if (!sourceProductId) {
        logger.warn(
          { source: source.key, page, item },
          "Inventory item skipped because productId is missing"
        );
        continue;
      }

      if (seenProductIds.has(sourceProductId)) {
        logger.warn(
          { source: source.key, page, sourceProductId },
          "Duplicate inventory product skipped"
        );
        continue;
      }

      seenProductIds.add(sourceProductId);

      const physicalQty = Number(item.physicalQty || 0);
      const reservedQty = Number(item.reservedQty || 0);

      const safePhysicalQty = Number.isFinite(physicalQty) ? physicalQty : 0;
      const safeReservedQty = Number.isFinite(reservedQty) ? reservedQty : 0;

      const calculatedAvailableQty = Math.max(
        0,
        safePhysicalQty - safeReservedQty
      );

      const receivedAvailableQty = Number(item.availableQty);

      if (
        Number.isFinite(receivedAvailableQty)
        && receivedAvailableQty !== calculatedAvailableQty
      ) {
        logger.warn(
          {
            source: source.key,
            sourceProductId,
            physicalQty: safePhysicalQty,
            reservedQty: safeReservedQty,
            receivedAvailableQty,
            calculatedAvailableQty,
          },
          "ERP available quantity mismatch; dashboard uses physical minus reserved"
        );
      }

      products.push({
        id: sourceNumericProductId(source.key, sourceProductId),
        sourceProductId,
        variants: normalizeVariants(item.variants),
        sourceStore: source.key,
        storeName: source.label,
        name: item.name || "",
        sku: item.sku || "",
        unit: "قطعة",

        // The dashboard's displayed stock is always available stock
        // after subtracting reservations.
        physicalQty: safePhysicalQty,
        currentStock: calculatedAvailableQty,
        reservedQty: safeReservedQty,
        availableStock: calculatedAvailableQty,

        minStock: LOW_STOCK_THRESHOLD,
        sellingPrice: null,
        costPrice: null,
        warehouseLocation: `مخزن ${source.label}`,
        isBundle: false,
        updatedAt: item.updatedAt || new Date().toISOString(),
      });
    }

    const pagination = payload.pagination;

    const reportedTotalPages = Number(pagination?.totalPages || 0);
    const reportedTotal = Number(pagination?.total || 0);
    const reportedLimit = Number(pagination?.limit || requestedLimit);

    if (reportedTotalPages > 0) {
      totalPages = reportedTotalPages;
    } else if (reportedTotal > 0 && reportedLimit > 0) {
      totalPages = Math.max(
        1,
        Math.ceil(reportedTotal / reportedLimit)
      );
    } else if (pageItems.length >= requestedLimit) {
      totalPages = page + 1;
    } else {
      totalPages = page;
    }

    page += 1;

    if (page > 1000) {
      throw new Error(
        `${source.label} inventory pagination exceeded safe limit`
      );
    }
  } while (page <= totalPages);

  logger.info(
    {
      source: source.key,
      productCount: products.length,
      pagesFetched: page - 1,
    },
    "Inventory source fully loaded with available quantities"
  );

  return products;
}

export async function fetchAllInventory(): Promise<{
  products: InventoryProduct[];
  availableSources: SourceStore[];
  failedSources: SourceStore[];
}> {
  const sources = enabledSources();
  if (!sources.length) {
    throw new Error("Inventory integration environment variables are missing");
  }

  const results = await Promise.allSettled(
    sources.map(async (source) => ({
      source,
      products: await fetchInventorySource(source),
    }))
  );

  const products: InventoryProduct[] = [];
  const availableSources: SourceStore[] = [];
  const failedSources: SourceStore[] = [];

  results.forEach((result, index) => {
    const source = sources[index];
    if (result.status === "fulfilled") {
      products.push(...result.value.products);
      availableSources.push(source.key);
    } else {
      failedSources.push(source.key);
      logger.warn(
        { err: result.reason, source: source.key },
        "Inventory source failed; returning other available sources"
      );
    }
  });

  if (!availableSources.length) {
    throw new Error("All configured inventory sources failed");
  }

  return { products, availableSources, failedSources };
}

async function fetchSalesRateSource(source: InventorySource): Promise<SalesRateResult> {
  const url = new URL("/api/inventory/media-buying-sales-rate", source.baseUrl);
  const response = await fetch(url, {
    headers: { "X-Inventory-Api-Key": source.apiKey },
  });

  if (!response.ok) {
    throw new Error(`${source.label} sales-rate API failed: ${response.status}`);
  }

  return {
    source,
    payload: (await response.json()) as ErpSalesRateResponse,
  };
}

async function fetchAllSalesRates(): Promise<{
  results: SalesRateResult[];
  failedSources: SourceStore[];
}> {
  const sources = enabledSources();
  if (!sources.length) {
    throw new Error("Inventory integration environment variables are missing");
  }

  const settled = await Promise.allSettled(sources.map(fetchSalesRateSource));
  const results: SalesRateResult[] = [];
  const failedSources: SourceStore[] = [];

  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      results.push(result.value);
    } else {
      failedSources.push(sources[index].key);
      logger.warn(
        { err: result.reason, source: sources[index].key },
        "Sales-rate source failed; returning other available sources"
      );
    }
  });

  if (!results.length) {
    throw new Error("All configured sales-rate sources failed");
  }

  return { results, failedSources };
}

interface RestockPreference {
  source_store: SourceStore;
  source_product_id: string;
  restockable: boolean;
  updated_at: Date;
}

function restockKey(store: SourceStore, sourceProductId: string): string {
  return JSON.stringify([store, sourceProductId]);
}

async function getRestockPreferences(): Promise<Map<string, RestockPreference>> {
  const rows = await query<RestockPreference>(
    `SELECT source_store, source_product_id, restockable, updated_at FROM inventory_restock_preferences`
  );
  return new Map(rows.map(row => [restockKey(row.source_store, row.source_product_id), row]));
}

router.put("/inventory/products/:productId/restockable", requireAdmin, async (req: Request, res: Response) => {
  const productId = Number(req.params.productId);
  const { sourceStore, sourceProductId, restockable } = req.body ?? {};
  if (
    !Number.isSafeInteger(productId) ||
    (sourceStore !== "dealme" && sourceStore !== "buzzpick") ||
    typeof sourceProductId !== "string" || !sourceProductId ||
    sourceNumericProductId(sourceStore, sourceProductId) !== productId ||
    typeof restockable !== "boolean"
  ) {
    return res.status(400).json({ error: "بيانات المنتج أو حالة تجديد المخزون غير صحيحة" });
  }
  try {
    await query(
      `INSERT INTO inventory_restock_preferences (source_store, source_product_id, restockable)
       VALUES ($1, $2, $3)
       ON CONFLICT (source_store, source_product_id) DO UPDATE
       SET restockable = EXCLUDED.restockable, updated_at = NOW()
       WHERE inventory_restock_preferences.restockable IS DISTINCT FROM EXCLUDED.restockable`,
      [sourceStore, sourceProductId, restockable]
    );
    return res.json({ restockable });
  } catch (err) {
    logger.error({ err }, "Failed to save inventory restock preference");
    return res.status(500).json({ error: "فشل حفظ حالة تجديد المخزون" });
  }
});

export async function checkInventoryAlerts(): Promise<void> {
  try {
    const { products } = await fetchAllInventory();

    const stateRows = await query<{
      product_id: number;
      last_stock: number;
      alert_sent_at: Date | null;
      updated_at: Date | null;
    }>(`SELECT product_id, last_stock, alert_sent_at, updated_at FROM inventory_stock_state`);
    const preferences = await getRestockPreferences();
    const stateMap = new Map(stateRows.map((row) => [row.product_id, row]));

    let lowCount = 0;
    let restockCount = 0;

    for (const product of products) {
      const previous = stateMap.get(product.id);
      const previousStock = previous?.last_stock ?? null;
      const alertSentAt = previous?.alert_sent_at ?? null;
      const preference = preferences.get(restockKey(product.sourceStore, product.sourceProductId));
      const reenabled = preference?.restockable === false && previous?.updated_at != null &&
        new Date(preference.updated_at).getTime() > new Date(previous.updated_at).getTime();
      const wasLow =
        previousStock !== null &&
        previousStock > 0 &&
        previousStock <= LOW_STOCK_THRESHOLD;

      if (shouldConsiderInventoryLowStock({
        stock: product.availableStock,
        previousStock,
        threshold: LOW_STOCK_THRESHOLD,
        restockable: preference?.restockable === true,
        reenabled,
      })) {
        const dedupMs = ALERT_DEDUP_HOURS * 60 * 60 * 1000;
        const shouldSend =
          !alertSentAt ||
          Date.now() - new Date(alertSentAt).getTime() > dedupMs;

        if (shouldSend) {
          const responsibleUserIds = await findInventoryResponsibleUserIds(product.id);
          await createInboxAndPush({
            eventType: "inventory_low_stock",
            recipientUserIds: responsibleUserIds,
            recipientRoles: fallbackInventoryRoles(responsibleUserIds.length > 0),
            title: `⚠️ مخزون منخفض — ${product.storeName}`,
            body: `${product.name} — متبقي ${product.availableStock} قطعة فقط`,
            url: "/inventory",
            metadata: {
              productId: product.id,
              sourceStore: product.sourceStore,
              availableStock: product.availableStock,
            },
          });
          lowCount++;
          await query(
            `INSERT INTO inventory_stock_state
               (product_id, product_name, last_stock, alert_sent_at, updated_at)
             VALUES ($1, $2, $3, NOW(), NOW())
             ON CONFLICT (product_id) DO UPDATE SET
               product_name = $2,
               last_stock = $3,
               alert_sent_at = NOW(),
               updated_at = NOW()`,
            [
              product.id,
              `${product.storeName}: ${product.name}`,
              product.availableStock,
            ]
          );
          continue;
        }
      }

      if (wasLow && product.availableStock > LOW_STOCK_THRESHOLD) {
        const responsibleUserIds = await findInventoryResponsibleUserIds(product.id);
        await createInboxAndPush({
          eventType: "inventory_restock",
          recipientUserIds: responsibleUserIds,
          recipientRoles: fallbackInventoryRoles(responsibleUserIds.length > 0),
          title: `✅ تم إعادة تعبئة المخزون — ${product.storeName}`,
          body: `${product.name} — الكمية المتاحة: ${product.availableStock} قطعة`,
          url: "/inventory",
          metadata: {
            productId: product.id,
            sourceStore: product.sourceStore,
            availableStock: product.availableStock,
          },
        });
        restockCount++;
        await query(
          `INSERT INTO inventory_stock_state
             (product_id, product_name, last_stock, alert_sent_at, updated_at)
           VALUES ($1, $2, $3, NULL, NOW())
           ON CONFLICT (product_id) DO UPDATE SET
             product_name = $2,
             last_stock = $3,
             alert_sent_at = NULL,
             updated_at = NOW()`,
          [
            product.id,
            `${product.storeName}: ${product.name}`,
            product.availableStock,
          ]
        );
        continue;
      }

      await query(
        `INSERT INTO inventory_stock_state
           (product_id, product_name, last_stock, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (product_id) DO UPDATE SET
           product_name = $2,
           last_stock = $3,
           updated_at = NOW()`,
        [
          product.id,
          `${product.storeName}: ${product.name}`,
          product.availableStock,
        ]
      );
    }

    if (lowCount > 0 || restockCount > 0) {
      logger.info({ lowCount, restockCount }, "Inventory alerts sent");
    } else {
      logger.info(
        { checked: products.length },
        "Inventory alert check complete — no alerts"
      );
    }
  } catch (err) {
    logger.warn({ err }, "checkInventoryAlerts failed");
  }
}

router.get("/inventory/products", async (_req: Request, res: Response) => {
  try {
    const result = await fetchAllInventory();

    if (result.failedSources.length > 0) {
      throw new Error(
        `Inventory sources failed: ${result.failedSources.join(", ")}`
      );
    }

    res.setHeader(
      "Cache-Control",
      "private, no-store, no-cache, must-revalidate, max-age=0"
    );
    const preferences = await getRestockPreferences();
    res.json(result.products.map(product => ({
      ...product,
      restockable: preferences.get(restockKey(product.sourceStore, product.sourceProductId))?.restockable === true,
    })));
  } catch (err) {
    logger.error({ err }, "inventory/products failed");
    res.status(502).json({ error: "فشل جلب المخزون من مصادر ERP" });
  }
});

router.get("/inventory/products/stats", async (_req: Request, res: Response) => {
  try {
    const { products, availableSources, failedSources } = await fetchAllInventory();

    if (failedSources.length > 0) {
      throw new Error(
        `Inventory sources failed: ${failedSources.join(", ")}`
      );
    }

    res.setHeader(
      "Cache-Control",
      "private, no-store, no-cache, must-revalidate, max-age=0"
    );

    res.json({
      totalProducts: products.length,
      lowStockCount: products.filter(
        (product) =>
          product.availableStock > 0 &&
          product.availableStock <= LOW_STOCK_THRESHOLD
      ).length,
      totalMovementsToday: 0,
      totalSalesToday: 0,
      totalInToday: 0,
      totalPhysicalQty: products.reduce(
        (sum, product) => sum + product.physicalQty,
        0
      ),
      totalReservedQty: products.reduce(
        (sum, product) => sum + product.reservedQty,
        0
      ),
      totalAvailableQty: products.reduce(
        (sum, product) => sum + product.availableStock,
        0
      ),
      source: "multi-erp-inventory",
      availableSources,
      failedSources,
    });
  } catch (err) {
    logger.error({ err }, "inventory/products/stats failed");
    res.status(502).json({ error: "فشل جلب إحصائيات المخزون" });
  }
});

router.get("/inventory/no-movement", async (_req: Request, res: Response) => {
  try {
    const { results, failedSources } = await fetchAllSalesRates();

    if (failedSources.length > 0) {
      throw new Error(
        `Sales-rate sources failed: ${failedSources.join(", ")}`
      );
    }

    const cutoff = Date.now() - NO_MOVEMENT_DAYS * 86400000;
    const activeProductIds = results.flatMap(({ source, payload }) =>
      (payload.data || [])
        .filter((item) => {
          const lastSale = item.lastSaleAt ? Date.parse(item.lastSaleAt) : NaN;
          if (Number.isFinite(lastSale)) return lastSale >= cutoff;
          if (Number(item.sold7 || 0) > 0) return true;
          if (Number(item.sold14 || 0) > 0) {
            throw new Error(`${source.label}: missing lastSaleAt for recent sales`);
          }
          return false;
        })
        .map((item) => sourceNumericProductId(source.key, item.productId))
    );

    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      sinceDate: new Date(cutoff).toISOString(),
      activeProductIds,
      available: true,
      source: "multi-erp-shipment-out-movements",
      availableSources: results.map((result) => result.source.key),
      failedSources,
    });
  } catch (err) {
    logger.error({ err }, "inventory/no-movement failed");
    res.status(502).json({ error: "فشل جلب بيانات حركة المبيعات" });
  }
});

router.get("/inventory/sales-rate", async (_req: Request, res: Response) => {
  try {
    const { results, failedSources } = await fetchAllSalesRates();

    if (failedSources.length > 0) {
      throw new Error(
        `Sales-rate sources failed: ${failedSources.join(", ")}`
      );
    }

    const rates: Record<number, {
      sold7: number;
      sold14: number;
      sold30: number;
      dailyRate7: number;
      dailyRate14: number;
      dailyRate30: number;
      lastSaleAt: string | null;
    }> = {};

    for (const { source, payload } of results) {
      for (const item of payload.data || []) {
        rates[sourceNumericProductId(source.key, item.productId)] = {
          sold7: Number(item.sold7 || 0),
          sold14: Number(item.sold14 || 0),
          sold30: Number(item.sold30 || 0),
          dailyRate7: Number(item.dailyRate7 || 0),
          dailyRate14: Number(item.dailyRate14 || 0),
          dailyRate30: Number(item.dailyRate30 || 0),
          lastSaleAt: item.lastSaleAt || null,
        };
      }
    }

    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      generatedAt: new Date().toISOString(),
      rates,
      available: true,
      source: "multi-erp-shipment-out-movements",
      availableSources: results.map((result) => result.source.key),
      failedSources,
    });
  } catch (err) {
    logger.error({ err }, "inventory/sales-rate failed");
    res.status(502).json({ error: "فشل جلب معدلات المبيعات" });
  }
});

// ── Product/platform media-buyer assignments ─────────────────────────────────

const MEDIA_PLATFORMS = new Set(["meta", "google", "tiktok"]);

router.get("/inventory/media-assignments", async (_req: Request, res: Response) => {
  const rows = await query<{
    inventory_product_id: number;
    product_name: string;
    source_store: string;
    platform: string;
    assigned_to_id: number;
    assigned_to_name: string;
    is_active: boolean;
  }>(`
    SELECT
      inventory_product_id,
      product_name,
      source_store,
      platform,
      assigned_to_id,
      assigned_to_name,
      is_active
    FROM inventory_media_assignments
    WHERE is_active = TRUE
    ORDER BY inventory_product_id, platform
  `);
  res.json(rows);
});

router.put("/inventory/media-assignments/:productId/:platform", async (req: Request, res: Response) => {
  const productId = Number(String(req.params.productId));
  const platform = String(req.params.platform || "").toLowerCase();
  const assignedToId = req.body?.assigned_to_id == null ? null : Number(req.body.assigned_to_id);
  const productName = String(req.body?.product_name || "").trim();
  const sourceStore = String(req.body?.source_store || "").trim();

  if (!Number.isSafeInteger(productId) || productId === 0) {
    return res.status(400).json({ error: "productId غير صحيح" });
  }
  if (!MEDIA_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: "المنصة غير صحيحة" });
  }

  if (req.session!.role !== "admin") {
    const leaderRows = await query<{id:number}>(`SELECT t.id FROM buyer_teams t JOIN buyer_team_products p ON p.team_id=t.id WHERE t.leader_user_id=$1 AND p.inventory_product_id=$2`,[req.session!.userId,productId]);
    if (!leaderRows.length) return res.status(403).json({error:"المنتج غير تابع لفريقك"});
    if (assignedToId !== null) {
      const allowed = await query(`SELECT 1 FROM buyer_team_members WHERE team_id=$1 AND user_id=$2`,[leaderRows[0].id,assignedToId]);
      if (!allowed.length) return res.status(403).json({error:"لا يمكن توزيع المنصة خارج أعضاء الفريق"});
    }
  }

  if (assignedToId === null) {
    await query(
      `DELETE FROM inventory_media_assignments WHERE inventory_product_id = $1 AND platform = $2`,
      [productId, platform]
    );
    return res.json({ ok: true, deleted: true });
  }

  if (!Number.isSafeInteger(assignedToId)) {
    return res.status(400).json({ error: "الميديا باير غير صحيح" });
  }
  if (!productName || !sourceStore) {
    return res.status(400).json({ error: "بيانات المنتج ناقصة" });
  }

  const [buyer] = await query<{ id: number; username: string }>(`
    SELECT id, username
    FROM users
    WHERE id = $1 AND role = 'media_buyer' AND deleted_at IS NULL
  `, [assignedToId]);

  if (!buyer) {
    return res.status(400).json({ error: "المستخدم ليس ميديا باير نشط" });
  }

  const [row] = await query(`
    INSERT INTO inventory_media_assignments (
      inventory_product_id,
      product_name,
      source_store,
      platform,
      assigned_to_id,
      assigned_to_name,
      is_active,
      updated_at
    )
    VALUES ($1,$2,$3,$4,$5,$6,TRUE,NOW())
    ON CONFLICT (inventory_product_id, platform) DO UPDATE SET
      product_name = EXCLUDED.product_name,
      source_store = EXCLUDED.source_store,
      assigned_to_id = EXCLUDED.assigned_to_id,
      assigned_to_name = EXCLUDED.assigned_to_name,
      is_active = TRUE,
      updated_at = NOW()
    RETURNING *
  `, [productId, productName, sourceStore, platform, buyer.id, buyer.username]);

  res.json(row);
});

router.post("/inventory/check-alerts", async (_req: Request, res: Response) => {
  try {
    await checkInventoryAlerts();
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "Manual inventory check failed");
    res.status(500).json({ error: "فشل الفحص" });
  }
});

export default router;
