import { readFile } from "node:fs/promises";
import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { parseStockPlan, prepareMappedStock } from "../modules/hive-integration/stock";

export default async function prepareHiveStock({ container }: ExecArgs) {
  const file = process.env.HIVE_STOCK_PLAN_FILE;
  const mode = process.env.HIVE_STOCK_MODE ?? "preview";
  if (!file || !["preview", "apply"].includes(mode)) throw new Error("A stock plan file and valid mode are required");
  const plan = parseStockPlan(JSON.parse(await readFile(file, "utf8")));
  const result = await prepareMappedStock(container, plan, mode === "apply");
  container.resolve(ContainerRegistrationKeys.LOGGER).info(`[hive-stock] ${JSON.stringify(result)}`);
}
