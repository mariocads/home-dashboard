/**
 * Legt für E2E-Tests erfundene Loxone-Werte an: zwei Räume, Wetterstation, eine offene Tür.
 * Keine echten Namen oder Kennungen der Anlage.
 */
import { createDb, insertReadings, runMigrations, saveAdapterStatus, syncMeter } from '@hd/db';
import { LOXONE_KIND as K, LOXONE_QUANTITY as Q, LOXONE_SOURCE, periodFor, viennaDateKey } from '@hd/domain';

const handle = createDb(process.env.DATABASE_URL ?? 'pglite://.pglite/e2e');
try {
  await runMigrations(handle);
  const now = Date.now();
  const ts = new Date(now);
  const meter = (slug: string, name: string, kind: string, unit: string, room: string | null) =>
    syncMeter(handle.db, { slug: `loxone-e2e-${slug}`, name, kind, unit, room, category: null });
  const put = async (id: number, quantity: string, value: number) =>
    insertReadings(handle.db, id, LOXONE_SOURCE, [{ quantity, ts, value }]);

  await put(await meter('licht-kueche', 'Licht Küche', K.light, '', 'Küche'), Q.on, 1);
  await put(await meter('licht-bad', 'Licht Bad', K.light, '', 'Bad'), Q.on, 0);
  const shade = await meter('raffstore', 'Raffstore', K.shading, '%', 'Wohnzimmer');
  await put(shade, Q.positionPct, 100);
  await put(shade, Q.slatPct, 40);
  await put(await meter('tuer', 'Terrassentür', K.contact, '', 'Wohnzimmer'), Q.contactState, 4);
  await put(await meter('wind', 'Windwarnung', K.binary, '', null), Q.active, 0);

  // Außentemperatur seit Mitternacht alle 15 Minuten
  const temp = await meter('temp', 'Außentemperatur', K.sensor, '°', null);
  const start = periodFor('day', viennaDateKey(ts)).start.getTime();
  const rows = [];
  for (let t = start; t <= now; t += 15 * 60_000) {
    const h = (t - start) / 3_600_000;
    rows.push({
      quantity: Q.value,
      ts: new Date(t),
      value: Math.round((1 + 3 * Math.sin(((h - 9) / 24) * 2 * Math.PI)) * 10) / 10,
    });
  }
  rows.push({ quantity: Q.value, ts, value: 2.5 });
  await insertReadings(handle.db, temp, LOXONE_SOURCE, rows);

  await saveAdapterStatus(
    handle.db,
    { name: 'loxone', target: '192.0.2.10', lastSuccessAt: ts, lastError: null },
    ts,
  );
} finally {
  await handle.close();
}
