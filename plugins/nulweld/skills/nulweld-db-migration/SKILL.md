---
name: nulweld-db-migration
description: >-
  Evolve @nulweld/orm database schemas safely with nulweld db:generate, SQL
  review, db:migrate, db:status --json, and rollback testing. Use when adding
  or modifying entities, columns, relations, or indexes.
---

# Nulweld Database Migration Workflow

1. Check current state with `nulweld db:status --json` (or MCP `nulweld_db_status`).
2. Update `@Entity`, `@Column`, `@ManyToOne`, `@OneToMany`, or `@Index` decorators.
3. Generate the migration: `nulweld db:generate <migration_name>` (pass `--from-db` when diffing against a live database).
4. Review both `up()` and `down()` in the generated migration file for safe defaults, FK drop ordering, and index changes.
5. Apply with `nulweld db:migrate`, verify via `nulweld db:status --json`, and validate reversibility in dev with `nulweld db:revert --steps 1 && nulweld db:migrate`.
