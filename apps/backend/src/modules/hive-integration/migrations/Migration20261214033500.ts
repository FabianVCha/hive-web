import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261214033500 extends Migration {
  async up(): Promise<void> {
    this.addSql(`create table hive_event (
      source text not null, project_id text not null, event_id text not null,
      direction text not null check (direction in ('inbound', 'outbound')),
      content_hash text not null, body text not null,
      status text not null default 'pending' check (status in ('pending', 'applied', 'rejected')),
      created_at timestamptz not null default now(),
      primary key (source, project_id, event_id)
    );`);
    this.addSql(`create table hive_command (
      source text not null, project_id text not null, command_id text not null,
      content_hash text not null, body text not null,
      status text not null default 'pending' check (status in ('pending', 'applied', 'rejected')),
      created_at timestamptz not null default now(),
      primary key (source, project_id, command_id)
    );`);
    this.addSql(`create table hive_order_link (
      source text not null, project_id text not null, external_order_id text not null,
      medusa_order_id text not null,
      primary key (source, project_id, external_order_id),
      unique (source, project_id, medusa_order_id)
    );`);
    this.addSql(`create table hive_order_line_link (
      source text not null, project_id text not null, external_order_id text not null,
      external_line_id text not null, medusa_line_id text not null,
      primary key (source, project_id, external_order_id, external_line_id),
      unique (source, project_id, external_order_id, medusa_line_id),
      foreign key (source, project_id, external_order_id) references hive_order_link
    );`);
    this.addSql(`create table hive_inventory_link (
      source text not null, project_id text not null, hive_product_id text not null,
      sku text not null, medusa_variant_id text not null, inventory_item_id text not null,
      location_id text not null, sales_channel_id text not null,
      primary key (source, project_id, hive_product_id, location_id),
      unique (source, project_id, sku, location_id),
      unique (medusa_variant_id, location_id),
      unique (inventory_item_id, location_id)
    );`);
    this.addSql(`create table hive_aggregate_version (
      source text not null, project_id text not null, aggregate_type text not null,
      aggregate_key text not null, version bigint not null check (version >= 0),
      primary key (source, project_id, aggregate_type, aggregate_key)
    );`);
  }

  async down(): Promise<void> {
    // Refuse to erase any recorded business identity, received message, or version.
    this.addSql(`lock table hive_event, hive_command, hive_order_line_link, hive_order_link,
      hive_inventory_link, hive_aggregate_version in access exclusive mode;`);
    this.addSql(`do $$ begin
      if exists (select 1 from hive_event) or exists (select 1 from hive_command)
        or exists (select 1 from hive_order_line_link) or exists (select 1 from hive_order_link)
        or exists (select 1 from hive_inventory_link) or exists (select 1 from hive_aggregate_version)
      then raise exception 'Hive integration tables are not empty; preserve their data'; end if;
    end $$;`);
    this.addSql(`drop table hive_aggregate_version, hive_inventory_link, hive_order_line_link,
      hive_order_link, hive_command, hive_event;`);
  }
}
