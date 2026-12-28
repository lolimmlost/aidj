import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

/**
 * The NativeAudio bridge is spread over three files that no compiler checks
 * against each other:
 *   - src/lib/mobile/native-audio.ts          the TypeScript interface JS calls
 *   - mobile/ios-plugin/NativeAudioPlugin.m   the ObjC list Capacitor exposes
 *   - mobile/ios-plugin/NativeAudioPlugin.swift  the implementation
 *
 * A method missing from the .m file compiles fine and fails only on the phone
 * ("not implemented"); an event name typo just never fires. This test reads
 * the three sources and checks that they agree.
 */

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const ts = read('../native-audio.ts');
const objc = read('../../../../mobile/ios-plugin/NativeAudioPlugin.m');
const swift = read('../../../../mobile/ios-plugin/NativeAudioPlugin.swift');

const uniqueSorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
const all = (re: RegExp, src: string) => [...src.matchAll(re)].map((m) => m[1]);

/** The body of `export interface <name> { ... }`. */
function interfaceBody(name: string): string {
  const start = ts.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`${name} interface not found`);
  let depth = 0;
  for (let i = ts.indexOf('{', start); i < ts.length; i++) {
    if (ts[i] === '{') depth++;
    else if (ts[i] === '}' && --depth === 0) return ts.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name} interface`);
}
/** The quoted names in a field's union type: `field: 'a' | 'b';`. */
const union = (field: string, src: string) =>
  uniqueSorted(all(new RegExp(`\\b${field}\\??: ((?:'\\w+'\\s*\\|?\\s*)+)`, 'g'), src).flatMap((u) => all(/'(\w+)'/g, u)));

const iface = interfaceBody('NativeAudioPlugin');
const tsMethods = uniqueSorted(all(/^ {2}(\w+)\(/gm, iface)).filter((m) => m !== 'addListener');
const tsEvents = uniqueSorted(all(/eventName: '(\w+)'/g, iface));
const tsRemoteCommands = union('command', interfaceBody('NativeRemoteCommand'));
const tsQueueOps = union('op', interfaceBody('NativeQueueCommand'));
const tsListFields = uniqueSorted(all(/^ {2}(\w+)\??:/gm, interfaceBody('NativeList')));

const objcMethods = uniqueSorted(all(/CAP_PLUGIN_METHOD\((\w+),/g, objc));
const swiftMethods = uniqueSorted(all(/@objc func (\w+)\(_ call: CAPPluginCall\)/g, swift));
const swiftEvents = uniqueSorted(all(/notifyListeners\("(\w+)"/g, swift));
const swiftRemoteCommands = uniqueSorted([
  ...all(/emitRemote\("(\w+)"\)/g, swift),
  ...all(/"remoteCommand", data: \["command": "(\w+)"/g, swift),
  ...all(/askWebToPlay\(\["command": "(\w+)"/g, swift),
]);
const swiftQueueOps = uniqueSorted([
  ...all(/"op": "(\w+)"/g, swift),
  ...all(/"op": edit\.isUndo \? "(\w+)"/g, swift),
  ...all(/"op": edit\.isUndo \? "\w+" : "(\w+)"/g, swift),
]);
/** What getState puts in `queue` (listDict). */
const swiftListStart = swift.indexOf('var q: [String: Any] = [');
const swiftList = swift.slice(swiftListStart, swift.indexOf('return q\n', swiftListStart));
const swiftListFields = uniqueSorted([...all(/^\s+"(\w+)":/gm, swiftList), ...all(/q\["(\w+)"\]/g, swiftList)]);

describe('NativeAudio bridge contract (TS ↔ ObjC ↔ Swift)', () => {
  it('found the methods and events it checks', () => {
    expect(tsMethods).toContain('play');
    expect(tsEvents).toContain('trackChanged');
    expect(swiftRemoteCommands).toContain('pause');
    expect(tsRemoteCommands).toContain('takeover');
    expect(swiftQueueOps).toEqual(expect.arrayContaining(['drip', 'undo', 'redo', 'list']));
  });

  it('every TypeScript method is exposed in NativeAudioPlugin.m', () => {
    expect(objcMethods).toEqual(tsMethods);
  });

  it('every exposed method has an @objc Swift implementation', () => {
    expect(swiftMethods).toEqual(objcMethods);
  });

  it('every event Swift sends is typed in TypeScript, and every typed event is sent', () => {
    expect(swiftEvents).toEqual(tsEvents);
  });

  it('every remote command Swift sends is one TypeScript handles', () => {
    for (const c of swiftRemoteCommands) expect(tsRemoteCommands).toContain(c);
  });

  it('every queue edit Swift sends is one TypeScript knows, and the other way round', () => {
    expect(swiftQueueOps).toEqual(tsQueueOps);
  });

  it('the list Swift hands to a new page has the fields TypeScript reads', () => {
    expect(swiftListFields).toEqual(tsListFields);
  });
});

/**
 * The app loads its page again when the server can be reached again, and when a part of the page got lost on
 * a bad connection. What it asks the page for that is in mobile/ios-plugin/NativeReconnect.swift.
 */
describe('how the app sees its page', () => {
  const asked = /whatItIs = """\n([\s\S]*?)\n\s*"""/.exec(read('../../../../mobile/ios-plugin/NativeReconnect.swift'))?.[1];
  const look = (page: Document) => new Function('document', `return ${asked}`)(page);
  const page = (html: string) => new DOMParser().parseFromString(html, 'text/html');

  it('tells a proxy that says the server is down from ours', () => {
    expect(look(page('<!doctype html><h1>502 Bad gateway</h1>'))).toBe(0);
    expect(look(page('<!doctype html><script type="module" src="/assets/index.js"></script>'))).toBe(1);
  });

  it('sees that the web app runs, as src/client.tsx starts it', () => {
    const ours = page('<!doctype html><script type="module" src="/assets/index.js"></script>');
    const root = hydrateRoot(ours, createElement('html'), { onRecoverableError: () => {} });
    // React marks the document by itself. Should a new version stop that, this has to become a mark of our own:
    // without it the app takes the page for a broken one.
    expect(look(ours)).toBe(2);
    root.unmount();
  });
});
