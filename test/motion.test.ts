import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeReferenceMotion } from '../src/reference/motion.js';
import { run } from '../src/util.js';

test('reference motion profile detects directional movement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-motion-'));
  const source = join(root, 'slide.mp4');
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x101820:s=540x960:r=30:d=2.5',
    '-f',
    'lavfi',
    '-i',
    'color=c=white:s=180x180:r=30:d=2.5',
    '-filter_complex',
    "[0:v][1:v]overlay=x='80+120*t':y=380:eval=frame:shortest=1",
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    source,
  ]);
  const profiles = await analyzeReferenceMotion(source, join(root, 'work'), [
    { id: 'r1', t0: 0, t1: 2.5 },
  ]);
  const profile = profiles.get('r1');
  assert.ok(profile);
  assert.equal(profile.preset, 'slide-right');
  assert.equal(profile.direction, 'right');
  assert.ok(profile.magnitude > 0.015, JSON.stringify(profile));
  assert.equal(profile.transitionIn, 'cut');
  assert.equal(profile.transitionOut, 'cut');
});

test('reference motion profile separates fades from translation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openstudio-fade-'));
  const first = join(root, 'first.mp4');
  const second = join(root, 'second.mp4');
  const source = join(root, 'fade.mp4');
  await run('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x102030:s=540x960:r=30:d=2',
    '-vf', 'fade=t=out:st=1.4:d=0.6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', first,
  ]);
  await run('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0xd06020:s=540x960:r=30:d=2',
    '-vf', 'fade=t=in:st=0:d=0.6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', second,
  ]);
  const concat = join(root, 'concat.txt');
  await writeFile(concat, `file '${first}'\nfile '${second}'\n`);
  await run('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'concat', '-safe', '0',
    '-i', concat,
    '-c', 'copy', source,
  ]);
  const profiles = await analyzeReferenceMotion(source, join(root, 'work'), [
    { id: 'r1', t0: 0, t1: 2 },
    { id: 'r2', t0: 2, t1: 4 },
  ]);
  assert.equal(profiles.get('r1')?.transitionOut, 'fade');
  assert.equal(profiles.get('r2')?.transitionIn, 'fade');
  assert.equal(profiles.get('r2')?.direction, 'none');
  assert.equal(profiles.get('r2')?.preset, 'reveal');
});
