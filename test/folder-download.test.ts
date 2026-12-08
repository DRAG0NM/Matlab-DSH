import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { MatlabError } from '../src/matlab/errors.js';
import {
  buildDownloadMenuError,
  downloadPath,
  isCompletedDownload,
  isDownloadMenuLabel,
  pickDownloadMenuItem,
} from '../src/matlab/download.js';

test('isDownloadMenuLabel：中文/英文/日文/韩文/俄文/德法西标签都算「下载」', () => {
  const labels = [
    '下载',
    'Download',
    '下載',
    'ダウンロード',
    '다운로드',
    'Скачать',
    'Herunterladen',
    'Télécharger',
    'Descargar',
  ];
  for (const label of labels) assert.equal(isDownloadMenuLabel(label), true, label);
});

test('isDownloadMenuLabel：大小写与首尾空白不敏感', () => {
  assert.equal(isDownloadMenuLabel(' download '), true);
  assert.equal(isDownloadMenuLabel('DOWNLOAD'), true);
  assert.equal(isDownloadMenuLabel('  下载  '), true);
  assert.equal(isDownloadMenuLabel('СКАЧАТЬ'), true);
  assert.equal(isDownloadMenuLabel('\tHerunterladen\n'), true);
});

test('isDownloadMenuLabel：打开/预览/删除/复制路径等非下载项返回 false', () => {
  for (const text of ['打开', '预览', '删除', '复制路径', 'Open', 'Preview', 'Delete', 'Copy path', '']) {
    assert.equal(isDownloadMenuLabel(text), false, text);
  }
});

test('isDownloadMenuLabel：可传入自定义标签表', () => {
  assert.equal(isDownloadMenuLabel('保存', ['保存']), true);
  assert.equal(isDownloadMenuLabel('保存'), false);
});

test('pickDownloadMenuItem：有标签命中时优先取命中项', () => {
  assert.equal(pickDownloadMenuItem([{ text: '打开' }, { text: '下载' }, { text: '删除' }]), 1);
  assert.equal(pickDownloadMenuItem([{ text: 'Open' }, { text: 'Download' }, { text: 'Delete' }]), 1);
  // 命中项不在最后，验证不是无脑取末项。
  assert.equal(pickDownloadMenuItem([{ text: 'Download' }, { text: '打开' }]), 0);
});

test('pickDownloadMenuItem：无标签命中时退回最后一个菜单项', () => {
  assert.equal(pickDownloadMenuItem([{ text: '打开' }, { text: '未知动作' }]), 1);
  assert.equal(pickDownloadMenuItem([{ text: '唯一项' }]), 0);
});

test('pickDownloadMenuItem：空菜单返回 -1', () => {
  assert.equal(pickDownloadMenuItem([]), -1);
});

test('isCompletedDownload：排除 Chrome 临时文件，正常文件判 true', () => {
  assert.equal(isCompletedDownload('data.mat'), true);
  assert.equal(isCompletedDownload('报告.pdf'), true);
  assert.equal(isCompletedDownload('data.mat.crdownload'), false);
  assert.equal(isCompletedDownload('data.mat.CRDOWNLOAD'), false);
  assert.equal(isCompletedDownload('data.mat.tmp'), false);
  assert.equal(isCompletedDownload('data.mat.TMP'), false);
});

test('downloadPath：与 path.join 一致，中文目录也不出现硬编码反斜杠拼接', () => {
  const outDir = 'D:/临时/中文目录';
  const name = '数据 结果.mat';
  assert.equal(downloadPath(outDir, name), join(outDir, name));
  // 直接拼接 `${outDir}\\${name}` 会得到混合分隔符，这里必须与 path.join 完全一致。
  assert.notEqual(downloadPath(outDir, name), `${outDir}\\${name}`);
  assert.ok(downloadPath(outDir, name).endsWith(name));
});

test('buildDownloadMenuError：给出 download-failed 与可行动 hint', () => {
  const error = buildDownloadMenuError('demo.m');
  assert.ok(error instanceof MatlabError);
  assert.equal(error.code, 'download-failed');
  assert.match(error.message, /下载/);
  assert.match(error.message, /demo\.m/);
  assert.match(error.hint ?? '', /漂移/);
  assert.match(error.hint ?? '', /§12/);
  assert.match(error.hint ?? '', /matlab_read_file/);
});

test('菜单项匹配不到时（pick 返回 -1）抛 download-failed', () => {
  const index = pickDownloadMenuItem([]);
  assert.equal(index, -1);
  assert.throws(
    () => {
      if (index < 0) throw buildDownloadMenuError('demo.m');
    },
    (error: unknown) => error instanceof MatlabError && error.code === 'download-failed',
  );
});
