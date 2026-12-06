import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type DbHandle } from './client.ts';
import { runMigrations } from './migrate.ts';
import { insertReadings, latestByPrefix, listMetersByPrefix, syncMeter } from './repo.ts';

// Läuft wie db.test.ts gegen PGlite oder (CI) gegen TEST_DATABASE_URL; eigene Slugs, damit sich
// die Testdateien nicht in die Quere kommen.
const url = process.env.TEST_DATABASE_URL ?? 'pglite://memory';

describe('Messstellen mit Raum und Präfix', () => {
  let h: DbHandle;

  beforeAll(async () => {
    h = createDb(url);
    await runMigrations(h);
  });

  afterAll(async () => {
    await h.close();
  });

  it('syncMeter legt an und übernimmt Umbenennungen', async () => {
    const id = await syncMeter(h.db, {
      slug: 'mt_x-1',
      name: 'Fenster',
      kind: 'window',
      unit: '%',
      room: 'Küche',
      category: 'Fenster',
    });
    const again = await syncMeter(h.db, { slug: 'mt_x-1', name: 'Dachfenster', kind: 'window', unit: '%' });
    expect(again).toBe(id);
    const [row] = await listMetersByPrefix(h.db, 'mt_x-');
    expect(row).toMatchObject({ id, name: 'Dachfenster', room: null, category: null });
  });

  it('Präfix: _ und % gelten wörtlich', async () => {
    await syncMeter(h.db, { slug: 'mtAx-2', name: 'Andere', kind: 'light', unit: '' });
    expect((await listMetersByPrefix(h.db, 'mt_x-')).map((m) => m.slug)).toEqual(['mt_x-1']);
    expect(await listMetersByPrefix(h.db, 'mt%')).toEqual([]);
  });

  it('latestByPrefix: jüngster Wert je Messstelle und Größe ab since', async () => {
    const a = await syncMeter(h.db, { slug: 'mt_y-a', name: 'A', kind: 'light', unit: '' });
    const b = await syncMeter(h.db, { slug: 'mt_y-b', name: 'B', kind: 'shading', unit: '%' });
    const t = (min: number) => new Date(Date.UTC(2026, 11, 6, 12, min));
    await insertReadings(h.db, a, 'test', [
      { quantity: 'on', ts: t(0), value: 1 },
      { quantity: 'on', ts: t(5), value: 0 },
    ]);
    await insertReadings(h.db, b, 'test', [
      { quantity: 'position_pct', ts: t(1), value: 50 },
      { quantity: 'slat_pct', ts: t(2), value: 20 },
      { quantity: 'position_pct', ts: new Date(Date.UTC(2026, 0, 1)), value: 99 },
    ]);
    const rows = await latestByPrefix(h.db, 'mt_y-', t(-60));
    expect(
      rows.map((r) => [r.meterId, r.quantity, r.value]).sort((x, y) => String(x).localeCompare(String(y))),
    ).toEqual(
      [
        [a, 'on', 0],
        [b, 'position_pct', 50],
        [b, 'slat_pct', 20],
      ].sort((x, y) => String(x).localeCompare(String(y))),
    );
  });
});
