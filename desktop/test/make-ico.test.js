// 윈도우 아이콘(.ico) — 빌드할 때 SHISA_ICON 으로 준 PNG 로 만들기(windows/make-ico.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodePNG, decodePNG } from '../src/png.js';
import { makeIco } from '../../windows/make-ico.mjs';

const MAKE_ICO = fileURLToPath(new URL('../../windows/make-ico.mjs', import.meta.url));
const SIZES = [16, 24, 32, 48, 64, 128, 256];

// ICO 머리 → [{ w, h, data }]
function readICO(buf) {
  assert.equal(buf.readUInt16LE(2), 1);
  return Array.from({ length: buf.readUInt16LE(4) }, (_, k) => {
    const e = 6 + 16 * k;
    const len = buf.readUInt32LE(e + 8), off = buf.readUInt32LE(e + 12);
    return { w: buf[e] || 256, h: buf[e + 1] || 256, data: buf.subarray(off, off + len) };
  });
}

// w×h 빨간 불투명 PNG
function redPNG(file, w, h) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set([255, 0, 0, 255], i * 4);
  fs.writeFileSync(file, encodePNG(w, h, rgba));
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'make-ico-'));

test('makeIco: SHISA_ICON PNG 로 모든 크기를 담고, 정사각형이 아니면 가운데에 투명 여백', () => {
  const dir = tmp();
  const png = path.join(dir, 'icon.png');
  redPNG(png, 40, 20); // 작은 가로 그림 → 키우기·줄이기 둘 다
  const out = makeIco(path.join(dir, 'out', 'Shisa.ico'), { icon: png });
  const items = readICO(fs.readFileSync(out));
  assert.deepEqual(items.map((i) => [i.w, i.h]), SIZES.map((n) => [n, n]));
  // 256 은 PNG: 가운데 줄은 빨강(배경 없이 꽉 차게), 위아래 여백은 투명
  const big = decodePNG(items.at(-1).data);
  const px = (x, y) => [...big.rgba.subarray((y * big.w + x) * 4, (y * big.w + x) * 4 + 4)];
  assert.deepEqual(px(128, 128), [255, 0, 0, 255]);
  assert.deepEqual(px(0, 128), [255, 0, 0, 255]);
  assert.equal(px(128, 5)[3], 0);
  assert.equal(px(128, 250)[3], 0);
  // 작은 크기는 BMP(BITMAPINFOHEADER, 높이 두 배)
  const dib = items[0].data;
  assert.equal(dib.readUInt32LE(0), 40);
  assert.equal(dib.readInt32LE(4), 16);
  assert.equal(dib.readInt32LE(8), 32);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('make-ico.mjs: SHISA_ICON 환경 변수 · --icon= 인자로 그림을 받고, 없거나 PNG 가 아니면 멈춘다', () => {
  const dir = tmp();
  const png = path.join(dir, 'icon.png');
  redPNG(png, 300, 300);
  const run = (argv, env = {}) => execFileSync(process.execPath, [MAKE_ICO, ...argv], { env: { ...process.env, SHISA_ICON: '', ...env }, stdio: 'pipe' });
  const viaEnv = path.join(dir, 'env.ico');
  run([viaEnv], { SHISA_ICON: png });
  const viaArg = path.join(dir, 'arg.ico');
  run([viaArg, `--icon=${png}`]);
  assert.ok(fs.readFileSync(viaEnv).equals(fs.readFileSync(viaArg)));
  assert.deepEqual(readICO(fs.readFileSync(viaEnv)).map((i) => i.w), SIZES);
  assert.throws(() => makeIco(path.join(dir, 'x.ico'), { icon: path.join(dir, 'none.png') }), /파일이 없어요/);
  const notPng = path.join(dir, 'fake.png');
  fs.writeFileSync(notPng, 'not a png');
  assert.throws(() => makeIco(path.join(dir, 'x.ico'), { icon: notPng }), /PNG 가 아니에요/);
  assert.throws(() => run([path.join(dir, 'y.ico'), `--icon=${notPng}`]));
  assert.ok(!fs.existsSync(path.join(dir, 'x.ico')));
  fs.rmSync(dir, { recursive: true, force: true });
});
