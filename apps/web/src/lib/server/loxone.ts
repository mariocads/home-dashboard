import {
  type Db,
  edgeReading,
  latestByPrefix,
  listMetersByPrefix,
  type MeterRow,
  readingsInRange,
} from '@hd/db';
import {
  compareRooms,
  contactIsOpen,
  contactLabel,
  type LinePoint,
  LOXONE_KIND,
  LOXONE_QUANTITY as Q,
  periodFor,
  stepSeries,
  viennaDateKey,
} from '@hd/domain';
import { type DeviceStatus, getLoxoneStatus } from './live.ts';

const PREFIX = 'loxone-';
/** Der Adapter speichert unveränderte Werte täglich neu; drei Tage reichen sicher. */
const LATEST_WINDOW_MS = 3 * 86_400_000;
const STEP_MS = 15 * 60_000;

export interface HouseItem {
  slug: string;
  name: string;
  kind: string;
  unit: string;
  room: string | null;
  category: string | null;
  /** Stand des jüngsten Werts */
  ts: string | null;
  values: Record<string, number>;
  /** Zustand in Worten, z. B. „an“, „oben“, „gekippt“, „−3,6 °C“ */
  text: string;
  /** offen, an oder ausgelöst (hervorheben) */
  active: boolean;
}

export interface HouseAlert {
  slug: string;
  text: string;
}

export interface HouseView {
  status: DeviceStatus;
  rooms: { name: string | null; items: HouseItem[] }[];
  /** Info-Bausteine, z. B. Wetterstation */
  sensors: HouseItem[];
  alerts: HouseAlert[];
  lightsOn: number;
  lights: number;
  /** Verlauf heute für Temperaturfühler (Einheit °) */
  temperatures: { label: string; points: LinePoint[] }[];
  dayStart: string;
  dayEnd: string;
}

const one = new Intl.NumberFormat('de-AT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const int = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 0 });

/** Anzeigeeinheit: Loxone formatiert Temperaturen nur mit „°“ */
export const displayUnit = (unit: string) => (unit === '°' ? '°C' : unit);

export function formatSensor(value: number, unit: string): string {
  const n = Math.abs(value) >= 100 ? int.format(value) : one.format(value);
  const u = displayUnit(unit);
  return u ? `${n} ${u}` : n;
}

/** Warnungen unter den Info-Bausteinen erkennt man am Namen (z. B. „Windwarnung“). */
const WARNING = /warn|alarm|störung|stoerung/i;

/** Zustand in Worten und ob er hervorgehoben wird */
export function describeItem(kind: string, unit: string, name: string, v: Record<string, number>) {
  switch (kind) {
    case LOXONE_KIND.light: {
      const on = v[Q.on];
      return { text: on === undefined ? '–' : on ? 'an' : 'aus', active: on === 1 };
    }
    case LOXONE_KIND.shading: {
      const pos = v[Q.positionPct];
      if (pos === undefined) return { text: '–', active: false };
      const parts = [pos <= 0.5 ? 'oben' : pos >= 99.5 ? 'unten' : `${int.format(pos)} % zu`];
      const slat = v[Q.slatPct];
      if (slat !== undefined && pos > 0.5) parts.push(`Lamellen ${int.format(slat)} %`);
      if (v[Q.autoActive] === 1) parts.push('Automatik');
      return { text: parts.join(' · '), active: pos > 0.5 };
    }
    case LOXONE_KIND.window: {
      const open = v[Q.openPct];
      if (open === undefined) return { text: '–', active: false };
      return { text: open <= 0.5 ? 'zu' : `${int.format(open)} % offen`, active: open > 0.5 };
    }
    case LOXONE_KIND.contact: {
      const state = v[Q.contactState];
      return {
        text: contactLabel(state ?? null),
        active: state !== undefined && contactIsOpen(state),
      };
    }
    case LOXONE_KIND.sensor: {
      const value = v[Q.value];
      return { text: value === undefined ? '–' : formatSensor(value, unit), active: false };
    }
    case LOXONE_KIND.binary: {
      const a = v[Q.active];
      return { text: a === undefined ? '–' : a ? 'ja' : 'nein', active: a === 1 && WARNING.test(name) };
    }
    default:
      return { text: '–', active: false };
  }
}

/** Hinweise für die Startseite: offene Türen und Fenster, ausgelöste Warnungen */
export function houseAlerts(items: HouseItem[]): HouseAlert[] {
  const alerts: HouseAlert[] = [];
  for (const i of items) {
    if (!i.active) continue;
    const where = i.room && !i.name.includes(i.room) ? ` (${i.room})` : '';
    if (i.kind === LOXONE_KIND.contact || i.kind === LOXONE_KIND.window) {
      alerts.push({ slug: i.slug, text: `${i.name}${where} ${i.text}` });
    } else if (i.kind === LOXONE_KIND.binary) {
      alerts.push({ slug: i.slug, text: i.name });
    }
  }
  return alerts;
}

async function loadItems(db: Db, now: Date): Promise<{ meters: MeterRow[]; items: HouseItem[] }> {
  const [meters, latest] = await Promise.all([
    listMetersByPrefix(db, PREFIX),
    latestByPrefix(db, PREFIX, new Date(now.getTime() - LATEST_WINDOW_MS)),
  ]);
  const byMeter = new Map<number, { ts: number; values: Record<string, number> }>();
  for (const r of latest) {
    const e = byMeter.get(r.meterId) ?? { ts: 0, values: {} };
    e.values[r.quantity] = r.value;
    e.ts = Math.max(e.ts, r.ts.getTime());
    byMeter.set(r.meterId, e);
  }
  const items = meters
    .filter((m) => byMeter.has(m.id))
    .map((m) => {
      const e = byMeter.get(m.id)!;
      return {
        slug: m.slug,
        name: m.name,
        kind: m.kind,
        unit: m.unit,
        room: m.room,
        category: m.category,
        ts: new Date(e.ts).toISOString(),
        values: e.values,
        ...describeItem(m.kind, m.unit, m.name, e.values),
      };
    })
    .sort((a, b) => compareRooms(a.room, b.room) || a.name.localeCompare(b.name, 'de'));
  return { meters, items };
}

const SENSOR_KINDS: string[] = [LOXONE_KIND.sensor, LOXONE_KIND.binary];

/** Ansicht „Haus“; null, solange der Loxone-Adapter nichts geliefert hat und nicht eingerichtet ist. */
export async function loadHouse(db: Db, now = new Date()): Promise<HouseView | null> {
  const [{ meters, items }, status] = await Promise.all([loadItems(db, now), getLoxoneStatus(db, now)]);
  if (meters.length === 0 && status.state === 'waiting') return null;

  const rooms: HouseView['rooms'] = [];
  for (const item of items.filter((i) => !SENSOR_KINDS.includes(i.kind))) {
    const last = rooms.at(-1);
    if (last && last.name === item.room) last.items.push(item);
    else rooms.push({ name: item.room, items: [item] });
  }
  const lights = items.filter((i) => i.kind === LOXONE_KIND.light);

  const period = periodFor('day', viennaDateKey(now));
  const tempMeters = meters.filter((m) => m.kind === LOXONE_KIND.sensor && m.unit === '°');
  const temperatures = await Promise.all(
    tempMeters.map(async (m) => {
      const [rows, before] = await Promise.all([
        readingsInRange(db, m.id, Q.value, period.start, period.end),
        edgeReading(db, m.id, Q.value, null, period.start, 'last'),
      ]);
      return { label: m.name, points: stepSeries(rows, before, period.start, period.end, STEP_MS, now) };
    }),
  );

  return {
    status,
    rooms,
    sensors: items.filter((i) => SENSOR_KINDS.includes(i.kind)),
    alerts: houseAlerts(items),
    lightsOn: lights.filter((i) => i.active).length,
    lights: lights.length,
    temperatures: temperatures.filter((t) => t.points.some((p) => p.v !== null)),
    dayStart: period.start.toISOString(),
    dayEnd: period.end.toISOString(),
  };
}

/** Kachel und Hinweise für die Startseite */
export async function loadHouseTile(db: Db, now = new Date()) {
  const { items } = await loadItems(db, now);
  if (items.length === 0) return null;
  const lights = items.filter((i) => i.kind === LOXONE_KIND.light);
  const outdoor = items.find((i) => i.kind === LOXONE_KIND.sensor && i.unit === '°');
  return {
    alerts: houseAlerts(items),
    lightsOn: lights.filter((i) => i.active).length,
    lights: lights.length,
    outdoor: outdoor ? outdoor.text : null,
  };
}
