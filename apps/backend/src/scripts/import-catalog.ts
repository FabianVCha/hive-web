import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys, Modules, ProductStatus } from "@medusajs/framework/utils";
import { createProductsWorkflow } from "@medusajs/medusa/core-flows";

const CATALOG_PATH = resolve(process.cwd(), "../../data/approved/catalog.json");

type Summary = {
  created: number;
  updated: number;
  skippedDraftHandles: string[];
  categoriesCreated: number;
};

export default async function importApprovedCatalog({ container }: ExecArgs): Promise<Summary> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
  const productService = container.resolve(Modules.PRODUCT);
  const salesChannelService = container.resolve(Modules.SALES_CHANNEL);
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const query = container.resolve(ContainerRegistrationKeys.QUERY);

  // The legacy file import owns a bootstrap catalog, never a Hive-managed one.
  if (await db("hive_inventory_link").select("source").first()) {
    throw new Error("Catalog file imports are disabled once Hive inventory is mapped");
  }
  const salesChannelId = process.env.CATALOG_IMPORT_SALES_CHANNEL_ID;
  if (!salesChannelId) throw new Error("CATALOG_IMPORT_SALES_CHANNEL_ID is required");
  const salesChannel = await salesChannelService.retrieveSalesChannel(salesChannelId);
  if (salesChannel.is_disabled) throw new Error("The selected catalog sales channel is disabled");
  // The schema package is ESM and this app compiles to CommonJS.
  const { validateCatalog } = await import("@hive-web/catalog-schema");

  const raw = JSON.parse(await readFile(CATALOG_PATH, "utf8"));
  const { ok, errors, catalog } = validateCatalog(raw);

  if (!ok) {
    logger.error(`[catalog] approved catalog is invalid:\n- ${errors.join("\n- ")}`);
    throw new Error("approved catalog failed validation; nothing was imported");
  }

  const summary: Summary = { created: 0, updated: 0, skippedDraftHandles: [], categoriesCreated: 0 };

  // Validate every identity before writing categories or products. A renamed
  // handle or SKU already present in another channel needs explicit reconciliation.
  const matches = new Map<string, { id: string; status: string }>();
  for (const product of catalog.products) {
    const [existing] = await productService.listProducts(
      { handle: product.handle }, { select: ["id", "status", "metadata"] },
    );
    const variants = await productService.listProductVariants({ sku: product.reference }, { take: 2 });
    if (!existing && variants.length === 0) continue;
    if (!existing || variants.length !== 1 || variants[0].product_id !== existing.id ||
        existing.metadata?.reference !== product.reference) {
      throw new Error("Catalog handle, SKU and reference require reconciliation before import");
    }
    const { data: channelLinks } = await query.graph({
      entity: "product_sales_channel", fields: ["product_id"],
      filters: { product_id: existing.id, sales_channel_id: salesChannel.id },
    });
    if (channelLinks.length !== 1) throw new Error("Existing catalog product is outside the selected sales channel");
    matches.set(product.handle, existing);
  }

  const categoryIdByHandle = new Map<string, string>();
  const existingCategories = await productService.listProductCategories({}, { select: ["id", "handle"] });
  for (const category of existingCategories) {
    if (category.handle) {
      categoryIdByHandle.set(category.handle, category.id);
    }
  }

  for (const category of catalog.categories) {
    if (categoryIdByHandle.has(category.handle)) {
      continue;
    }
    const created = await productService.createProductCategories({
      handle: category.handle,
      name: category.name,
      is_active: true,
    });
    categoryIdByHandle.set(category.handle, created.id);
    summary.categoriesCreated += 1;
  }

  for (const product of catalog.products) {
    const existing = matches.get(product.handle);

    const metadata = {
      reference: product.reference,
      approved_by: product.approved_by,
      approved_at: product.approved_at,
      content_variants: product.content_variants,
    };

    if (existing) {
      // Never publish from the importer: publication is a human decision.
      await productService.updateProducts(existing.id, {
        title: product.title,
        description: product.description ?? undefined,
        metadata,
        category_ids: [categoryIdByHandle.get(product.category)!],
      });
      summary.updated += 1;
      if (existing.status === ProductStatus.DRAFT) {
        summary.skippedDraftHandles.push(product.handle);
      }
      continue;
    }

    await createProductsWorkflow(container).run({
      input: {
        products: [
          {
            title: product.title,
            handle: product.handle,
            description: product.description ?? product.summary ?? undefined,
            status: ProductStatus.DRAFT,
            category_ids: [categoryIdByHandle.get(product.category)!],
            metadata,
            options: [{ title: "Presentación", values: ["Única"] }],
            variants: [
              {
                title: "Única",
                sku: product.reference,
                manage_inventory: true,
                allow_backorder: false,
                options: { Presentación: "Única" },
                ...(product.price_cop !== null
                  ? { prices: [{ currency_code: "cop", amount: product.price_cop }] }
                  : {}),
              },
            ],
            sales_channels: [{ id: salesChannel.id }],
          },
        ],
      },
    });
    summary.created += 1;
    summary.skippedDraftHandles.push(product.handle);
  }

  logger.info(
    `[catalog] created=${summary.created} updated=${summary.updated} ` +
      `categories=${summary.categoriesCreated} drafts_pending_review=${summary.skippedDraftHandles.length}`
  );

  return summary;
}
