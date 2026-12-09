#!/usr/bin/env node
// 假引擎：模拟 MATLAB `-batch "<expr>"` / Octave `--eval "<expr>"` 的进程行为。
//
// 集成测试用它验证 runLocal 的进程管理、UTF-8 日志通道、图窗导出与超时强杀，
// 不需要本机安装 MATLAB/Octave。行为由 DSH_FAKE_* 环境变量控制：
//   DSH_FAKE_OUTPUT   写入 artifacts/output.log 的正文（UTF-8，可含中文）
//   DSH_FAKE_EXIT     退出码（默认 0）
//   DSH_FAKE_SLEEP    启动后先睡多少毫秒（用于超时/取消用例）
//   DSH_FAKE_STDERR   写到 stderr 的文本
//   DSH_FAKE_NO_LOG   为 1 时不写 output.log（用于「无输出 + 非零退出」）
//   DSH_FAKE_FIGURES  要生成的 PNG 数量（默认 0）
//   DSH_FAKE_WIDTH    PNG 宽（默认 64）
//   DSH_FAKE_HEIGHT   PNG 高（默认 32）
//   DSH_FAKE_CHECK_FILE  相对 runDir 的文件名；存在时把内容写进正文
//   DSH_FAKE_WRITE_FILE  形如 'name:content'，把 content 写到 runDir 下的相对文件
//                        name（父目录不存在时自动创建），模拟脚本用相对路径写出产物
//   DSH_FAKE_PIDFILE  启动后把 pid 写进该文件（测试用来确认强杀生效）
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';

const args = process.argv.slice(2);
let expression = '';
if (args[0] === '-batch') expression = args[1] ?? '';
else if (args[0] === '--eval') expression = args[1] ?? '';
else if (args.includes('--eval')) expression = args[args.indexOf('--eval') + 1] ?? '';

const driver = /dsh_local_driver_([A-Za-z0-9]+)\(\s*'([^']*)'\s*,\s*'([^']*)'\s*\)/.exec(expression);
const artifactDir = driver ? driver[2] : '';
const runDir = driver ? driver[3] : '';
const driverPath = driver ? join(process.cwd(), `dsh_local_driver_${driver[1]}.m`) : '';
const driverSource = driverPath && existsSync(driverPath) ? readFileSync(driverPath, 'utf8') : '';
const userScriptPath = join(process.cwd(), 'main.m');
const userScriptSource = existsSync(userScriptPath) ? readFileSync(userScriptPath, 'utf8') : '';
const snapshotPath = /load\('([^']+)'\)/.exec(driverSource)?.[1] ?? '';
const snapshotSave = /dsh_local_save_workspace\('([^']+)'\s*,\s*'([^']+)'\)/.exec(driverSource);
const nextSnapshotPath = snapshotSave?.[1] ?? '';
const snapshotNotesPath = snapshotSave?.[2] ?? '';
const checkResultPath = /dshv_result_fid = fopen\('([^']+dsh_check_result_[^']+\.json)'/.exec(userScriptSource)?.[1]?.replace(/''/g, "'") ?? '';

if (process.env.DSH_FAKE_PIDFILE) {
  writeFileSync(process.env.DSH_FAKE_PIDFILE, String(process.pid), 'utf8');
}

const sleepMs = Number(process.env.DSH_FAKE_SLEEP ?? '0');
if (Number.isFinite(sleepMs) && sleepMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, sleepMs));
}

if (process.env.DSH_FAKE_STDERR) process.stderr.write(process.env.DSH_FAKE_STDERR);

if (!artifactDir) {
  process.stderr.write('fake-engine: 没能从表达式里解析出 artifactDir\n');
  process.exit(2);
}
mkdirSync(artifactDir, { recursive: true });

// 模拟脚本用相对路径把产物写到 runDir：'out.csv:内容'，父目录不存在时创建。
if (process.env.DSH_FAKE_WRITE_FILE) {
  const spec = process.env.DSH_FAKE_WRITE_FILE;
  const separator = spec.indexOf(':');
  const relative = separator > 0 ? spec.slice(0, separator) : '';
  if (relative && runDir) {
    const target = join(runDir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, spec.slice(separator + 1), 'utf8');
  } else {
    process.stderr.write(`fake-engine: DSH_FAKE_WRITE_FILE 需要 '相对文件名:内容' 且有 runDir：${spec}\n`);
  }
}

let output = process.env.DSH_FAKE_OUTPUT ?? 'ans = 42\n中文输出 ✓\n';
if (process.env.DSH_FAKE_EXPECT_SNAPSHOT === '1' && snapshotPath && existsSync(snapshotPath)) {
  output += `SNAPSHOT=${readFileSync(snapshotPath, 'utf8')}\n`;
}
if (process.env.DSH_FAKE_CHECK_FILE) {
  const target = join(runDir, process.env.DSH_FAKE_CHECK_FILE);
  output += existsSync(target) ? `CHECK=${readFileSync(target, 'utf8').trim()}\n` : 'CHECK=missing\n';
}
if (runDir) {
  output += existsSync(join(runDir, 'main.m')) || existsSync(join(runDir, 'demo.m')) ? 'MAIN=1\n' : 'MAIN=0\n';
}

if (process.env.DSH_FAKE_NO_LOG !== '1') {
  writeFileSync(join(artifactDir, 'output.log'), output, 'utf8');
}

if (process.env.DSH_FAKE_SNAPSHOT_CONTENT && nextSnapshotPath && snapshotNotesPath) {
  writeFileSync(nextSnapshotPath, process.env.DSH_FAKE_SNAPSHOT_CONTENT, 'utf8');
  writeFileSync(snapshotNotesPath, 'DSH_WORKSPACE_SAVED\n', 'utf8');
} else if (process.env.DSH_FAKE_SNAPSHOT_NOTE && snapshotNotesPath) {
  writeFileSync(snapshotNotesPath, `${process.env.DSH_FAKE_SNAPSHOT_NOTE}\nDSH_WORKSPACE_EMPTY\n`, 'utf8');
  writeFileSync(nextSnapshotPath, 'EMPTY MAT SNAPSHOT', 'utf8');
}

if (process.env.DSH_FAKE_CHECK_PAYLOAD && checkResultPath) {
  writeFileSync(checkResultPath, process.env.DSH_FAKE_CHECK_PAYLOAD, 'utf8');
}
if (process.env.DSH_FAKE_WORKSPACE_PAYLOAD && userScriptSource.includes('dsh_workspace_result.json')) {
  writeFileSync(join(process.cwd(), 'dsh_workspace_result.json'), process.env.DSH_FAKE_WORKSPACE_PAYLOAD, 'utf8');
}

const figureCount = Number(process.env.DSH_FAKE_FIGURES ?? '0');
const width = Number(process.env.DSH_FAKE_WIDTH ?? '64');
const height = Number(process.env.DSH_FAKE_HEIGHT ?? '32');

// ---- 最小合法 PNG（RGB，无压缩滤镜），让宽度/高度可被真实解析 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makePng(pixelWidth, pixelHeight) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(pixelWidth, 0);
  header.writeUInt32BE(pixelHeight, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // color type: truecolor
  const row = Buffer.alloc(1 + pixelWidth * 3);
  const raw = Buffer.concat(Array.from({ length: pixelHeight }, () => row));
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (Number.isFinite(figureCount) && figureCount > 0) {
  const png = makePng(width, height);
  for (let index = 1; index <= figureCount; index += 1) {
    writeFileSync(join(artifactDir, `fig_${index}.png`), png);
  }
}

process.exit(Number(process.env.DSH_FAKE_EXIT ?? '0'));
