import type { MedusaContainer } from "@medusajs/framework/types";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";

const identifiers = ["source", "project_id", "sku", "location_id", "sales_channel_id", "region_id"] as const;
type Plan = Record<typeof identifiers[number], string> & { expected_stocked: number };
type Binding = { medusa_variant_id: string; inventory_item_id: string; sales_channel_id: string };

export function parseStockPlan(input: unknown): Plan {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid Hive stock plan");
  const plan = input as Plan;
  for (const key of identifiers) {
    const value = plan[key];
    if (typeof value !== "string" || !value.length || value.length > 200 || value.trim() !== value) {
      throw new Error(`Invalid stock plan field: ${key}`);
    }
  }
  if (!Number.isSafeInteger(plan.expected_stocked) || plan.expected_stocked < 0) {
    throw new Error("Invalid stock plan field: expected_stocked");
  }
  return plan;
}

export async function prepareMappedStock(container: MedusaContainer, plan: Plan, apply = false) {
  if (apply && process.env.HIVE_STOCK_POSTGRES_LOCKING !== "1") {
    throw new Error("Applying stock flags requires the PostgreSQL locking provider");
  }
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const filter = { source: plan.source, project_id: plan.project_id, sku: plan.sku, location_id: plan.location_id };
  const link = await db<Binding>("hive_inventory_link").where(filter).first();
  if (!link || link.sales_channel_id !== plan.sales_channel_id) throw new Error("No matching scoped inventory mapping");
  const inventory = container.resolve(Modules.INVENTORY);
  const product = container.resolve(Modules.PRODUCT);
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const locking = container.resolve(Modules.LOCKING);
  return locking.execute([link.inventory_item_id], async () => {
    const current = await db<Binding>("hive_inventory_link").where(filter).first();
    if (!current || current.medusa_variant_id !== link.medusa_variant_id ||
        current.inventory_item_id !== link.inventory_item_id || current.sales_channel_id !== link.sales_channel_id) {
      throw new Error("Inventory mapping changed; review the plan again");
    }
    const region = await container.resolve(Modules.REGION).retrieveRegion(plan.region_id, { relations: ["countries"] });
    const channel = await container.resolve(Modules.SALES_CHANNEL).retrieveSalesChannel(plan.sales_channel_id);
    const location = await container.resolve(Modules.STOCK_LOCATION).retrieveStockLocation(plan.location_id, { relations: ["address"] });
    if (region.currency_code !== "cop" || !region.countries?.some(c => c.iso_2 === "co") ||
        channel.is_disabled || location.address?.country_code?.toLowerCase() !== "co") {
      throw new Error("The stock plan requires an enabled channel, COP region and Colombian location");
    }
    const variant = await product.retrieveProductVariant(link.medusa_variant_id, { relations: ["product"] });
    const candidates = await product.listProductVariants({ sku: plan.sku }, { take: 2, select: ["id"] });
    const item = await inventory.retrieveInventoryItem(link.inventory_item_id);
    if (!variant.product_id || variant.sku !== plan.sku || item.sku !== plan.sku || variant.product?.metadata?.reference !== plan.sku ||
        candidates.length !== 1 || candidates[0].id !== variant.id) {
      throw new Error("SKU or catalog reference does not uniquely match the mapped variant");
    }
    const { data: items } = await query.graph({
      entity: "product_variant_inventory_item", fields: ["inventory_item_id", "required_quantity"],
      filters: { variant_id: variant.id },
    });
    const { data: products } = await query.graph({
      entity: "product_sales_channel", fields: ["product_id"],
      filters: { product_id: variant.product_id, sales_channel_id: plan.sales_channel_id },
    });
    const { data: locations } = await query.graph({
      entity: "sales_channel_location", fields: ["stock_location_id"],
      filters: { stock_location_id: plan.location_id, sales_channel_id: plan.sales_channel_id },
    });
    const { data: owners } = await query.graph({
      entity: "product_variant_inventory_item", fields: ["variant_id"],
      filters: { inventory_item_id: link.inventory_item_id },
    });
    if (items.length !== 1 || items[0].inventory_item_id !== item.id ||
        Number(items[0].required_quantity) !== 1 || owners.length !== 1 || owners[0].variant_id !== variant.id ||
        products.length !== 1 || locations.length !== 1) {
      throw new Error("Explicit variant, inventory item, channel and location links do not match");
    }
    const levels = await inventory.listInventoryLevels({ inventory_item_id: item.id, location_id: plan.location_id });
    if (levels.length !== 1 || Number(levels[0].stocked_quantity) !== plan.expected_stocked) {
      throw new Error("Opening stock differs from the reviewed plan or has not been initialized");
    }
    const needsChange = !variant.manage_inventory || variant.allow_backorder;
    if (apply && needsChange) {
      // Only update the two flags. The full variant workflow also manages inventory
      // links; these have already been verified and must be left untouched.
      await product.updateProductVariants(variant.id, { manage_inventory: true, allow_backorder: false });
    }
    return { variant_id: variant.id, stocked_quantity: plan.expected_stocked,
      outcome: needsChange ? (apply ? "applied" : "would-change") : "unchanged" };
  });
}
