import {
  getSetting,
  insertReadings,
  type NewReading,
  saveAdapterStatus,
  setSetting,
  syncMeter,
} from '@hd/db';
import { LOXONE_SOURCE, type LoxoneMeasure, type LoxoneStateValue, planLoxone } from '@hd/domain';
import type { Adapter, AdapterContext, AdapterStatus } from '../adapter.ts';
import { connectLoxone, type LoxoneConnection, LoxoneError, type LoxoneOptions } from '../loxone/client.ts';
import { randomClientUuid } from '../loxone/protocol.ts';

export interface LoxoneAdapterOptions {
  /** IP oder Hostname des Miniservers im LAN */
  host: string;
  user: string;
  password: string;
  now?: () => number;
  /** Für Tests austauschbar */
  connect?: (opts: LoxoneOptions) => Promise<LoxoneConnection>;
  /** Takt für Keepalive, Status und gedrosselte Werte */
  tickMs?: number;
  /** Ohne Nachricht so lange: Verbindung gilt als tot */
  staleMs?: number;
  /** Wartezeiten vor dem nächsten Versuch, die letzte gilt danach dauerhaft */
  retryMs?: number[];
  /** Nach abgelehnter Anmeldung länger warten, sonst sperrt der Miniserver den Benutzer */
  authRetryMs?: number;
  /** Token so lange vor Ablauf verlängern */
  refreshBeforeMs?: number;
  /** Unveränderte Werte spätestens nach dieser Zeit erneut speichern (Verläufe, „Stand“) */
  rewriteMs?: number;
}

const CLIENT_UUID_KEY = 'loxone.clientUuid';

interface MeasureState {
  meterId: number;
  measure: LoxoneMeasure;
  last: { ts: number; value: number } | null;
}

function describeError(e: unknown): string {
  if (e instanceof LoxoneError) return `LoxoneError: ${e.message}`;
  const err = e as Error;
  return `${err.name}: ${err.message}`;
}

/**
 * Liest den Loxone Miniserver über eine dauerhafte WebSocket-Verbindung (nur lesend). Werte kommen
 * als Ereignis bei jeder Änderung; gespeichert werden Beschattung, Fenster, Türkontakte, Licht und
 * Info-Bausteine (z. B. Wetterstation). Der Token bleibt nur im Speicher und wird beim Beenden
 * gelöscht.
 */
export function createLoxoneAdapter(opts: LoxoneAdapterOptions): Adapter {
  const now = opts.now ?? Date.now;
  const connect = opts.connect ?? connectLoxone;
  const tickMs = opts.tickMs ?? 60_000;
  const staleMs = opts.staleMs ?? 150_000;
  const retryMs = opts.retryMs ?? [5_000, 15_000, 60_000, 300_000];
  const authRetryMs = opts.authRetryMs ?? 15 * 60_000;
  const refreshBeforeMs = opts.refreshBeforeMs ?? 2 * 86_400_000;
  const rewriteMs = opts.rewriteMs ?? 86_400_000;

  let ctx: AdapterContext | null = null;
  let running = false;
  let conn: LoxoneConnection | null = null;
  let jwt: string | null = null;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  const states = new Map<string, MeasureState>();
  const status: Pick<AdapterStatus, 'lastSuccessAt' | 'lastError'> = { lastSuccessAt: null, lastError: null };

  async function saveStatus(error: string | null) {
    if (!ctx) return;
    if (error === null) status.lastSuccessAt = new Date(now());
    status.lastError = error;
    try {
      await saveAdapterStatus(
        ctx.db,
        { name: 'loxone', target: opts.host, lastSuccessAt: status.lastSuccessAt, lastError: error },
        new Date(now()),
      );
    } catch (e) {
      ctx.log.error('Status nicht gespeichert', { error: describeError(e) });
    }
  }

  async function clientUuid(): Promise<string> {
    const stored = await getSetting(ctx!.db, CLIENT_UUID_KEY);
    if (typeof stored === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/.test(stored))
      return stored;
    const created = randomClientUuid();
    await setSetting(ctx!.db, CLIENT_UUID_KEY, created);
    return created;
  }

  /**
   * Neue Werte der betroffenen Größen speichern. Gedrosselte Größen (analoge Werte) warten, bis ihr
   * Mindestabstand um ist; der Takt prüft dann alle Größen erneut.
   */
  async function write(keys: Iterable<string>, values: Map<string, LoxoneStateValue>) {
    const t = now();
    const get = (u: string) => values.get(u);
    const byMeter = new Map<number, NewReading[]>();
    for (const key of keys) {
      const s = states.get(key);
      if (!s) continue;
      const value = s.measure.compute(get);
      if (value === null) continue;
      const changed = !s.last || s.last.value !== value;
      const due = !s.last || t - s.last.ts >= rewriteMs;
      if (!changed && !due) continue;
      if (changed && !due && s.last && t - s.last.ts < s.measure.minIntervalMs) continue;
      s.last = { ts: t, value };
      const rows = byMeter.get(s.meterId) ?? [];
      rows.push({ quantity: s.measure.quantity, ts: new Date(t), value });
      byMeter.set(s.meterId, rows);
    }
    for (const [meterId, rows] of byMeter) await insertReadings(ctx!.db, meterId, LOXONE_SOURCE, rows);
  }

  /** Eine Verbindung: anmelden, Struktur lesen, Ereignisse speichern, bis sie abreißt. */
  async function session(): Promise<void> {
    const c = ctx!;
    const lox = await connect({
      host: opts.host,
      user: opts.user,
      password: opts.password,
      token: jwt,
      clientUuid: await clientUuid(),
      clientInfo: 'Home Dashboard',
      permission: 4,
    });
    conn = lox;
    jwt = lox.jwt();
    try {
      const plans = planLoxone(await lox.structure());
      const byUuid = new Map<string, string[]>();
      const live = new Set<string>();
      for (const plan of plans) {
        const meterId = await syncMeter(c.db, {
          slug: plan.slug,
          name: plan.name,
          kind: plan.kind,
          unit: plan.unit,
          room: plan.room,
          category: plan.category,
        });
        for (const measure of plan.measures) {
          const key = `${plan.slug}|${measure.quantity}`;
          live.add(key);
          const prev = states.get(key);
          states.set(key, { meterId, measure, last: prev?.last ?? null });
          for (const u of measure.uuids) byUuid.set(u, [...(byUuid.get(u) ?? []), key]);
        }
      }
      for (const key of [...states.keys()]) if (!live.has(key)) states.delete(key);

      const values = new Map<string, LoxoneStateValue>();
      let dirty = new Set<string>();
      // Schreibvorgänge nacheinander, damit Ereignis und Takt nicht denselben Wert doppelt speichern
      let chain: Promise<void> = Promise.resolve();
      const queue = (keys: Iterable<string>) => {
        chain = chain
          .then(() => write(keys, values))
          .catch((e: unknown) => c.log.error('Werte nicht gespeichert', { error: describeError(e) }));
        return chain;
      };
      const flush = () => {
        if (dirty.size === 0) return;
        const keys = dirty;
        dirty = new Set();
        void queue(keys);
      };
      const onEvent = (uuid: string, value: LoxoneStateValue) => {
        values.set(uuid, value);
        for (const key of byUuid.get(uuid) ?? []) dirty.add(key);
      };
      lox.onValues((events) => {
        for (const e of events) onEvent(e.uuid, e.value);
        flush();
      });
      lox.onTexts((events) => {
        for (const e of events) onEvent(e.uuid, e.text);
        flush();
      });
      await lox.enableStatusUpdates();
      c.log.info('Loxone verbunden', {
        bausteine: plans.length,
        werte: states.size,
        tokenWiederverwendet: lox.reusedToken,
      });
      await saveStatus(null);

      const timer = setInterval(() => {
        void (async () => {
          if (now() - lox.lastMessageAt() > staleMs) {
            c.log.warn('Loxone antwortet nicht mehr, baue neu auf');
            lox.close();
            return;
          }
          lox.keepalive();
          if (lox.token.validUntil.getTime() - now() < refreshBeforeMs) {
            try {
              await lox.refreshToken();
              jwt = lox.jwt();
              c.log.info('Loxone-Token verlängert', { bis: lox.token.validUntil.toISOString() });
            } catch (e) {
              c.log.warn('Token nicht verlängert', { error: describeError(e) });
            }
          }
          // Gedrosselte und lange unveränderte Werte nachtragen
          await queue([...states.keys()]);
          await saveStatus(null);
        })();
      }, tickMs);
      const closed = await lox.closed;
      clearInterval(timer);
      await chain;
      if (running) throw new LoxoneError(`Verbindung getrennt (${closed.code})`, closed.code);
    } finally {
      conn = null;
    }
  }

  async function run() {
    let attempt = 0;
    while (running) {
      let delay: number;
      try {
        await session();
        attempt = 0;
        delay = retryMs[0]!;
      } catch (e) {
        if (!running) break;
        const msg = describeError(e);
        const auth = e instanceof LoxoneError && (e.code === 401 || e.code === 4003);
        if (e instanceof LoxoneError && e.code === 401) jwt = null;
        delay = auth ? authRetryMs : retryMs[Math.min(attempt, retryMs.length - 1)]!;
        attempt++;
        ctx!.log.warn('Loxone nicht verbunden', { error: msg, nächsterVersuchS: Math.round(delay / 1000) });
        await saveStatus(msg);
      }
      if (!running) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delay);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = null;
    }
  }

  return {
    name: 'loxone',
    async start(context) {
      ctx = context;
      running = true;
      loop = run();
    },
    async stop() {
      running = false;
      wake?.();
      const c = conn;
      if (c) {
        // Token beim Miniserver löschen, sonst sammeln sich bei jedem Neustart Tokens an
        await Promise.race([c.killToken(), new Promise((r) => setTimeout(r, 3000))]);
        c.close();
      }
      await loop;
    },
    status() {
      return { name: 'loxone', running, ...status };
    },
  };
}
