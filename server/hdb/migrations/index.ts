// Every hattera.db migration, in order. Numbers are reserved per slice
// (rnd/phase-1-slices.md section 3); never edit one that has shipped.
import type { HdbMigration } from "../migrate.ts";
import { migration0001Meta } from "./0001_meta.ts";
import { migration0002Runs } from "./0002_runs.ts";
import { migration0003Pool } from "./0003_pool.ts";
import { migration0004ModelChanges } from "./0004_model_changes.ts";
import { migration0005Quota } from "./0005_quota.ts";

export const HDB_MIGRATIONS: readonly HdbMigration[] = [migration0001Meta, migration0002Runs, migration0003Pool, migration0004ModelChanges, migration0005Quota];
