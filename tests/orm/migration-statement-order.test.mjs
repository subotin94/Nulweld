import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DataSource, MigrationRunner } from '../../packages/orm/index.js';

describe('migrations run statements in source order', () => {
  it('a table created through the schema builder is usable by ctx.query()/execute() in the same up()', async () => {
    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [] });
    await ds.initialize();
    try {
      const runner = new MigrationRunner(ds, [
        {
          name: '001_create_and_fill',
          async up(schema, ctx) {
            schema.createTable('colors', (t) => {
              t.int('id').primaryKey();
              t.varchar('name', 50).notNull();
            });
            await ctx.execute('INSERT INTO colors (id, name) VALUES (?, ?)', [1, 'red']);
            const rows = await ctx.query('SELECT name FROM colors');
            assert.deepEqual(rows.rows.map((r) => r.name), ['red']);
            schema.createTable('shades', (t) => {
              t.int('id').primaryKey();
            });
            await ctx.flush();
            await ctx.execute('INSERT INTO shades (id) VALUES (?)', [7]);
          },
          async down(schema, ctx) {
            schema.dropTable('shades');
            const gone = await ctx.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shades'");
            assert.equal(gone.rows.length, 0, 'queued drop ran before the direct query');
            schema.dropTable('colors');
          },
        },
      ]);
      const res = await runner.up();
      assert.equal(res.applied.length, 1);
      assert.equal((await ds.query('SELECT COUNT(*) AS n FROM colors')).rows[0].n, 1);
      assert.equal((await ds.query('SELECT COUNT(*) AS n FROM shades')).rows[0].n, 1);
      await runner.down();
      const left = await ds.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('colors', 'shades')");
      assert.equal(left.rows.length, 0);
    } finally {
      await ds.destroy();
    }
  });
});
