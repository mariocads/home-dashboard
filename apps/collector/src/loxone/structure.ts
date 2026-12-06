import { compareRooms } from '@hd/domain';
import type { MiniserverInfo } from './protocol.ts';
import type { LoxoneToken } from './client.ts';

/** Ein Baustein aus LoxAPP3.json, Unterbausteine flach mit "Eltern / Kind" im Namen */
export interface LoxControl {
  uuid: string;
  name: string;
  type: string;
  room: string | null;
  cat: string | null;
  /** Statusname → UUID(s) der Statusmeldung */
  states: { name: string; uuids: string[] }[];
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}

function names(group: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const [uuid, v] of Object.entries(obj(group))) out.set(uuid, String(obj(v).name ?? uuid));
  return out;
}

function statesOf(v: unknown): LoxControl['states'] {
  return Object.entries(obj(v)).map(([name, ids]) => ({
    name,
    uuids: (Array.isArray(ids) ? ids : [ids]).map(String),
  }));
}

/** Alle Bausteine samt Unterbausteinen, sortiert nach Raum und Name */
export function listControls(structure: Json): LoxControl[] {
  const rooms = names(structure.rooms);
  const cats = names(structure.cats);
  const out: LoxControl[] = [];

  function add(uuid: string, raw: unknown, parent: LoxControl | null) {
    const c = obj(raw);
    const room = typeof c.room === 'string' ? (rooms.get(c.room) ?? null) : (parent?.room ?? null);
    const cat = typeof c.cat === 'string' ? (cats.get(c.cat) ?? null) : (parent?.cat ?? null);
    const name = String(c.name ?? uuid);
    const control: LoxControl = {
      uuid: String(c.uuidAction ?? uuid),
      name: parent ? `${parent.name} / ${name}` : name,
      type: String(c.type ?? '?'),
      room,
      cat,
      states: statesOf(c.states),
    };
    out.push(control);
    for (const [subUuid, sub] of Object.entries(obj(c.subControls))) add(subUuid, sub, control);
  }

  for (const [uuid, c] of Object.entries(obj(structure.controls))) add(uuid, c, null);
  return out.sort((a, b) => compareRooms(a.room, b.room) || a.name.localeCompare(b.name, 'de'));
}

/**
 * Strukturdatei ohne Kennungen des Miniservers (Seriennummer, Adressen, Standort). Bleibt nur
 * lokal, aber Seriennummer und Adressen gehören auch dort nicht hin.
 */
export function stripPrivate(structure: Json): Json {
  const ms = obj(structure.msInfo);
  return { ...structure, msInfo: { swVersion: ms.swVersion ?? null, languageCode: ms.languageCode ?? null } };
}

/** Rechte-Bits des Tokens (Auszug aus der Doku) */
const RIGHTS: [number, string][] = [
  [0x1, 'Admin'],
  [0x2, 'Web'],
  [0x4, 'App'],
  [0x8, 'Config'],
  [0x10, 'FTP'],
  [0x20, 'Eigenes Passwort'],
  [0x40, 'Expertenmodus'],
  [0x80, 'Betriebsmodi'],
  [0x100, 'System-Webservices'],
  [0x200, 'Automatik-Regeln'],
  [0x400, 'Expertenmodus light'],
  [0x800, 'Benutzerverwaltung'],
  [0x1000, 'Geräteverwaltung'],
  [0x2000, 'Plugins'],
  [0x8000, 'Update'],
  [0x10000, 'Backup'],
];

export function rightNames(bits: number): string[] {
  return RIGHTS.filter(([b]) => (bits & b) !== 0).map(([, n]) => n);
}

/** Rechte, die ein reiner Lese-Benutzer nicht braucht */
export const EXCESS_RIGHTS =
  0x1 | 0x8 | 0x10 | 0x40 | 0x100 | 0x400 | 0x800 | 0x1000 | 0x2000 | 0x8000 | 0x10000;

function formatValue(v: number | string | undefined): string {
  if (v === undefined) return '–';
  if (typeof v === 'string') {
    const t = v.replace(/\s+/g, ' ').replace(/\|/g, '/');
    return `„${t.length > 40 ? `${t.slice(0, 40)}…` : t}“`;
  }
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

export interface ProbeReport {
  at: Date;
  info: MiniserverInfo;
  token: LoxoneToken;
  structure: Json;
  values: Map<string, number | string>;
}

/** Lesbare Übersicht: je Raum die Bausteine mit Typ, Kategorie und aktuellen Werten */
export function probeMarkdown(r: ProbeReport): string {
  const controls = listControls(r.structure);
  const types = new Map<string, number>();
  for (const c of controls) types.set(c.type, (types.get(c.type) ?? 0) + 1);

  const tls = r.info.httpsStatus === 1 ? 'ja' : r.info.httpsStatus === 2 ? 'Zertifikat abgelaufen' : 'nein';
  const excess = rightNames(r.token.rights & EXCESS_RIGHTS);
  const lines = [
    `# Loxone-Erkundung ${r.at.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    `- Firmware: ${r.info.version ?? 'unbekannt'}`,
    `- TLS (HTTPS/WSS) möglich: ${tls}`,
    `- Verbindung als lokal erkannt: ${r.info.local === null ? 'unbekannt' : r.info.local ? 'ja' : 'nein'}`,
    `- Rechte des Tokens: ${rightNames(r.token.rights).join(', ') || 'keine'}`,
    ...(excess.length ? [`- ⚠ Mehr Rechte als zum Lesen nötig: ${excess.join(', ')}`] : []),
    ...(r.token.unsecurePass ? ['- ⚠ Der Miniserver hält das Passwort für schwach'] : []),
    `- Räume: ${Object.keys(obj(r.structure.rooms)).length}, Kategorien: ${Object.keys(obj(r.structure.cats)).length}, Bausteine: ${controls.length}, Werte empfangen: ${r.values.size}`,
    '',
    '## Bausteintypen',
    '',
    '| Typ | Anzahl |',
    '| --- | --- |',
    ...[...types].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t, n]) => `| ${t} | ${n} |`),
  ];

  let room: string | null | undefined;
  for (const c of controls) {
    if (c.room !== room) {
      room = c.room;
      lines.push(
        '',
        `## ${room ?? 'Ohne Raum'}`,
        '',
        '| Baustein | Typ | Kategorie | Werte |',
        '| --- | --- | --- | --- |',
      );
    }
    const vals = c.states
      .map((s) => `${s.name}=${s.uuids.map((u) => formatValue(r.values.get(u))).join('/')}`)
      .join(', ');
    lines.push(`| ${c.name.replace(/\|/g, '/')} | ${c.type} | ${c.cat ?? '–'} | ${vals || '–'} |`);
  }

  const weather = obj(r.structure.weatherServer);
  if (Object.keys(weather).length) {
    lines.push('', '## Wetterdienst', '');
    for (const s of statesOf(weather.states)) {
      lines.push(`- ${s.name}: ${s.uuids.map((u) => formatValue(r.values.get(u))).join('/')}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
