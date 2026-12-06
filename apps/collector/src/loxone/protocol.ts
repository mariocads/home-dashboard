import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  type KeyObject,
  publicEncrypt,
  randomBytes,
  X509Certificate,
} from 'node:crypto';

/**
 * Bausteine des Loxone-Protokolls (Dokument „Communicating with the Miniserver“, V17).
 * Reine Funktionen ohne Netzwerk, damit sie mit erfundenen Daten testbar sind.
 */

/** Kennungen im zweiten Byte des Message-Headers */
export const LOX_MSG = {
  text: 0,
  file: 1,
  values: 2,
  texts: 3,
  daytimer: 4,
  outOfService: 5,
  keepalive: 6,
  weather: 7,
} as const;

export interface LoxHeader {
  type: number;
  /** Länge nur geschätzt; es folgt noch ein genauer Header */
  estimated: boolean;
  length: number;
}

/** 8-Byte-Header: 0x03, Kennung, Info-Flags, reserviert, Länge (uint32 LE). Sonst null. */
export function parseHeader(data: Uint8Array): LoxHeader | null {
  if (data.length !== 8 || data[0] !== 0x03) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { type: data[1]!, estimated: (data[2]! & 0x80) !== 0, length: view.getUint32(4, true) };
}

/** UUID im Format des Miniservers, z. B. "0f86a2fe-0378-3e08-ffff504f94000000" */
export function uuidAt(data: Uint8Array, offset: number): string {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
  let tail = '';
  for (let i = 8; i < 16; i++) tail += hex(data[offset + i]!, 2);
  return `${hex(view.getUint32(offset, true), 8)}-${hex(view.getUint16(offset + 4, true), 4)}-${hex(
    view.getUint16(offset + 6, true),
    4,
  )}-${tail}`;
}

export interface ValueEvent {
  uuid: string;
  value: number;
}

/** Wert-Ereignisse: je 16 Byte UUID und 8 Byte double (LE) */
export function parseValueEvents(data: Uint8Array): ValueEvent[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: ValueEvent[] = [];
  for (let o = 0; o + 24 <= data.length; o += 24) {
    out.push({ uuid: uuidAt(data, o), value: view.getFloat64(o + 16, true) });
  }
  return out;
}

export interface TextEvent {
  uuid: string;
  icon: string;
  text: string;
}

/** Text-Ereignisse: UUID, Icon-UUID, Länge (uint32 LE), Text, aufgefüllt auf ein Vielfaches von 4 */
export function parseTextEvents(data: Uint8Array): TextEvent[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder();
  const out: TextEvent[] = [];
  let o = 0;
  while (o + 36 <= data.length) {
    const len = view.getUint32(o + 32, true);
    const start = o + 36;
    if (start + len > data.length) break;
    out.push({
      uuid: uuidAt(data, o),
      icon: uuidAt(data, o + 16),
      text: decoder.decode(data.subarray(start, start + len)),
    });
    o = start + Math.ceil(len / 4) * 4;
  }
  return out;
}

export interface LoxResponse {
  control: string;
  value: unknown;
  code: number;
}

/** Antwort auf ein Kommando: {"LL": {"control": …, "value": …, "Code": "200"}} */
export function parseResponse(text: string): LoxResponse {
  const parsed = JSON.parse(text) as { LL?: Record<string, unknown> };
  const ll = parsed.LL;
  if (!ll || typeof ll !== 'object') throw new Error('Antwort ohne LL');
  const code = Number(ll.Code ?? ll.code);
  return { control: String(ll.control ?? ''), value: ll.value, code: Number.isFinite(code) ? code : 0 };
}

export interface MiniserverInfo {
  version: string | null;
  /** 1 = TLS möglich, 2 = Zertifikat abgelaufen, sonst kein TLS */
  httpsStatus: number | null;
  /** Hält der Miniserver die Verbindung für lokal (seit 12.1) */
  local: boolean | null;
}

/**
 * Wert von jdev/cfg/apiKey, ein JSON mit einfachen Anführungszeichen. Die Seriennummer (snr)
 * wird bewusst nicht übernommen.
 */
export function parseApiKey(value: unknown): MiniserverInfo {
  const raw =
    typeof value === 'string' ? (JSON.parse(value.replace(/'/g, '"')) as Record<string, unknown>) : {};
  return {
    version: typeof raw.version === 'string' ? raw.version : null,
    httpsStatus: typeof raw.httpsStatus === 'number' ? raw.httpsStatus : null,
    local: typeof raw.local === 'boolean' ? raw.local : null,
  };
}

/** Öffentlicher Schlüssel aus jdev/sys/getPublicKey. Der Miniserver beschriftet ihn als CERTIFICATE. */
export function parsePublicKey(value: string): KeyObject {
  const body = value.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Buffer.from(body, 'base64');
  try {
    return createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return new X509Certificate(der).publicKey;
  }
}

export type HashAlg = 'SHA1' | 'SHA256';

export function toHashAlg(value: unknown): HashAlg {
  return String(value).toUpperCase() === 'SHA256' ? 'SHA256' : 'SHA1';
}

/** {pwHash}: Hash von "{password}:{userSalt}", in Großbuchstaben */
export function passwordHash(password: string, userSalt: string, alg: HashAlg): string {
  return createHash(alg === 'SHA256' ? 'sha256' : 'sha1')
    .update(`${password}:${userSalt}`)
    .digest('hex')
    .toUpperCase();
}

/** HMAC mit dem hex-codierten Schlüssel aus getkey/getkey2, Ergebnis hex */
export function hmacHex(keyHex: string, text: string, alg: HashAlg): string {
  return createHmac(alg === 'SHA256' ? 'sha256' : 'sha1', Buffer.from(keyHex, 'hex'))
    .update(text)
    .digest('hex');
}

/** Hash für getjwt: HMAC über "{user}:{pwHash}" */
export function credentialHash(
  user: string,
  password: string,
  key: { key: string; salt: string; hashAlg: HashAlg },
): string {
  return hmacHex(key.key, `${user}:${passwordHash(password, key.salt, key.hashAlg)}`, key.hashAlg);
}

export interface AesSession {
  key: Buffer;
  iv: Buffer;
}

export function newAesSession(): AesSession {
  return { key: randomBytes(32), iv: randomBytes(16) };
}

/** Sitzungsschlüssel "{key}:{iv}" (hex) RSA-verschlüsselt (PKCS1), Base64 */
export function encryptSessionKey(publicKey: KeyObject, session: AesSession): string {
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(`${session.key.toString('hex')}:${session.iv.toString('hex')}`),
  ).toString('base64');
}

/** AES-256-CBC mit Null-Bytes aufgefüllt (ZeroBytePadding), Base64 */
export function aesEncrypt(session: AesSession, plaintext: string): string {
  const data = Buffer.from(`${plaintext}\0`);
  const padded = Buffer.alloc(Math.ceil(data.length / 16) * 16);
  data.copy(padded);
  const cipher = createCipheriv('aes-256-cbc', session.key, session.iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

/** Gegenstück zu aesEncrypt (für Tests und fenc-Antworten) */
export function aesDecrypt(session: AesSession, base64: string): string {
  const decipher = createDecipheriv('aes-256-cbc', session.key, session.iv);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(Buffer.from(base64, 'base64')), decipher.final()]);
  const end = plain.indexOf(0);
  return plain.subarray(0, end === -1 ? plain.length : end).toString();
}

/** Verschlüsseltes Kommando für den Websocket: jdev/sys/enc/{cipher} */
export function encryptCommand(session: AesSession, salt: string, cmd: string): string {
  return `jdev/sys/enc/${encodeURIComponent(aesEncrypt(session, `salt/${salt}/${cmd}`))}`;
}

/** Client-UUID im Format, das getjwt erwartet: 8-4-4-16 Hex-Zeichen */
export function randomClientUuid(): string {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16)}`;
}

/** Sekunden seit 1.1.2009 (UTC), wie in validUntil */
export function loxoneTime(seconds: number): Date {
  return new Date(Date.UTC(2009, 0, 1) + seconds * 1000);
}
