import { describe, expect, it } from 'vitest';
import {
  contactIsOpen,
  contactLabel,
  contactStateAt,
  LOXONE_ANALOG_INTERVAL_MS,
  LOXONE_KIND,
  LOXONE_QUANTITY as Q,
  type LoxoneStateValue,
  lightOn,
  planLoxone,
  unitFromFormat,
} from './loxone.ts';

// Erfundene Strukturdatei im Aufbau von LoxAPP3.json
const u = (n: number) => `0f000000-0000-0000-ffff0000000000${String(n).padStart(2, '0')}`;
const STRUCTURE = {
  rooms: { [u(1)]: { name: 'Küche' }, [u(2)]: { name: 'Zentral' } },
  cats: { [u(3)]: { name: 'Beschattung' }, [u(4)]: { name: 'Wetter' } },
  controls: {
    [u(10)]: {
      name: 'Raffstore',
      type: 'Jalousie',
      uuidAction: u(10),
      room: u(1),
      cat: u(3),
      details: { isAutomatic: true, animation: 0, type: 348 },
      states: { position: u(11), shadePosition: u(12), up: u(13), down: u(14), autoActive: u(15) },
    },
    [u(20)]: {
      name: 'Dachfenster Beschattung',
      type: 'Jalousie',
      uuidAction: u(20),
      room: u(1),
      details: { animation: 0, type: 502 },
      states: { position: u(21), shadePosition: u(22), up: u(23), down: u(24), autoActive: u(25) },
    },
    [u(30)]: {
      name: 'Fenster',
      type: 'Window',
      uuidAction: u(30),
      room: u(1),
      states: { position: u(31), direction: u(32) },
    },
    [u(40)]: {
      name: 'Türüberwachung',
      type: 'WindowMonitor',
      uuidAction: u(40),
      room: u(2),
      details: {
        windows: [
          { name: 'Balkontür', uuid: u(41), room: u(1) },
          { name: 'Wohnungstür', uuid: u(42) },
        ],
      },
      states: { windowStates: u(43) },
    },
    [u(50)]: {
      name: 'Licht Küche',
      type: 'LightControllerV2',
      uuidAction: u(50),
      room: u(1),
      details: { masterValue: u(51) },
      states: { activeMoods: u(52), moodList: u(53) },
      subControls: {
        [u(51)]: { name: 'Master', type: 'Dimmer', uuidAction: u(51), states: { position: u(54) } },
        [u(55)]: { name: 'Decke', type: 'Switch', uuidAction: u(55), states: { active: u(56) } },
        [u(57)]: { name: 'Spots', type: 'Dimmer', uuidAction: u(57), states: { position: u(58) } },
      },
    },
    [u(60)]: {
      name: 'Temperatur',
      type: 'InfoOnlyAnalog',
      uuidAction: u(60),
      cat: u(4),
      details: { format: '%.1f°' },
      states: { value: u(61) },
    },
    [u(70)]: {
      name: 'Regen',
      type: 'InfoOnlyDigital',
      uuidAction: u(70),
      cat: u(4),
      states: { active: u(71) },
    },
    [u(80)]: { name: 'Alarm', type: 'Alarm', uuidAction: u(80), states: { armed: u(81) } },
  },
};

function lookup(values: Record<string, LoxoneStateValue>) {
  return (uuid: string) => values[uuid];
}

describe('Loxone-Bausteine', () => {
  const plans = planLoxone(STRUCTURE);
  const bySlug = (n: number) => plans.find((p) => p.slug === `loxone-${u(n)}`)!;
  const measure = (n: number, q: string) => bySlug(n).measures.find((m) => m.quantity === q)!;

  it('nur unterstützte Bausteine, Kontakte einzeln, nach Raum sortiert', () => {
    expect(plans.map((p) => [p.name, p.kind, p.room])).toEqual([
      ['Balkontür', LOXONE_KIND.contact, 'Küche'],
      ['Dachfenster Beschattung', LOXONE_KIND.shading, 'Küche'],
      ['Fenster', LOXONE_KIND.window, 'Küche'],
      ['Licht Küche', LOXONE_KIND.light, 'Küche'],
      ['Raffstore', LOXONE_KIND.shading, 'Küche'],
      ['Wohnungstür', LOXONE_KIND.contact, 'Zentral'],
      ['Regen', LOXONE_KIND.binary, null],
      ['Temperatur', LOXONE_KIND.sensor, null],
    ]);
    expect(bySlug(60)).toMatchObject({ unit: '°', category: 'Wetter' });
  });

  it('Jalousie: Prozent, nichts während der Fahrt, Lamellen nur beim Raffstore', () => {
    expect(bySlug(10).measures.map((m) => m.quantity)).toEqual([Q.positionPct, Q.slatPct, Q.autoActive]);
    expect(bySlug(20).measures.map((m) => m.quantity)).toEqual([Q.positionPct]);
    const pos = measure(10, Q.positionPct);
    expect(pos.compute(lookup({ [u(11)]: 0.25, [u(13)]: 0, [u(14)]: 0 }))).toBe(25);
    expect(pos.compute(lookup({ [u(11)]: 0.25, [u(13)]: 0, [u(14)]: 1 }))).toBeNull();
    expect(pos.uuids).toContain(u(14));
  });

  it('Fenster: offen in Prozent, nicht während es fährt', () => {
    const m = measure(30, Q.openPct);
    expect(m.compute(lookup({ [u(31)]: 1, [u(32)]: 0 }))).toBe(100);
    expect(m.compute(lookup({ [u(31)]: 0.4, [u(32)]: -1 }))).toBeNull();
  });

  it('Kontakte: Bitmaske je Position, unbekannt = null', () => {
    const states = lookup({ [u(43)]: '4,1' });
    expect(measure(41, Q.contactState).compute(states)).toBe(4);
    expect(measure(42, Q.contactState).compute(states)).toBe(1);
    expect(contactStateAt('1,0', 1)).toBeNull();
    expect(contactStateAt(undefined, 0)).toBeNull();
    expect([4, 2, 1, 17, null].map(contactLabel)).toEqual(['offen', 'gekippt', 'zu', 'zu', 'unbekannt']);
    expect([contactIsOpen(4), contactIsOpen(2), contactIsOpen(1 | 16)]).toEqual([true, true, false]);
  });

  it('Licht: Schaltkreise ohne Master, sonst Stimmung', () => {
    const m = measure(50, Q.on);
    expect(m.uuids).not.toContain(u(54));
    expect(m.compute(lookup({ [u(56)]: 0, [u(58)]: 0, [u(54)]: 1 }))).toBe(0);
    expect(m.compute(lookup({ [u(56)]: 0, [u(58)]: 0.4 }))).toBe(1);
    expect(lightOn([], '[778]', undefined)).toBe(0);
    expect(lightOn([], '[777]', undefined)).toBe(1);
    expect(lightOn([], '[5]', '[{"name":"Aus","id":5}]')).toBe(0);
    expect(lightOn([], 'kaputt', undefined)).toBeNull();
    expect(lightOn([null], undefined, undefined)).toBeNull();
  });

  it('Info-Bausteine: Wert, 0/1 und Intervall für analoge Werte', () => {
    const t = measure(60, Q.value);
    expect(t.compute(lookup({ [u(61)]: -3.6 }))).toBe(-3.6);
    expect(t.minIntervalMs).toBe(LOXONE_ANALOG_INTERVAL_MS);
    expect(measure(70, Q.active).compute(lookup({ [u(71)]: 1 }))).toBe(1);
    expect(measure(70, Q.active).compute(lookup({}))).toBeNull();
  });

  it('Einheit aus dem Format', () => {
    expect(['%.1f°', '%.0f lx', '%.1fkm/h', '%.0f%%', undefined].map(unitFromFormat)).toEqual([
      '°',
      'lx',
      'km/h',
      '%',
      '',
    ]);
  });

  it('kaputte Struktur ergibt keine Messstellen', () => {
    expect(planLoxone(null)).toEqual([]);
    expect(planLoxone({ controls: { x: { type: 'Jalousie', states: {} } } })).toEqual([]);
  });
});
