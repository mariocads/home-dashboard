/**
 * Erkundung des Loxone Miniservers: meldet sich einmal an, liest die Strukturdatei und die
 * aktuellen Werte und schreibt eine Übersicht nach prep/loxone/ (nur lokal, nie ins Repo).
 *
 *   node apps/collector/src/loxone/probe.ts --host <IP des Miniservers> --user dashboard
 *
 * Das Passwort wird verdeckt abgefragt (oder aus LOXONE_PASS gelesen) und nirgends gespeichert.
 * Der Token hat nur Web-Berechtigung und wird am Ende beim Miniserver wieder gelöscht.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectLoxone } from './client.ts';
import { randomClientUuid } from './protocol.ts';
import { listControls, probeMarkdown, stripPrivate } from './structure.ts';

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error('Kein Terminal: Passwort über die Umgebungsvariable LOXONE_PASS übergeben'));
      return;
    }
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let pw = '';
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          done();
          resolve(pw);
          return;
        }
        if (ch === '\u0003') {
          done();
          reject(new Error('Abgebrochen'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') pw = pw.slice(0, -1);
        else pw += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      host: { type: 'string' },
      user: { type: 'string' },
      wait: { type: 'string', default: '10' },
    },
  });
  const host = args.host ?? process.env.LOXONE_HOST;
  const user = args.user ?? process.env.LOXONE_USER ?? 'dashboard';
  if (!host) throw new Error('Adresse fehlt: --host <IP des Miniservers>');
  const password = process.env.LOXONE_PASS ?? (await askHidden(`Passwort für ${user}: `));

  console.log(`→ Verbinde mit ${host} als ${user}`);
  const lox = await connectLoxone({
    host,
    user,
    password,
    clientUuid: randomClientUuid(),
    clientInfo: 'home-dashboard Erkundung',
    permission: 2,
  });
  console.log(
    `  Firmware ${lox.info.version ?? '?'}, TLS ${lox.info.httpsStatus === 1 ? 'möglich' : 'nicht verfügbar'}`,
  );

  const structure = await lox.structure();
  console.log(`  Strukturdatei: ${listControls(structure).length} Bausteine`);

  const values = new Map<string, number | string>();
  let lastEvent = Date.now();
  lox.onValues((events) => {
    lastEvent = Date.now();
    for (const e of events) values.set(e.uuid, e.value);
  });
  lox.onTexts((events) => {
    lastEvent = Date.now();
    for (const e of events) values.set(e.uuid, e.text);
  });
  await lox.enableStatusUpdates();
  lastEvent = Math.max(lastEvent, Date.now());

  // Warten, bis die ersten Ereignis-Tabellen durch sind (2 s Ruhe), höchstens --wait Sekunden
  const deadline = Date.now() + Number(args.wait) * 1000;
  while (Date.now() < deadline && Date.now() - lastEvent < 2000) {
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`  ${values.size} Werte empfangen`);

  await lox.killToken();
  lox.close();

  const dir = fileURLToPath(new URL('../../../../prep/loxone/', import.meta.url));
  await mkdir(dir, { recursive: true });
  const at = new Date();
  await writeFile(`${dir}struktur.json`, `${JSON.stringify(stripPrivate(structure), null, 2)}\n`);
  await writeFile(
    `${dir}uebersicht.md`,
    probeMarkdown({ at, info: lox.info, token: lox.token, structure, values }),
  );
  console.log(`✔ Übersicht: ${dir}uebersicht.md`);
  console.log(`  Strukturdatei (ohne Seriennummer und Adressen): ${dir}struktur.json`);
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(`✖ ${(e as Error).message}`);
    process.exit(1);
  },
);
