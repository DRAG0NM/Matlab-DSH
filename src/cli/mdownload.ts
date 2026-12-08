#!/usr/bin/env node
// 从 MATLAB Online 的 Files 面板下载一个文件到本地（右键 → 下载）。
//
//   node mdownload.js <远端文件名> [本地目录]
//
// 实现要点见 ../matlab/download.ts。

import { homedir } from 'node:os';
import { join } from 'node:path';

import { downloadRemoteFile } from '../matlab/download.js';

const NAME = process.argv[2];
// 默认目录与原型阶段一致（Windows 下即 %USERPROFILE%\.dsh\...），改用 path.join 跨平台。
const OUT = process.argv[3] || join(homedir(), '.dsh', 'browser-lab', 'downloads');

if (!NAME) {
  console.error('usage: node mdownload.js <remote-file-name> [local-dir]');
  process.exit(2);
}

const result = await downloadRemoteFile({
  name: NAME,
  outDir: OUT,
  port: Number(process.env.CDP_PORT || 9222),
  match: process.env.CDP_MATCH || 'matlab.mathworks.com',
  frame: process.env.MATLAB_FRAME || 'matlab-1b',
});
console.log(JSON.stringify(result));
