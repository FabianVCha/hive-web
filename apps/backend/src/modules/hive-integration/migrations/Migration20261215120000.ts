import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261215120000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`create table hive_command_cursor (
      source text not null, project_id text not null, cursor text,
      primary key (source, project_id)
    );`);
    this.addSql(`create table hive_command_intake_receipt (
      source text not null, project_id text not null, command_id text not null,
      body text not null, queued_at timestamptz not null default now(), confirmed_at timestamptz,
      primary key (source, project_id, command_id),
      foreign key (source, project_id, command_id) references hive_command
    );`);
    this.addSql(`create index hive_intake_unconfirmed
      on hive_command_intake_receipt (source, project_id, queued_at, command_id)
      where confirmed_at is null;`);
  }

  async down(): Promise<void> {
    this.addSql("lock table hive_command_cursor, hive_command_intake_receipt in access exclusive mode;");
    this.addSql(`do $$ begin
      if exists (select 1 from hive_command_cursor where cursor is not null)
        or exists (select 1 from hive_command_intake_receipt)
      then raise exception 'Hive intake is not empty; preserve its checkpoint and receipts'; end if;
    end $$;`);
    this.addSql("drop table hive_command_intake_receipt, hive_command_cursor;");
  }
}
