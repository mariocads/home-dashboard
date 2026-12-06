import { createDb, type DbHandle, insertReadings, runMigrations, saveAdapterStatus, syncMeter } from '@hd/db';
import { LOXONE_KIND as K, LOXONE_QUANTITY as Q } from '@hd/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  describeItem,
  formatSensor,
  houseAlerts,
  type HouseItem,
  loadHouse,
  loadHouseTile,
} from './loxone.ts';

// Erfundene Anlage. 6.12.2026 beginnt in Wien um 23:00 UTC des Vortags.
const dayStart = Date.UTC(2026, 11, 5, 23, 0);
const at = (min: number) => new Date(dayStart + min * 60_000);
const now = at(12 * 60 + 2);

describe('Zustände in Worten', () => {
  it('Licht, Beschattung, Fenster, Kontakt, Info-Bausteine', () => {
    expect(describeItem(K.light, '', 'Licht', { [Q.on]: 1 })).toEqual({ text: 'an', active: true });
    expect(describeItem(K.shading, '%', 'Raffstore', { [Q.positionPct]: 0, [Q.slatPct]: 30 }).text).toBe(
      'oben',
    );
    expect(
      describeItem(K.shading, '%', 'Raffstore', { [Q.positionPct]: 100, [Q.slatPct]: 30, [Q.autoActive]: 1 }),
    ).toEqual({ text: 'unten · Lamellen 30 % · Automatik', active: true });
    expect(describeItem(K.shading, '%', 'Raffstore', { [Q.positionPct]: 42.4 }).text).toBe('42 % zu');
    expect(describeItem(K.window, '%', 'Fenster', { [Q.openPct]: 0 })).toEqual({ text: 'zu', active: false });
    expect(describeItem(K.window, '%', 'Fenster', { [Q.openPct]: 25 })).toEqual({
      text: '25 % offen',
      active: true,
    });
    expect(describeItem(K.contact, '', 'Tür', { [Q.contactState]: 2 })).toEqual({
      text: 'gekippt',
      active: true,
    });
    expect(describeItem(K.contact, '', 'Tür', {})).toEqual({ text: 'unbekannt', active: false });
    expect(describeItem(K.sensor, '°', 'Temperatur', { [Q.value]: -3.6 }).text).toBe('-3,6 °C');
    expect(describeItem(K.binary, '', 'Windwarnung', { [Q.active]: 1 })).toEqual({
      text: 'ja',
      active: true,
    });
    expect(describeItem(K.binary, '', 'Regen', { [Q.active]: 1 })).toEqual({ text: 'ja', active: false });
    expect(formatSensor(6677.18, 'Lx')).toMatch(/^6\s677 Lx$/);
  });

  it('Hinweise nur für Offenes und Warnungen, Raum nur wenn nicht im Namen', () => {
    const item = (p: Partial<HouseItem>): HouseItem => ({
      slug: p.name!,
      name: '',
      kind: K.contact,
      unit: '',
      room: null,
      category: null,
      ts: null,
      values: {},
      text: '',
      active: true,
      ...p,
    });
    expect(
      houseAlerts([
        item({ name: 'Balkontür', room: 'Wohnzimmer', text: 'offen' }),
        item({ name: 'Fenster', kind: K.window, room: 'Küche', text: '25 % offen' }),
        item({ name: 'Licht Küche', kind: K.light, room: 'Küche', text: 'an' }),
        item({ name: 'Windwarnung', kind: K.binary, text: 'ja' }),
        item({ name: 'Fenster Bad', kind: K.window, room: 'Bad', text: 'zu', active: false }),
      ]).map((a) => a.text),
    ).toEqual(['Balkontür (Wohnzimmer) offen', 'Fenster (Küche) 25 % offen', 'Windwarnung']);
  });
});

describe('Ansicht Haus', () => {
  let h: DbHandle;

  beforeAll(async () => {
    h = createDb('pglite://memory');
    await runMigrations(h);
  });

  afterAll(async () => {
    await h.close();
  });

  it('ohne Loxone: null', async () => {
    expect(await loadHouse(h.db, now)).toBeNull();
    expect(await loadHouseTile(h.db, now)).toBeNull();
  });

  it('Räume, Wetter, Hinweise und Temperaturverlauf', async () => {
    const meter = (slug: string, name: string, kind: string, unit: string, room: string | null) =>
      syncMeter(h.db, { slug: `loxone-${slug}`, name, kind, unit, room, category: null });
    const light = await meter('a', 'Licht Küche', K.light, '', 'Küche');
    const door = await meter('b', 'Balkontür', K.contact, '', 'Wohnzimmer');
    const temp = await meter('c', 'Temperatur', K.sensor, '°', null);
    await meter('d', 'Ohne Werte', K.light, '', 'Bad');
    await insertReadings(h.db, light, 'loxone', [{ quantity: Q.on, ts: at(600), value: 1 }]);
    await insertReadings(h.db, door, 'loxone', [{ quantity: Q.contactState, ts: at(700), value: 4 }]);
    await insertReadings(h.db, temp, 'loxone', [
      { quantity: Q.value, ts: at(-30), value: -2 },
      { quantity: Q.value, ts: at(10), value: -3.6 },
    ]);
    await saveAdapterStatus(
      h.db,
      { name: 'loxone', target: '192.0.2.10', lastSuccessAt: now, lastError: null },
      now,
    );

    const view = (await loadHouse(h.db, now))!;
    expect(view.status.state).toBe('online');
    expect(view.rooms.map((r) => [r.name, r.items.map((i) => `${i.name}: ${i.text}`)])).toEqual([
      ['Küche', ['Licht Küche: an']],
      ['Wohnzimmer', ['Balkontür: offen']],
    ]);
    expect(view.sensors.map((s) => s.text)).toEqual(['-3,6 °C']);
    expect(view.alerts.map((a) => a.text)).toEqual(['Balkontür (Wohnzimmer) offen']);
    expect([view.lightsOn, view.lights]).toEqual([1, 1]);
    const points = view.temperatures[0]!.points;
    expect(points[0]!.v).toBe(-2);
    expect(points[2]!.v).toBe(-3.6);
    expect(points.at(-1)!.v).toBeNull();

    expect(await loadHouseTile(h.db, now)).toEqual({
      alerts: [{ slug: 'loxone-b', text: 'Balkontür (Wohnzimmer) offen' }],
      lightsOn: 1,
      lights: 1,
      outdoor: '-3,6 °C',
    });
  });
});
