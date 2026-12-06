import {
  type AesSession,
  credentialHash,
  encryptCommand,
  encryptSessionKey,
  type HashAlg,
  hmacHex,
  LOX_MSG,
  loxoneTime,
  type LoxHeader,
  type LoxResponse,
  type MiniserverInfo,
  newAesSession,
  parseApiKey,
  parseHeader,
  parsePublicKey,
  parseResponse,
  parseTextEvents,
  parseValueEvents,
  type TextEvent,
  toHashAlg,
  type ValueEvent,
} from './protocol.ts';

/** Das Nötigste eines WebSockets, damit Tests einen erfundenen Miniserver einsetzen können */
export interface SocketLike {
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface LoxoneOptions {
  /** IP oder Hostname im LAN, optional mit Port */
  host: string;
  user: string;
  password: string;
  /** Vorhandener Token; die Anmeldung damit wird zuerst versucht, das Passwort nur als Rückfall */
  token?: string | null;
  /** Kennung dieses Clients am Miniserver (8-4-4-16 Hex) */
  clientUuid: string;
  clientInfo: string;
  /** 2 = Web (kurzlebig), 4 = App (Wochen) */
  permission?: 2 | 4;
  timeoutMs?: number;
  fetch?: typeof fetch;
  createSocket?: (url: string, protocol: string) => SocketLike;
  /** Für Tests: fester Sitzungsschlüssel und Salz */
  session?: AesSession;
  salt?: string;
}

export interface LoxoneToken {
  validUntil: Date;
  rights: number;
  unsecurePass: boolean;
}

export interface LoxoneConnection {
  info: MiniserverInfo;
  /** Gültigkeit und Rechte des aktuellen Tokens */
  readonly token: LoxoneToken;
  /** Der Token selbst, um ihn bei der nächsten Verbindung wiederzuverwenden (nur im Speicher halten) */
  jwt(): string;
  /** Mit dem vorhandenen Token angemeldet (statt mit Passwort) */
  readonly reusedToken: boolean;
  /** Token verlängern, bevor er abläuft */
  refreshToken(): Promise<LoxoneToken>;
  /** Zeitpunkt der letzten Nachricht vom Miniserver (ms), auch Keepalive-Antworten */
  lastMessageAt(): number;
  /** Kommando senden, Antwort mit Code prüfen (Fehler bei Code ≠ 200) */
  command(cmd: string, opts?: { encrypt?: boolean; timeoutMs?: number }): Promise<LoxResponse>;
  /** Strukturdatei LoxAPP3.json */
  structure(): Promise<Record<string, unknown>>;
  /** Statusmeldungen einschalten; danach kommen alle aktuellen Werte und später nur Änderungen */
  enableStatusUpdates(): Promise<void>;
  onValues(cb: (events: ValueEvent[]) => void): void;
  onTexts(cb: (events: TextEvent[]) => void): void;
  keepalive(): void;
  /** Token beim Miniserver ungültig machen (danach schließt er meist die Verbindung) */
  killToken(): Promise<void>;
  close(): void;
  closed: Promise<{ code: number; reason: string }>;
}

export class LoxoneError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null = null, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LoxoneError';
    this.code = code;
  }
}

const CODE_TEXT: Record<number, string> = {
  400: 'Anfrage abgelehnt (400)',
  401: 'Benutzer oder Passwort falsch (401)',
  403: 'keine Berechtigung (403)',
  420: 'Anmeldung zu spät (420)',
  423: 'Benutzer gesperrt (423)',
  500: 'Fehler im Miniserver (500)',
};

function hostBase(host: string): string {
  return host.replace(/^\w+:\/\//, '').replace(/\/+$/, '');
}

interface Pending {
  resolve: (text: string) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Verbindet sich mit dem Miniserver (lokal, ws://), tauscht einen AES-Sitzungsschlüssel aus und
 * holt einen JSON Web Token. Das Passwort verlässt den Rechner nur als HMAC in einem
 * verschlüsselten Kommando und wird nicht gespeichert.
 */
export async function connectLoxone(opts: LoxoneOptions): Promise<LoxoneConnection> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const doFetch = opts.fetch ?? fetch;
  const base = hostBase(opts.host);

  async function http(path: string): Promise<LoxResponse> {
    let res: Response;
    try {
      res = await doFetch(`http://${base}/${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new LoxoneError(`Miniserver nicht erreichbar (${(e as Error).name})`, null, { cause: e });
    }
    if (!res.ok)
      throw new LoxoneError(`Miniserver: HTTP ${res.status} bei ${path.split('/').slice(0, 3).join('/')}`);
    return parseResponse(await res.text());
  }

  const info = parseApiKey((await http('jdev/cfg/apiKey')).value);
  const publicKey = parsePublicKey(String((await http('jdev/sys/getPublicKey')).value));

  const createSocket =
    opts.createSocket ??
    ((url: string, protocol: string) => new WebSocket(url, protocol) as unknown as SocketLike);
  const ws = createSocket(`ws://${base}/ws/rfc6455`, 'remotecontrol');
  ws.binaryType = 'arraybuffer';

  const queue: Pending[] = [];
  const valueListeners: ((e: ValueEvent[]) => void)[] = [];
  const textListeners: ((e: TextEvent[]) => void)[] = [];
  let header: LoxHeader | null = null;
  let resolveClosed!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => (resolveClosed = r));

  function failAll(e: Error) {
    for (const p of queue.splice(0)) {
      clearTimeout(p.timer);
      p.reject(e);
    }
  }

  let lastMessage = Date.now();
  ws.onmessage = (ev) => {
    lastMessage = Date.now();
    const data = ev.data;
    if (typeof data === 'string') {
      header = null;
      const p = queue.shift();
      if (p) {
        clearTimeout(p.timer);
        p.resolve(data);
      }
      return;
    }
    const bytes = new Uint8Array(data as ArrayBuffer);
    if (!header) {
      const h = parseHeader(bytes);
      if (!h || h.estimated) return;
      if (h.type === LOX_MSG.keepalive || h.type === LOX_MSG.outOfService) return;
      header = h;
      return;
    }
    const type = header.type;
    header = null;
    if (type === LOX_MSG.values) for (const cb of valueListeners) cb(parseValueEvents(bytes));
    else if (type === LOX_MSG.texts) for (const cb of textListeners) cb(parseTextEvents(bytes));
  };
  ws.onclose = (ev) => {
    failAll(new LoxoneError(`Verbindung geschlossen (${ev.code})`, ev.code));
    resolveClosed({ code: ev.code, reason: ev.reason });
  };
  ws.onerror = () => {};

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new LoxoneError('WebSocket: keine Verbindung')), timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    void closed.then((c) => {
      clearTimeout(timer);
      reject(
        new LoxoneError(
          c.code === 4003
            ? 'Miniserver sperrt nach Fehlversuchen (4003)'
            : `WebSocket geschlossen (${c.code})`,
          c.code,
        ),
      );
    });
  });

  function sendRaw(cmd: string, ms = timeoutMs): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = queue.findIndex((p) => p.timer === timer);
        if (i !== -1) queue.splice(i, 1);
        reject(new LoxoneError(`keine Antwort nach ${Math.round(ms / 1000)} s`));
      }, ms);
      queue.push({ resolve, reject, timer });
      ws.send(cmd);
    });
  }

  const session = opts.session ?? newAesSession();
  const salt = opts.salt ?? Buffer.from(crypto.getRandomValues(new Uint8Array(2))).toString('hex');

  async function command(
    cmd: string,
    o: { encrypt?: boolean; timeoutMs?: number } = {},
  ): Promise<LoxResponse> {
    const res = parseResponse(
      await sendRaw(o.encrypt ? encryptCommand(session, salt, cmd) : cmd, o.timeoutMs),
    );
    if (res.code !== 200) throw new LoxoneError(CODE_TEXT[res.code] ?? `Fehlercode ${res.code}`, res.code);
    return res;
  }

  let token = '';
  let tokenInfo: LoxoneToken;
  let userHashAlg: HashAlg = 'SHA1';
  let reusedToken = false;
  const user = encodeURIComponent(opts.user);

  const toTokenInfo = (v: Record<string, unknown>, prev?: LoxoneToken): LoxoneToken => ({
    validUntil: loxoneTime(Number(v.validUntil)),
    rights: Number(v.tokenRights ?? prev?.rights ?? 0),
    unsecurePass: v.unsecurePass === true,
  });

  /** Schlüssel für den nächsten Hash; liefert auch das Hash-Verfahren des Benutzers */
  async function getKey() {
    const key = (await command(`jdev/sys/getkey2/${user}`)).value as Record<string, unknown>;
    userHashAlg = toHashAlg(key.hashAlg);
    return { key: String(key.key), salt: String(key.salt), hashAlg: userHashAlg };
  }

  async function tokenHash(): Promise<string> {
    const key = await getKey();
    return hmacHex(key.key, token, key.hashAlg);
  }

  try {
    await command(`jdev/sys/keyexchange/${encryptSessionKey(publicKey, session)}`);
    if (opts.token) {
      token = opts.token;
      try {
        const res = await command(`authwithtoken/${await tokenHash()}/${user}`, { encrypt: true });
        tokenInfo = toTokenInfo(res.value as Record<string, unknown>);
        reusedToken = true;
      } catch (e) {
        // Abgelaufen oder gelöscht: neu mit Passwort anmelden
        if (!(e instanceof LoxoneError) || e.code !== 401) throw e;
        token = '';
      }
    }
    if (!reusedToken) {
      const hash = credentialHash(opts.user, opts.password, await getKey());
      const jwt = (
        await command(
          `jdev/sys/getjwt/${hash}/${user}/${opts.permission ?? 2}/${opts.clientUuid}/${encodeURIComponent(opts.clientInfo)}`,
          { encrypt: true },
        )
      ).value as Record<string, unknown>;
      token = String(jwt.token);
      tokenInfo = toTokenInfo(jwt);
    }
  } catch (e) {
    ws.close();
    throw e;
  }

  return {
    info,
    get token() {
      return tokenInfo;
    },
    jwt: () => token,
    reusedToken,
    async refreshToken() {
      const res = await command(`jdev/sys/refreshjwt/${await tokenHash()}/${user}`, { encrypt: true });
      const v = res.value as Record<string, unknown>;
      if (typeof v.token === 'string' && v.token) token = v.token;
      tokenInfo = toTokenInfo(v, tokenInfo);
      return tokenInfo;
    },
    lastMessageAt: () => lastMessage,
    command,
    async structure() {
      return JSON.parse(await sendRaw('data/LoxAPP3.json', Math.max(timeoutMs, 30_000))) as Record<
        string,
        unknown
      >;
    },
    async enableStatusUpdates() {
      await command('jdev/sps/enablebinstatusupdate', { timeoutMs: Math.max(timeoutMs, 30_000) });
    },
    onValues: (cb) => void valueListeners.push(cb),
    onTexts: (cb) => void textListeners.push(cb),
    keepalive: () => ws.send('keepalive'),
    async killToken() {
      try {
        await command(`jdev/sys/killtoken/${await tokenHash()}/${user}`, { encrypt: true });
      } catch {
        // Token läuft ohnehin ab (Web-Berechtigung), ein Fehler beim Aufräumen ist kein Abbruchgrund
      }
    },
    close: () => ws.close(),
    closed,
  };
}
