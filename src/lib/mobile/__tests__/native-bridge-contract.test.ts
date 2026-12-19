import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

/** The body of `export interface NativeAudioPlugin { ... }`. */
function pluginInterface(): string {
  const start = ts.indexOf('export interface NativeAudioPlugin {');
  if (start < 0) throw new Error('NativeAudioPlugin interface not found');
  let depth = 0;
  for (let i = ts.indexOf('{', start); i < ts.length; i++) {
    if (ts[i] === '{') depth++;
    else if (ts[i] === '}' && --depth === 0) return ts.slice(start, i + 1);
  }
  throw new Error('unterminated NativeAudioPlugin interface');
}

const iface = pluginInterface();
const tsMethods = uniqueSorted(all(/^ {2}(\w+)\(/gm, iface)).filter((m) => m !== 'addListener');
const tsEvents = uniqueSorted(all(/eventName: '(\w+)'/g, iface));
const tsRemoteCommands = uniqueSorted(
  all(/command: ((?:'\w+'\s*\|?\s*)+)/g, iface).flatMap((u) => all(/'(\w+)'/g, u)),
);

const objcMethods = uniqueSorted(all(/CAP_PLUGIN_METHOD\((\w+),/g, objc));
const swiftMethods = uniqueSorted(all(/@objc func (\w+)\(_ call: CAPPluginCall\)/g, swift));
const swiftEvents = uniqueSorted(all(/notifyListeners\("(\w+)"/g, swift));
const swiftRemoteCommands = uniqueSorted([
  ...all(/emitRemote\("(\w+)"\)/g, swift),
  ...all(/"remoteCommand", data: \["command": "(\w+)"/g, swift),
]);

describe('NativeAudio bridge contract (TS ↔ ObjC ↔ Swift)', () => {
  it('found the methods and events it checks', () => {
    expect(tsMethods).toContain('play');
    expect(tsEvents).toContain('trackChanged');
    expect(swiftRemoteCommands).toContain('pause');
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
});
