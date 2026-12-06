import {
  createDb,
  type DbHandle,
  getAdapterStatus,
  getSetting,
  latestReading,
  listMetersByPrefix,
  readingsInRange,
  runMigrations,
} from '@hd/db';
import { LOXONE_QUANTITY as Q } from '@hd/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../adapter.ts';
import { type LoxoneConnection, LoxoneError, type LoxoneOptions } from '../loxone/client.ts';
import type { TextEvent, ValueEvent } from '../loxone/protocol.ts';
import { createLoxoneAdapter } from './loxone.ts';

const u = (n: number) => `0f000000-0000-0000-ffff0000000000${String(n).padStart(2, '0')}`;

// Erfundene Anlage: ein Raffstore, eine Balkontür, ein Außenfühler
const STRUCTURE = {
  rooms: { [u(1)]: { name: 'Wohnzimmer' } },
  cats: { [u(2)]: { name: 'Wetter' } },
  controls: {
    [u(10)]: {
      name: 'Raffstore',
      type: 'Jalousie',
      uuidAction: u(10),
      room: u(1),
      details: { animation: 0, type: 348 },
      states: { position: u(11), shadePosition: u(12), up: u(13), down: u(14) },
    },
    [u(20)]: {
      name: 'Türen',
      type: 'WindowMonitor',
      uuidAction: u(20),
      room: u(1),
      details: { windows: [{ name: 'Balkontür', uuid: u(21), room: u(1) }] },
      states: { windowStates: u(22) },
    },
    [u(30)]: {
      name: 'Temperatur',
      type: 'InfoOnlyAnalog',
      uuidAction: u(30),
      cat: u(2),
      details: { format: '%.1f°' },
      states: { value: u(31) },
    },
  },
};

const INITIAL: ValueEvent[] = [
  { uuid: u(11), value: 1 },
  { uuid: u(12), value: 0.5 },
  { uuid: u(13), value: 0 },
  { uuid: u(14), value: 0 },
  { uuid: u(31), value: -3.6 },
];

/** Erfundene Verbindung, die die Tests von außen mit Ereignissen füttern */
function fakeLoxone(opts: { failWith?: Error[] } = {}) {
  const calls: LoxoneOptions[] = [];
  const conns: {
    emitValues(e: ValueEvent[]): void;
    emitTexts(e: TextEvent[]): void;
    drop(code?: number): void;
    killed: boolean;
    keepalives: number;
    lastMessage: number;
  }[] = [];
  let tokenCounter = 0;
  const failures = [...(opts.failWith ?? [])];

  const connect = vi.fn(async (o: LoxoneOptions): Promise<LoxoneConnection> => {
    calls.push(o);
    const fail = failures.shift();
    if (fail) throw fail;
    let onValues: ((e: ValueEvent[]) => void)[] = [];
    let onTexts: ((e: TextEvent[]) => void)[] = [];
    let resolveClosed!: (v: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((r) => (resolveClosed = r));
    const jwt = o.token ?? `token-${++tokenCounter}`;
    const state = {
      emitValues: (e: ValueEvent[]) => onValues.forEach((cb) => cb(e)),
      emitTexts: (e: TextEvent[]) => onTexts.forEach((cb) => cb(e)),
      drop: (code = 1006) => {
        onValues = [];
        onTexts = [];
        resolveClosed({ code, reason: '' });
      },
      killed: false,
      keepalives: 0,
      lastMessage: Date.now(),
    };
    conns.push(state);
    return {
      info: { version: '17.3', httpsStatus: 1, local: true },
      token: { validUntil: new Date(Date.now() + 30 * 86_400_000), rights: 4, unsecurePass: false },
      jwt: () => jwt,
      reusedToken: !!o.token,
      refreshToken: async () => ({ validUntil: new Date(), rights: 4, unsecurePass: false }),
      lastMessageAt: () => state.lastMessage,
      command: async () => ({ control: '', value: null, code: 200 }),
      structure: async () => STRUCTURE,
      enableStatusUpdates: async () => {
        state.emitValues(INITIAL);
        state.emitTexts([{ uuid: u(22), icon: '', text: '1' }]);
      },
      onValues: (cb) => void onValues.push(cb),
      onTexts: (cb) => void onTexts.push(cb),
      keepalive: () => {
        state.keepalives++;
        state.lastMessage = Date.now();
      },
      killToken: async () => {
        state.killed = true;
      },
      close: () => state.drop(1000),
      closed,
    };
  });
  return { connect, calls, conns };
}

describe('Loxone-Adapter', () => {
  let h: DbHandle;
  const lines: string[] = [];
  const log = createLogger('loxone', (l) => lines.push(l));
  let clock = Date.UTC(2026, 11, 6, 12, 0);
  const now = () => clock;

  beforeEach(async () => {
    h = createDb('pglite://memory');
    await runMigrations(h);
    lines.length = 0;
    clock = Date.UTC(2026, 11, 6, 12, 0);
  });

  afterEach(async () => {
    await h.close();
  });

  const base = { host: '192.0.2.10', user: 'dashboard', password: 'geheim', now, tickMs: 20, retryMs: [10] };

  it('legt Messstellen mit Raum an und speichert die Anfangswerte', async () => {
    const fake = fakeLoxone();
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(async () => expect(await getAdapterStatus(h.db, 'loxone')).not.toBeNull());

    const meters = await listMetersByPrefix(h.db, 'loxone-');
    expect(meters.map((m) => [m.name, m.kind, m.room, m.category])).toEqual(
      expect.arrayContaining([
        ['Raffstore', 'shading', 'Wohnzimmer', null],
        ['Balkontür', 'contact', 'Wohnzimmer', null],
        ['Temperatur', 'sensor', null, 'Wetter'],
      ]),
    );
    await vi.waitFor(async () =>
      expect(await latestReading(h.db, `loxone-${u(21)}`, Q.contactState)).toMatchObject({ value: 1 }),
    );
    expect((await latestReading(h.db, `loxone-${u(10)}`, Q.positionPct))?.value).toBe(100);
    expect((await latestReading(h.db, `loxone-${u(10)}`, Q.slatPct))?.value).toBe(50);
    expect((await latestReading(h.db, `loxone-${u(30)}`, Q.value))?.value).toBe(-3.6);
    expect(await getAdapterStatus(h.db, 'loxone')).toMatchObject({ target: '192.0.2.10', lastError: null });

    // Anmeldung als App mit fester Client-Kennung, die in den Einstellungen bleibt
    expect(fake.calls[0]).toMatchObject({ user: 'dashboard', permission: 4, token: null });
    expect(fake.calls[0]!.clientUuid).toBe(await getSetting(h.db, 'loxone.clientUuid'));

    await adapter.stop();
    expect(fake.conns[0]!.killed).toBe(true);
    expect(lines.join('\n')).not.toContain('geheim');
  });

  it('speichert Änderungen sofort, analoge Werte höchstens alle 15 Minuten', async () => {
    const fake = fakeLoxone();
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(async () =>
      expect(await latestReading(h.db, `loxone-${u(30)}`, Q.value)).not.toBeNull(),
    );
    const conn = fake.conns[0]!;

    clock += 60_000;
    conn.emitTexts([{ uuid: u(22), icon: '', text: '4' }]);
    conn.emitValues([{ uuid: u(31), value: -3.2 }]);
    await vi.waitFor(async () =>
      expect((await latestReading(h.db, `loxone-${u(21)}`, Q.contactState))?.value).toBe(4),
    );
    expect((await latestReading(h.db, `loxone-${u(30)}`, Q.value))?.value).toBe(-3.6);

    // Jalousie fährt: nichts speichern, erst wenn sie steht
    conn.emitValues([
      { uuid: u(14), value: 1 },
      { uuid: u(11), value: 0.6 },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    expect((await latestReading(h.db, `loxone-${u(10)}`, Q.positionPct))?.value).toBe(100);
    conn.emitValues([{ uuid: u(14), value: 0 }]);
    await vi.waitFor(async () =>
      expect((await latestReading(h.db, `loxone-${u(10)}`, Q.positionPct))?.value).toBe(60),
    );

    // Nach 15 Minuten trägt der Takt den gedrosselten Wert nach
    clock += 15 * 60_000;
    await vi.waitFor(async () =>
      expect((await latestReading(h.db, `loxone-${u(30)}`, Q.value))?.value).toBe(-3.2),
    );
    const meterId = (await listMetersByPrefix(h.db, `loxone-${u(30)}`))[0]!.id;
    expect(
      (await readingsInRange(h.db, meterId, Q.value, new Date(0), new Date(clock + 1))).map((r) => r.value),
    ).toEqual([-3.6, -3.2]);
    await adapter.stop();
  });

  it('verbindet neu und nimmt dabei den vorhandenen Token mit', async () => {
    const fake = fakeLoxone();
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(() => expect(fake.conns).toHaveLength(1));
    await vi.waitFor(async () => expect(await getAdapterStatus(h.db, 'loxone')).not.toBeNull());
    fake.conns[0]!.drop();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    expect(fake.calls[1]!.token).toBe('token-1');
    await vi.waitFor(async () => expect((await getAdapterStatus(h.db, 'loxone'))?.lastError).toBeNull());
    await adapter.stop();
  });

  it('Miniserver antwortet nicht mehr: Verbindung wird neu aufgebaut', async () => {
    const fake = fakeLoxone();
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect, staleMs: 1000 });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(() => expect(fake.conns).toHaveLength(1));
    clock += 5000;
    fake.conns[0]!.lastMessage = clock - 5000;
    await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThanOrEqual(2));
    expect(lines.some((l) => l.includes('antwortet nicht mehr'))).toBe(true);
    await adapter.stop();
  });

  it('abgelehnte Anmeldung: Fehler im Status, Token verworfen, lange Pause', async () => {
    const fake = fakeLoxone({ failWith: [new LoxoneError('Benutzer oder Passwort falsch (401)', 401)] });
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect, authRetryMs: 60_000 });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(async () =>
      expect((await getAdapterStatus(h.db, 'loxone'))?.lastError).toBe(
        'LoxoneError: Benutzer oder Passwort falsch (401)',
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
    // retryMs wäre 10 ms; nach 401 wartet der Adapter authRetryMs
    expect(fake.calls).toHaveLength(1);
    await adapter.stop();
    expect(lines.some((l) => l.includes('"nächsterVersuchS":60'))).toBe(true);
  });

  it('Netzwerkfehler: nächster Versuch nach kurzer Pause', async () => {
    const fake = fakeLoxone({ failWith: [new LoxoneError('Miniserver nicht erreichbar (TimeoutError)')] });
    const adapter = createLoxoneAdapter({ ...base, connect: fake.connect });
    await adapter.start({ db: h.db, log });
    await vi.waitFor(() => expect(fake.conns).toHaveLength(1));
    await vi.waitFor(async () => expect((await getAdapterStatus(h.db, 'loxone'))?.lastError).toBeNull());
    await adapter.stop();
  });
});
