import { createHash, createHmac, generateKeyPairSync, constants, privateDecrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  aesDecrypt,
  aesEncrypt,
  credentialHash,
  encryptCommand,
  encryptSessionKey,
  loxoneTime,
  newAesSession,
  parseApiKey,
  parseHeader,
  parsePublicKey,
  parseResponse,
  parseTextEvents,
  parseValueEvents,
  randomClientUuid,
} from './protocol.ts';

// UUID "0f86a2fe-0378-3e08-ffff504f94000000" binär: Data1–3 little endian, Data4 Byte für Byte
const UUID_BYTES = [
  0xfe, 0xa2, 0x86, 0x0f, 0x78, 0x03, 0x08, 0x3e, 0xff, 0xff, 0x50, 0x4f, 0x94, 0x00, 0x00, 0x00,
];
const UUID = '0f86a2fe-0378-3e08-ffff504f94000000';

function f64(v: number): number[] {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return [...b];
}

function u32(v: number): number[] {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return [...b];
}

describe('Loxone-Protokoll', () => {
  it('Header: Kennung, Schätz-Flag und Länge', () => {
    expect(parseHeader(Uint8Array.from([3, 2, 0, 0, ...u32(48)]))).toEqual({
      type: 2,
      estimated: false,
      length: 48,
    });
    expect(parseHeader(Uint8Array.from([3, 0, 0x80, 0, ...u32(1000)]))).toMatchObject({ estimated: true });
    expect(parseHeader(Uint8Array.from([4, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(parseHeader(Uint8Array.from([3, 0, 0, 0]))).toBeNull();
  });

  it('Wert-Ereignisse: UUID und double', () => {
    const data = Uint8Array.from([
      ...UUID_BYTES,
      ...f64(21.5),
      ...UUID_BYTES.map((b, i) => (i === 0 ? 0 : b)),
      ...f64(-3),
    ]);
    expect(parseValueEvents(data)).toEqual([
      { uuid: UUID, value: 21.5 },
      { uuid: '0f86a200-0378-3e08-ffff504f94000000', value: -3 },
    ]);
  });

  it('Text-Ereignisse: Länge und Auffüllen auf 4 Byte', () => {
    const text = [...Buffer.from('Wärme')]; // 6 Byte → 2 Byte Auffüllung
    const data = Uint8Array.from([
      ...UUID_BYTES,
      ...new Array<number>(16).fill(0),
      ...u32(text.length),
      ...text,
      0,
      0,
      ...UUID_BYTES,
      ...new Array<number>(16).fill(0),
      ...u32(2),
      ...Buffer.from('ok'),
      0,
      0,
    ]);
    expect(parseTextEvents(data).map((e) => [e.uuid, e.text])).toEqual([
      [UUID, 'Wärme'],
      [UUID, 'ok'],
    ]);
  });

  it('Antworten mit Code oder code', () => {
    expect(parseResponse('{"LL":{"control":"x","value":"1","Code":"200"}}')).toEqual({
      control: 'x',
      value: '1',
      code: 200,
    });
    expect(parseResponse('{"LL":{"control":"x","value":{"a":1},"code":401}}').code).toBe(401);
  });

  it('apiKey ohne Seriennummer', () => {
    const info = parseApiKey(
      "{'snr': '50:4F:94:00:00:01', 'version':'15.3.1.2', 'httpsStatus':1, 'local':true}",
    );
    expect(info).toEqual({ version: '15.3.1.2', httpsStatus: 1, local: true });
    expect(JSON.stringify(info)).not.toContain('50:4F');
  });

  it('Passwort-Hash nach Doku: HMAC(key, "user:UPPER(SHA(pw:salt))")', () => {
    const key = Buffer.from('geheimer-schluessel').toString('hex');
    const pwHash = createHash('sha256').update('pw:salz').digest('hex').toUpperCase();
    const expected = createHmac('sha256', Buffer.from('geheimer-schluessel'))
      .update(`anna:${pwHash}`)
      .digest('hex');
    expect(credentialHash('anna', 'pw', { key, salt: 'salz', hashAlg: 'SHA256' })).toBe(expected);
  });

  it('Sitzungsschlüssel und verschlüsselte Kommandos', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    // Der Miniserver liefert den Schlüssel als "CERTIFICATE" ohne Zeilenumbrüche
    const der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const key = parsePublicKey(`-----BEGIN CERTIFICATE-----${der}-----END CERTIFICATE-----`);

    const session = newAesSession();
    const sk = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(encryptSessionKey(key, session), 'base64'),
    ).toString();
    expect(sk).toBe(`${session.key.toString('hex')}:${session.iv.toString('hex')}`);

    const cmd = encryptCommand(session, 'ab12', 'jdev/sys/getjwt/x/y');
    expect(cmd).toMatch(/^jdev\/sys\/enc\/[A-Za-z0-9%]+$/);
    const cipher = decodeURIComponent(cmd.slice('jdev/sys/enc/'.length));
    expect(Buffer.from(cipher, 'base64').length % 16).toBe(0);
    expect(aesDecrypt(session, cipher)).toBe('salt/ab12/jdev/sys/getjwt/x/y');
    expect(aesDecrypt(session, aesEncrypt(session, 'genau16zeichen!!'))).toBe('genau16zeichen!!');
  });

  it('Client-UUID und Loxone-Zeit', () => {
    expect(randomClientUuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/);
    expect(loxoneTime(86_400).toISOString()).toBe('2009-01-02T00:00:00.000Z');
  });
});
