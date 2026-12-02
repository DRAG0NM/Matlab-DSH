#!/usr/bin/env node
// 在 MATLAB Online 的 Files 面板里双击进入一个文件夹，然后报告目标文件是否可见。
//   node enter-folder.js <folder> [file]

import { enterFolder } from '../matlab/folder.js';

const FOLDER = process.argv[2];
const FILE = process.argv[3] || null;

console.log(JSON.stringify(await enterFolder({ folder: FOLDER, file: FILE })));
