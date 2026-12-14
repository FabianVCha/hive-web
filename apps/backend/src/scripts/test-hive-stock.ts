import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys, Modules, ProductStatus } from "@medusajs/framework/utils";
import { createWorkflow, WorkflowResponse } from "@medusajs/framework/workflows-sdk";
import { createProductsWorkflow, reserveInventoryStep } from "@medusajs/medusa/core-flows";
import { parseStockPlan, prepareMappedStock } from "../modules/hive-integration/stock";
import importApprovedCatalog from "./import-catalog";

const scope = { source: "test-stock-source", project_id: "test-stock-project" };
const sku = "TEST-HIVE-STOCK";

export default async function testHiveStock({ container }: ExecArgs) {
  if (!process.env.DATABASE_URL || new URL(process.env.DATABASE_URL).pathname !== "/hive_persistence_test") {
    throw new Error("A disposable hive_persistence_test database is required");
  }
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const inventory = container.resolve(Modules.INVENTORY);
  const products = container.resolve(Modules.PRODUCT);
  const action = process.env.HIVE_STOCK_TEST_ACTION;
  if (action === "prepare") {
    const region = await container.resolve(Modules.REGION).createRegions({ name: "Test CO", currency_code: "cop", countries: ["co"] });
    const channel = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: "Test stock channel" });
    const location = await container.resolve(Modules.STOCK_LOCATION).createStockLocations({
      name: "Test stock location", address: { address_1: "Test address", country_code: "co" },
    });
    const { result: [product] } = await createProductsWorkflow(container).run({ input: { products: [{
      title: "Test stock product", status: ProductStatus.DRAFT, metadata: { reference: sku },
      options: [{ title: "Size", values: ["One"] }],
      variants: [{ title: "One", sku, manage_inventory: false, allow_backorder: true, options: { Size: "One" } }],
      sales_channels: [{ id: channel.id }],
    }] } });
    const variant = product.variants![0];
    const item = await inventory.createInventoryItems({ sku });
    const link = container.resolve(ContainerRegistrationKeys.LINK);
    await link.create([
      { [Modules.PRODUCT]: { variant_id: variant.id }, [Modules.INVENTORY]: { inventory_item_id: item.id }, data: { required_quantity: 1 } },
      { [Modules.SALES_CHANNEL]: { sales_channel_id: channel.id }, [Modules.STOCK_LOCATION]: { stock_location_id: location.id } },
    ]);
    await inventory.createInventoryLevels({ inventory_item_id: item.id, location_id: location.id, stocked_quantity: 1 });
    await db("hive_inventory_link").insert({ ...scope, sku, hive_product_id: "test-hive-product",
      medusa_variant_id: variant.id, inventory_item_id: item.id, location_id: location.id, sales_channel_id: channel.id });
    const plan = parseStockPlan({ ...scope, sku, region_id: region.id, location_id: location.id,
      sales_channel_id: channel.id, expected_stocked: 1 });

    await assert.rejects(prepareMappedStock(container, { ...plan, project_id: "foreign-project" }, true), /No matching scoped/);
    await assert.rejects(prepareMappedStock(container, { ...plan, sku: "unknown" }, true), /No matching scoped/);
    await assert.rejects(prepareMappedStock(container, { ...plan, expected_stocked: 2 }, true), /Opening stock differs/);
    assert.equal((await prepareMappedStock(container, plan)).outcome, "would-change");
    assert.equal((await products.retrieveProductVariant(variant.id)).manage_inventory, false);
    assert.equal((await prepareMappedStock(container, plan, true)).outcome, "applied");
    assert.equal((await prepareMappedStock(container, plan, true)).outcome, "unchanged");
    const updated = await products.retrieveProductVariant(variant.id);
    assert.equal(updated.manage_inventory, true);
    assert.equal(updated.allow_backorder, false);
    assert.equal((await products.retrieveProduct(product.id)).status, ProductStatus.DRAFT);
    await assert.rejects(importApprovedCatalog({ container, args: [] }), /file imports are disabled/);
    return;
  }

  const mapping = await db("hive_inventory_link").where({ ...scope, sku }).first();
  assert.ok(mapping);
  const filter = { inventory_item_id: mapping.inventory_item_id, location_id: mapping.location_id };
  const barrier = db("hive_aggregate_version").where({ ...scope, aggregate_type: "test-reservation" });
  if (action === "verify") {
    const marks = await barrier.select("version");
    assert.deepEqual(marks.map(row => Number(row.version)).sort(), [1, 2]);
    const [level] = await inventory.listInventoryLevels(filter);
    assert.equal(Number(level.stocked_quantity), 1);
    assert.equal(Number(level.reserved_quantity), 1);
    const reservations = await inventory.listReservationItems(filter);
    assert.equal(reservations.length, 1);
    await inventory.deleteReservationItems(reservations[0].id);
    assert.equal(Number((await inventory.listInventoryLevels(filter))[0].reserved_quantity), 0);
    return;
  }

  assert.ok(action === "buyer-a" || action === "buyer-b");
  const variant = await products.retrieveProductVariant(mapping.medusa_variant_id);
  const reserve = createWorkflow(`hive-stock-test-${action}`, () => new WorkflowResponse(reserveInventoryStep({ items: [{
    id: action, inventory_item_id: filter.inventory_item_id, location_ids: [filter.location_id],
    required_quantity: 1, quantity: 1, allow_backorder: variant.allow_backorder,
  }] })));
  const mark = { ...scope, aggregate_type: "test-reservation", aggregate_key: action };
  await db("hive_aggregate_version").insert({ ...mark, version: 0 });
  for (let tries = 0; (await barrier.clone().select("aggregate_key")).length < 2; tries++) {
    assert.ok(tries < 300, "Both buyer processes must reach the barrier");
    await setTimeout(100);
  }
  const { errors } = await reserve(container).run({ throwOnError: false });
  if (errors.length) assert.match(String(errors[0].error.message), /Not enough stock available/);
  await db("hive_aggregate_version").where(mark).update({ version: errors.length ? 2 : 1 });
}
