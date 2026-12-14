import { Module } from "@medusajs/framework/utils";

// Registers local migrations only. There are no routes, workers, or generated CRUD.
class HiveIntegrationModuleService {}

export default Module("hiveIntegration", { service: HiveIntegrationModuleService });
