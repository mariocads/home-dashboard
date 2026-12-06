import { constants, createHash, createHmac, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { connectLoxone, LoxoneError, type SocketLike } from './client.ts';
import { aesDecrypt, type AesSession } from './protocol.ts';
import { listControls, probeMarkdown, stripPrivate } from './structure.ts';

const KEY = Buffer.from('schluessel-vom-miniserver').toString('hex');
const USER_SALT = 'benutzer-salz';
const PASSWORD = 'richtig';
const ROOM = '0a000001-0000-0001-ffff000000000000';
const CAT = '0a000002-0000-0001-ffff000000000000';
const TEMP = '0b000001-0000-0001-ffff000000000000';
const WIN = '0b000002-0000-0001-ffff000000000000';

// Erfundene Strukturdatei im Aufbau von LoxAPP3.json
const STRUCTURE = {
  lastModified: '2026-12-01 10:00:00',
  msInfo: { serialNr: '504F94000001', localUrl: '192.0.2.10', swVersion: '15.3.1.2', languageCode: 'DEU' },
  rooms: { [ROOM]: { name: 'Wohnzimmer' } },
  cats: { [CAT]: { name: 'Klima' } },
  controls: {
    '0c000001-0000-0001-ffff000000000000': {
      name: 'Raumregler',
      type: 'IRoomControllerV2',
      uuidAction: '0c000001-0000-0001-ffff000000000000',
      room: ROOM,
      cat: CAT,
      states: { tempActual: TEMP },
      subControls: {
        '0c000002-0000-0001-ffff000000000000': {
          name: 'Fenster',
          type: 'InfoOnlyDigital',
          uuidAction: '0c000002-0000-0001-ffff000000000000',
          states: { active: WIN },
        },
      },
    },
  },
};

function uuidBytes(uuid: string): Buffer {
  const [d1, d2, d3, d4] = uuid.split('-') as [string, string, string, string];
  const b = Buffer.alloc(16);
  b.writeUInt32LE(parseInt(d1, 16), 0);
  b.writeUInt16LE(parseInt(d2, 16), 4);
  b.writeUInt16LE(parseInt(d3, 16), 6);
  Buffer.from(d4, 'hex').copy(b, 8);
  return b;
}

function header(type: number, len: number): ArrayBuffer {
  const b = Buffer.alloc(8);
  b.writeUInt8(3, 0);
  b.writeUInt8(type, 1);
  b.writeUInt32LE(len, 4);
  return new Uint8Array(b).buffer;
}

function valueTable(events: [string, number][]): ArrayBuffer {
  const b = Buffer.concat(
    events.map(([u, v]) => {
      const d = Buffer.alloc(8);
      d.writeDoubleLE(v);
      return Buffer.concat([uuidBytes(u), d]);
    }),
  );
  return new Uint8Array(b).buffer;
}

/** Erfundener Miniserver: prüft Schlüsseltausch, Verschlüsselung und Passwort-Hash selbst */
function fakeMiniserver(opts: { hashAlg?: string } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const alg = opts.hashAlg ?? 'SHA256';
  const algNode = alg === 'SHA256' ? 'sha256' : 'sha1';
  let session: AesSession | null = null;
  const log: string[] = [];
  const tokens = new Set(['jwt-token']);
  const tokenOk = (hash: string | undefined) =>
    [...tokens].find((t) => createHmac(algNode, Buffer.from(KEY, 'hex')).update(t).digest('hex') === hash);

  const fetch = async (url: string | URL | Request) => {
    const u = String(url);
    log.push(`http ${u}`);
    if (u.endsWith('/jdev/cfg/apiKey')) {
      return Response.json({
        LL: {
          control: 'dev/cfg/apiKey',
          value: "{'snr': '50:4F:94:00:00:01', 'version':'15.3.1.2', 'httpsStatus':1, 'local':true}",
          Code: '200',
        },
      });
    }
    if (u.endsWith('/jdev/sys/getPublicKey')) {
      return Response.json({
        LL: {
          control: 'dev/sys/getPublicKey',
          value: `-----BEGIN CERTIFICATE-----${der}-----END CERTIFICATE-----`,
          Code: '200',
        },
      });
    }
    return new Response('nope', { status: 404 });
  };

  const socket: SocketLike & { url?: string } = {
    binaryType: 'blob',
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(raw) {
      log.push(raw);
      let cmd = raw;
      if (cmd.startsWith('jdev/sys/enc/')) {
        const plain = aesDecrypt(session!, decodeURIComponent(cmd.slice('jdev/sys/enc/'.length)));
        const m = /^salt\/[0-9a-f]+\/(.*)$/.exec(plain);
        if (!m) return reply('?', 400, null);
        cmd = m[1]!;
        log.push(`enc ${cmd}`);
      }
      setTimeout(() => handle(cmd), 0);
    },
    close() {
      setTimeout(() => socket.onclose?.({ code: 1000, reason: '' }), 0);
    },
  };

  function push(data: unknown) {
    socket.onmessage?.({ data });
  }

  function reply(control: string, code: number, value: unknown) {
    const text = JSON.stringify({ LL: { control, value, Code: String(code) } });
    push(header(0, Buffer.byteLength(text)));
    push(text);
  }

  function handle(cmd: string) {
    if (cmd.startsWith('jdev/sys/keyexchange/')) {
      const [k, iv] = privateDecrypt(
        { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(cmd.slice('jdev/sys/keyexchange/'.length), 'base64'),
      )
        .toString()
        .split(':') as [string, string];
      session = { key: Buffer.from(k, 'hex'), iv: Buffer.from(iv, 'hex') };
      return reply(cmd, 200, 'ok');
    }
    if (cmd.startsWith('jdev/sys/getkey2/'))
      return reply(cmd, 200, { key: KEY, salt: USER_SALT, hashAlg: alg });
    if (cmd === 'jdev/sys/getkey') return reply(cmd, 200, KEY);
    if (cmd.startsWith('jdev/sys/getjwt/')) {
      const [, , , hash, user] = cmd.split('/');
      const pwHash = createHash(algNode).update(`${PASSWORD}:${USER_SALT}`).digest('hex').toUpperCase();
      const expected = createHmac(algNode, Buffer.from(KEY, 'hex')).update(`${user}:${pwHash}`).digest('hex');
      if (hash !== expected) return reply(cmd, 401, null);
      return reply(cmd, 200, {
        token: 'jwt-token',
        validUntil: 600_000_000,
        tokenRights: 0x2 | 0x20,
        unsecurePass: false,
      });
    }
    if (cmd.startsWith('authwithtoken/')) {
      const [, hash] = cmd.split('/');
      if (!tokenOk(hash)) return reply(cmd, 401, null);
      return reply(cmd, 200, { validUntil: 600_000_000, tokenRights: 0x22, unsecurePass: false });
    }
    if (cmd.startsWith('jdev/sys/refreshjwt/')) {
      const old = tokenOk(cmd.split('/')[3]);
      if (!old) return reply(cmd, 401, null);
      tokens.delete(old);
      tokens.add('jwt-token-2');
      return reply(cmd, 200, { token: 'jwt-token-2', validUntil: 700_000_000, unsecurePass: false });
    }
    if (cmd.startsWith('jdev/sys/killtoken/')) {
      const old = tokenOk(cmd.split('/')[3]);
      if (old) tokens.delete(old);
      return reply(cmd, old ? 200 : 401, null);
    }
    if (cmd === 'data/LoxAPP3.json') {
      const text = JSON.stringify(STRUCTURE);
      push(header(0, text.length));
      return push(text);
    }
    if (cmd === 'jdev/sps/enablebinstatusupdate') {
      reply(cmd, 200, '1');
      const table = valueTable([
        [TEMP, 21.25],
        [WIN, 1],
      ]);
      push(header(2, table.byteLength));
      return push(table);
    }
    reply(cmd, 404, null);
  }

  return {
    log,
    tokens,
    fetch: fetch as typeof globalThis.fetch,
    createSocket: (url: string) => {
      socket.url = url;
      setTimeout(() => socket.onopen?.({}), 0);
      return socket;
    },
    socket,
  };
}

const base = {
  host: '192.0.2.10',
  user: 'dashboard',
  clientUuid: '01234567-89ab-cdef-0123456789abcdef',
  clientInfo: 'test',
};

describe('Loxone-Client gegen erfundenen Miniserver', () => {
  it('meldet sich an, liest Struktur und Werte, löscht den Token', async () => {
    const ms = fakeMiniserver();
    const lox = await connectLoxone({
      ...base,
      password: PASSWORD,
      fetch: ms.fetch,
      createSocket: ms.createSocket,
    });
    expect(ms.socket.url).toBe('ws://192.0.2.10/ws/rfc6455');
    expect(lox.info).toEqual({ version: '15.3.1.2', httpsStatus: 1, local: true });
    expect(lox.token).toMatchObject({ rights: 0x22, unsecurePass: false });

    const structure = await lox.structure();
    const values = new Map<string, number | string>();
    lox.onValues((ev) => ev.forEach((e) => values.set(e.uuid, e.value)));
    await lox.enableStatusUpdates();
    await new Promise((r) => setTimeout(r, 10));
    expect(values.get(TEMP)).toBe(21.25);

    await lox.killToken();
    expect(ms.tokens.has('jwt-token')).toBe(false);
    lox.close();
    await lox.closed;
    // Token nur verschlüsselt angefordert und gelöscht
    expect(ms.log.filter((l) => l.startsWith('enc ')).map((l) => l.split('/').slice(0, 3).join('/'))).toEqual(
      ['enc jdev/sys/getjwt', 'enc jdev/sys/killtoken'],
    );

    const md = probeMarkdown({ at: new Date(0), info: lox.info, token: lox.token, structure, values });
    expect(md).toContain('| Raumregler | IRoomControllerV2 | Klima | tempActual=21.25 |');
    expect(md).toContain('| Raumregler / Fenster | InfoOnlyDigital | Klima | active=1 |');
    expect(md).toContain('Rechte des Tokens: Web, Eigenes Passwort');
    expect(md).not.toContain('Mehr Rechte');
    expect(listControls(structure).map((c) => c.room)).toEqual(['Wohnzimmer', 'Wohnzimmer']);
    expect(JSON.stringify(stripPrivate(structure))).not.toMatch(/504F94000001|192\.0\.2\.10/);
  });

  it('meldet sich mit vorhandenem Token an und verlängert ihn', async () => {
    const ms = fakeMiniserver();
    const lox = await connectLoxone({
      ...base,
      password: 'egal',
      token: 'jwt-token',
      fetch: ms.fetch,
      createSocket: ms.createSocket,
    });
    expect(lox.reusedToken).toBe(true);
    expect(ms.log.some((l) => l.includes('getjwt'))).toBe(false);
    // Token nur als SHA256-HMAC und verschlüsselt, nie im Klartext
    expect(ms.log.filter((l) => /^enc authwithtoken\/[0-9a-f]{64}\/dashboard$/.test(l))).toHaveLength(1);
    expect(ms.log.join('\n')).not.toContain('jwt-token/');

    const before = lox.token.validUntil.getTime();
    const refreshed = await lox.refreshToken();
    expect(lox.jwt()).toBe('jwt-token-2');
    expect(refreshed.validUntil.getTime()).toBeGreaterThan(before);
    expect(refreshed.rights).toBe(0x22);
    expect(lox.lastMessageAt()).toBeGreaterThan(0);
    lox.close();
  });

  it('abgelaufener Token: Rückfall auf das Passwort', async () => {
    const ms = fakeMiniserver();
    const lox = await connectLoxone({
      ...base,
      password: PASSWORD,
      token: 'alter-token',
      fetch: ms.fetch,
      createSocket: ms.createSocket,
    });
    expect(lox.reusedToken).toBe(false);
    expect(lox.jwt()).toBe('jwt-token');
    lox.close();
  });

  it('SHA1-Miniserver (ältere Firmware) funktioniert ebenso', async () => {
    const ms = fakeMiniserver({ hashAlg: 'SHA1' });
    const lox = await connectLoxone({
      ...base,
      password: PASSWORD,
      fetch: ms.fetch,
      createSocket: ms.createSocket,
    });
    expect(lox.token.rights).toBe(0x22);
    lox.close();
  });

  it('falsches Passwort: klare Meldung, Verbindung zu', async () => {
    const ms = fakeMiniserver();
    const err = await connectLoxone({
      ...base,
      password: 'falsch',
      fetch: ms.fetch,
      createSocket: ms.createSocket,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoxoneError);
    expect((err as LoxoneError).message).toBe('Benutzer oder Passwort falsch (401)');
    // Passwort taucht in keinem Kommando auf
    expect(ms.log.join('\n')).not.toContain('falsch');
  });

  it('Miniserver nicht erreichbar', async () => {
    const err = await connectLoxone({
      ...base,
      password: PASSWORD,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('Miniserver nicht erreichbar (TypeError)');
  });

  it('Mehr Rechte als nötig werden gemeldet', () => {
    const md = probeMarkdown({
      at: new Date(0),
      info: { version: null, httpsStatus: null, local: null },
      token: { validUntil: new Date(0), rights: 0x1 | 0x2 | 0x8, unsecurePass: true },
      structure: STRUCTURE,
      values: new Map(),
    });
    expect(md).toContain('⚠ Mehr Rechte als zum Lesen nötig: Admin, Config');
    expect(md).toContain('Passwort für schwach');
  });
});
