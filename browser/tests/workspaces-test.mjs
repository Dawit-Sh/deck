#!/usr/bin/env node
// Exactly one workspace is on screen, whatever brought it there: made, switched to, a tab of
// it picked, or the browser started again.
//
//   node browser/tests/workspaces-test.mjs [--exe <chrome.exe>] [--profile <folder>] [--port <number>]
//                                          [--out <folder for the report>] [--keep-open]
//
// The first-run test makes and switches workspaces once among everything else. This one is
// only about which windows are on screen: on Linux the word that a window became active comes
// early, late or not at all, and a parked workspace once came back in front after a restart.
// Its pages are data: addresses and Deck's own, so it needs no server. About a minute.

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, Report, arg, sleep, two, until } from './mast-test-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const now = new Date();
const DAY = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
const STAMP = `${DAY}-${two(now.getHours())}${two(now.getMinutes())}`;
const EXE = arg('exe', 'C:\\src\\chromium\\src\\out\\Mast\\chrome.exe');
const PROFILE = arg('profile', `C:\\src\\profiles\\workspaces-${STAMP}`);
const PORT = Number(arg('port', '9345'));
const OUT = arg('out', process.env.DECK_TEST_OUT || 'C:\\src\\test-reports');
const KEEP_OPEN = process.argv.includes('--keep-open');
const SPACES = 'chrome://deck/spaces';
const page = (name) => `data:text/html,<title>${name}</title><h1>${name}`;

// What the X in a window's corner does, asked from outside: the window with this title closes.
function closeWindow(title) {
  if (process.platform !== 'win32') return spawnSync('wmctrl', ['-F', '-c', title], { encoding: 'utf8' }).status === 0;
  const script = `Add-Type -Namespace T -Name W -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'
$h = [T.W]::FindWindow([NullString]::Value, '${title}')
if ($h -eq [IntPtr]::Zero) { exit 1 }
[void][T.W]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)`;
  return spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 30000 }).status === 0;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(PROFILE, { recursive: true });
  const r = new Report();
  const check = (name, ok, detail) => r.check(name, ok, detail);
  const b = new Browser({ exe: EXE, profile: PROFILE, port: PORT, logPrefix: path.join(OUT, `${STAMP}-workspaces`) });

  let shots = 0;
  // The windows on screen, and the pages that say they can be seen.
  const look = async () => {
    const windows = b.shot(HERE, path.join(OUT, `${STAMP}-workspaces-${++shots}`)).length;
    // A tab that hasn't been looked at since the start waits unloaded and never answers.
    const seen = (await Promise.all((await b.pages()).map((p) =>
      b.evaluate(p.targetId, 'document.visibilityState', { timeout: 2500 }).catch(() => 'waiting')
          .then((v) => (v === 'visible' ? p.title || p.url : null))))).filter(Boolean);
    return { windows, seen };
  };
  // `name` is the page that should be the only one in sight.
  const only = async (what, name) => {
    const s = await look();
    check(what, s.windows === 1 && s.seen.length === 1 && s.seen[0] === name,
        `${s.windows} window(s) on screen, showing ${s.seen.join(' and ') || 'nothing'}`);
  };
  const tabOf = async (name) => {
    const found = await until(`the tab "${name}"`, async () => (await b.pages()).find((p) => p.url === page(name) || p.title === name), 20000);
    return found.targetId;
  };
  const go = async (name) => b.send('Target.activateTarget', { targetId: await tabOf(name) });
  const state = (tab, message, args = []) => b.evaluate(tab, `new Promise((resolve, reject) => {
    const old = window.mastSpaces;
    const timer = setTimeout(() => { window.mastSpaces = old; reject(new Error('no answer to ${message}')); }, 12000);
    window.mastSpaces = (s) => { clearTimeout(timer); window.mastSpaces = old; try { old(s); } catch (e) {} resolve(s); };
    chrome.send(${JSON.stringify(message)}, ${JSON.stringify(args)});
  })`);

  await r.part('Start', async () => {
    await b.launch();
    check('the browser starts and answers', true, b.version.Browser);
  });

  await r.part('Two workspaces', async () => {
    const spaces = await b.open(SPACES);
    await until('the spaces page', async () => (await b.evaluate(spaces, 'typeof window.mastSpaces')) === 'function', 15000);
    await state(spaces, 'workspaceNew', ['Home']);
    await b.open(page('home one'));
    await b.open(page('home two'));
    const made = await state(spaces, 'workspaceNew', ['Reading']);
    await sleep(1500);
    check('both are there', ['Home', 'Reading'].every((n) => made.workspaces.some((w) => w.name === n)), made.workspaces.map((w) => w.name).join(', '));
    await b.open(page('reading one'));
    await sleep(700);
    await only('the one just made is alone on screen', 'reading one');
    await b.evaluate(spaces, `chrome.send('workspaceSwitch', [${JSON.stringify(made.workspaces.find((w) => w.name === 'Home').id)}])`);
    await sleep(1500);
    await only('switched back: the first is alone on screen', 'home two');
  });

  const restart = async (name, front, other, last) => r.part(name, async () => {
    await b.close();
    await b.launch(['--restore-last-session']);
    await tabOf(front);
    await sleep(3000);
    await only('the workspace that was in front is, and alone', front);
    await go(other);
    await sleep(1200);
    await only('a tab of the other one picked: that one, alone', other);
    await go(front);
    await sleep(1200);
    await only('and back', front);
    // Faster than windows come and go.
    for (const next of [other, front, other, front, last]) {
      await go(next);
      await sleep(60);
    }
    await sleep(1800);
    await only('back and forth in a hurry: the last one asked for, alone', last);
  });
  if (!r.failed.some((f) => f.name === 'ran to the end')) {
    await restart('Started again', 'home two', 'reading one', 'reading one');
    await restart('Started again, the other one in front', 'reading one', 'home one', 'home one');
  }

  // Its window closed while an ordinary one is open: parked, and its tabs can still be picked.
  await r.part('Closed beside another window', async () => {
    const plain = (await b.send('Target.createTarget', { url: page('plain'), newWindow: true })).targetId;
    await sleep(1500);
    const both = await look();
    check('an ordinary window opens beside it', both.windows === 2, `${both.windows} window(s) on screen, showing ${both.seen.join(' and ')}`);
    check('its window is asked to close', closeWindow('home one - Deck'));
    await sleep(1200);
    await only('only the ordinary one is left', 'plain');
    await go('home two');
    await sleep(1200);
    const s = await look();
    check('one of its tabs picked: it is back', s.windows === 2 && s.seen.includes('home two'),
        `${s.windows} window(s) on screen, showing ${s.seen.join(' and ') || 'nothing'}`);
    await b.closeTab(plain);
    await sleep(700);
  });

  r.section = 'End';
  if (!KEEP_OPEN) {
    try { await b.close(); } catch (e) { r.note(`closing: ${e.message}`); }
    check('nothing crashed, closing included', b.crashFiles().length === 0, b.crashFiles().join(', ') || 'no crash files');
  }
  r.write(path.join(OUT, `${STAMP}-workspaces-test.md`), `Workspaces test, ${DAY} ${two(now.getHours())}:${two(now.getMinutes())}`, [
    `- Browser: \`${EXE}\` (${b.version ? b.version.Browser : 'did not start'})`,
    `- Test profile: \`${PROFILE}\``,
  ]);
  return r.failed.length ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => {
  console.error(e);
  process.exit(3);
});
