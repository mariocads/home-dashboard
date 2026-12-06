// Loxone Miniserver: Zuordnung der Bausteine aus der Strukturdatei (LoxAPP3.json) zu Messstellen
// und Messwerten. Bedeutung der Zustände laut Loxone-Dokument „Structure File“ (V17).
// Gelesen wird nur, was der Benutzer des Dashboards in Loxone sehen darf.

export const LOXONE_SOURCE = 'loxone';

/** Art der Messstelle (meters.kind) */
export const LOXONE_KIND = {
  /** Jalousie, Raffstore, Dachfenster-Beschattung */
  shading: 'shading',
  /** Motorisches Fenster */
  window: 'window',
  /** Tür- oder Fensterkontakt aus der Fenster- und Türüberwachung */
  contact: 'contact',
  /** Lichtsteuerung */
  light: 'light',
  /** Analoger Wert, z. B. Wetterstation */
  sensor: 'sensor',
  /** Digitaler Wert, z. B. Regen ja/nein */
  binary: 'binary',
} as const;

export type LoxoneKind = (typeof LOXONE_KIND)[keyof typeof LOXONE_KIND];

/** Größen in readings.quantity */
export const LOXONE_QUANTITY = {
  /** Jalousie: 0 = oben, 100 = unten */
  positionPct: 'position_pct',
  /** Lamellen: 0 = waagrecht, 100 = ganz zu */
  slatPct: 'slat_pct',
  /** Beschattungsautomatik aktiv (0/1) */
  autoActive: 'auto_active',
  /** Fenster: 0 = zu, 100 = ganz offen */
  openPct: 'open_pct',
  /** Kontakt: Bitmaske 1 = zu, 2 = gekippt, 4 = offen, 8 = versperrt, 16 = entsperrt */
  contactState: 'contact_state',
  /** Licht an (0/1) */
  on: 'on',
  /** Analoger Wert in der Einheit der Messstelle */
  value: 'value',
  /** Digitaler Wert (0/1) */
  active: 'active',
} as const;

/** Analoge Werte höchstens alle 15 Minuten speichern (Helligkeit ändert sich laufend; genauer ist nicht nötig). */
export const LOXONE_ANALOG_INTERVAL_MS = 15 * 60_000;

export type LoxoneStateValue = number | string;
export type LoxoneStateLookup = (uuid: string) => LoxoneStateValue | undefined;

export interface LoxoneMeasure {
  quantity: string;
  /** Statusmeldungen, aus denen der Wert berechnet wird */
  uuids: string[];
  /** Mindestabstand zwischen zwei gespeicherten Werten; 0 = jede Änderung */
  minIntervalMs: number;
  /** Aktueller Wert, null = gerade nicht speichern (unbekannt oder in Bewegung) */
  compute(get: LoxoneStateLookup): number | null;
}

export interface LoxoneMeterPlan {
  slug: string;
  name: string;
  kind: LoxoneKind;
  unit: string;
  room: string | null;
  category: string | null;
  measures: LoxoneMeasure[];
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function num(v: LoxoneStateValue | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const pct = (v: number) => Math.round(v * 1000) / 10;

/** Einheit aus dem printf-Format eines Info-Bausteins, z. B. "%.1f°" → "°", "%.0f lx" → "lx" */
export function unitFromFormat(format: unknown): string {
  if (typeof format !== 'string') return '';
  return format
    .replace(/%[-+ 0#]*\d*(?:\.\d+)?[a-zA-Z]/g, '')
    .replace(/%%/g, '%')
    .trim();
}

/** Lichtsteuerung an? Schaltkreise zuerst, sonst die aktive Stimmung (Stimmung „Aus“). */
export function lightOn(
  circuits: (number | null)[],
  activeMoods: LoxoneStateValue | undefined,
  moodList: LoxoneStateValue | undefined,
): number | null {
  const known = circuits.filter((c): c is number => c !== null);
  if (known.length > 0) return known.some((c) => c > 0) ? 1 : 0;
  if (typeof activeMoods !== 'string') return null;
  let moods: unknown;
  try {
    moods = JSON.parse(activeMoods);
  } catch {
    return null;
  }
  if (!Array.isArray(moods)) return null;
  let offId = 778;
  if (typeof moodList === 'string') {
    try {
      const list = JSON.parse(moodList) as unknown;
      const off = Array.isArray(list)
        ? list.find((m) => /^(aus|off)$/i.test(String(obj(m).name ?? '')))
        : undefined;
      if (off && typeof obj(off).id === 'number') offId = obj(off).id as number;
    } catch {
      // Standard-ID behalten
    }
  }
  return moods.length === 0 || (moods.length === 1 && moods[0] === offId) ? 0 : 1;
}

/** Kontaktzustand aus "1,4,2" an Position index; 0 oder unlesbar = unbekannt (null) */
export function contactStateAt(windowStates: LoxoneStateValue | undefined, index: number): number | null {
  if (typeof windowStates !== 'string') return null;
  const n = Number(windowStates.split(',')[index]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** offen oder gekippt */
export function contactIsOpen(state: number): boolean {
  return (state & (2 | 4)) !== 0;
}

export function contactLabel(state: number | null): string {
  if (state === null) return 'unbekannt';
  if (state & 4) return 'offen';
  if (state & 2) return 'gekippt';
  if (state & 1) return 'zu';
  return 'unbekannt';
}

/** Räume alphabetisch, Bausteine ohne Raum zuletzt */
export function compareRooms(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b, 'de');
}

/**
 * Messstellen und Messwerte zu den unterstützten Bausteinen. Die Slugs hängen an der UUID des
 * Bausteins und bleiben bei Umbenennungen in Loxone Config gleich.
 */
export function planLoxone(structure: unknown): LoxoneMeterPlan[] {
  const s = obj(structure);
  const rooms = new Map(Object.entries(obj(s.rooms)).map(([u, r]) => [u, str(obj(r).name) ?? u]));
  const cats = new Map(Object.entries(obj(s.cats)).map(([u, c]) => [u, str(obj(c).name) ?? u]));
  const roomOf = (u: unknown) => (typeof u === 'string' ? (rooms.get(u) ?? null) : null);
  const catOf = (u: unknown) => (typeof u === 'string' ? (cats.get(u) ?? null) : null);
  const plans: LoxoneMeterPlan[] = [];

  for (const [key, raw] of Object.entries(obj(s.controls))) {
    const c = obj(raw);
    const uuid = str(c.uuidAction) ?? key;
    const states = obj(c.states);
    const details = obj(c.details);
    const st = (name: string) => str(states[name]);
    const base = {
      slug: `loxone-${uuid}`,
      name: str(c.name) ?? uuid,
      room: roomOf(c.room),
      category: catOf(c.cat),
    };

    switch (c.type) {
      case 'Jalousie': {
        const [position, up, down] = [st('position'), st('up'), st('down')];
        if (!position) break;
        const moving = (get: LoxoneStateLookup) => num(get(up ?? '')) === 1 || num(get(down ?? '')) === 1;
        const measures: LoxoneMeasure[] = [
          {
            quantity: LOXONE_QUANTITY.positionPct,
            uuids: [position, up, down].filter((u): u is string => !!u),
            minIntervalMs: 0,
            compute: (get) => {
              const v = num(get(position));
              return v === null || moving(get) ? null : pct(v);
            },
          },
        ];
        const slat = st('shadePosition');
        // Lamellen gibt es nur bei Raffstoren (Animation 0), nicht bei Dachfenster-Beschattung (Typ 502)
        if (slat && (details.animation ?? 0) === 0 && details.type !== 502) {
          measures.push({
            quantity: LOXONE_QUANTITY.slatPct,
            uuids: [slat, up, down].filter((u): u is string => !!u),
            minIntervalMs: 0,
            compute: (get) => {
              const v = num(get(slat));
              return v === null || moving(get) ? null : pct(v);
            },
          });
        }
        const auto = st('autoActive');
        if (auto && details.isAutomatic === true) {
          measures.push({
            quantity: LOXONE_QUANTITY.autoActive,
            uuids: [auto],
            minIntervalMs: 0,
            compute: (get) => num(get(auto)),
          });
        }
        plans.push({ ...base, kind: LOXONE_KIND.shading, unit: '%', measures });
        break;
      }
      case 'Window': {
        const [position, direction] = [st('position'), st('direction')];
        if (!position) break;
        plans.push({
          ...base,
          kind: LOXONE_KIND.window,
          unit: '%',
          measures: [
            {
              quantity: LOXONE_QUANTITY.openPct,
              uuids: [position, direction].filter((u): u is string => !!u),
              minIntervalMs: 0,
              compute: (get) => {
                const v = num(get(position));
                const dir = direction ? num(get(direction)) : 0;
                return v === null || (dir !== null && dir !== 0) ? null : pct(v);
              },
            },
          ],
        });
        break;
      }
      case 'WindowMonitor': {
        const statesUuid = st('windowStates');
        const windows = Array.isArray(details.windows) ? details.windows : [];
        if (!statesUuid) break;
        windows.forEach((w, index) => {
          const win = obj(w);
          const id = str(win.uuid) ?? `${uuid}-${index}`;
          plans.push({
            slug: `loxone-${id}`,
            name: str(win.name) ?? `Kontakt ${index + 1}`,
            kind: LOXONE_KIND.contact,
            unit: '',
            room: roomOf(win.room) ?? base.room,
            category: base.category,
            measures: [
              {
                quantity: LOXONE_QUANTITY.contactState,
                uuids: [statesUuid],
                minIntervalMs: 0,
                compute: (get) => contactStateAt(get(statesUuid), index),
              },
            ],
          });
        });
        break;
      }
      case 'LightControllerV2': {
        const master = new Set([str(details.masterValue), str(details.masterColor)].filter(Boolean));
        const circuits: { uuid: string; type: string }[] = [];
        for (const [subKey, subRaw] of Object.entries(obj(c.subControls))) {
          const sub = obj(subRaw);
          const subUuid = str(sub.uuidAction) ?? subKey;
          if (master.has(subUuid)) continue;
          const subStates = obj(sub.states);
          if (sub.type === 'Switch' && str(subStates.active)) {
            circuits.push({ uuid: str(subStates.active)!, type: 'switch' });
          } else if ((sub.type === 'Dimmer' || sub.type === 'EIBDimmer') && str(subStates.position)) {
            circuits.push({ uuid: str(subStates.position)!, type: 'dimmer' });
          }
        }
        const [activeMoods, moodList] = [st('activeMoods'), st('moodList')];
        plans.push({
          ...base,
          kind: LOXONE_KIND.light,
          unit: '',
          measures: [
            {
              quantity: LOXONE_QUANTITY.on,
              uuids: [...circuits.map((x) => x.uuid), activeMoods, moodList].filter((u): u is string => !!u),
              minIntervalMs: 0,
              compute: (get) =>
                lightOn(
                  circuits.map((x) => num(get(x.uuid))),
                  activeMoods ? get(activeMoods) : undefined,
                  moodList ? get(moodList) : undefined,
                ),
            },
          ],
        });
        break;
      }
      case 'InfoOnlyAnalog': {
        const value = st('value');
        if (!value) break;
        plans.push({
          ...base,
          kind: LOXONE_KIND.sensor,
          unit: unitFromFormat(details.format),
          measures: [
            {
              quantity: LOXONE_QUANTITY.value,
              uuids: [value],
              minIntervalMs: LOXONE_ANALOG_INTERVAL_MS,
              compute: (get) => num(get(value)),
            },
          ],
        });
        break;
      }
      case 'InfoOnlyDigital': {
        const active = st('active');
        if (!active) break;
        plans.push({
          ...base,
          kind: LOXONE_KIND.binary,
          unit: '',
          measures: [
            {
              quantity: LOXONE_QUANTITY.active,
              uuids: [active],
              minIntervalMs: 0,
              compute: (get) => {
                const v = num(get(active));
                return v === null ? null : v > 0 ? 1 : 0;
              },
            },
          ],
        });
        break;
      }
      default:
        break;
    }
  }
  return plans.sort((a, b) => compareRooms(a.room, b.room) || a.name.localeCompare(b.name, 'de'));
}
