import assert from 'node:assert/strict';
import test from 'node:test';

import { MatlabError } from '../src/matlab/errors.js';
import { buildHighResExportCommand, captureFigures, captureLimitNote, figureFileName } from '../src/matlab/screenshot.js';
import type { ReadRemoteResult } from '../src/matlab/transfer.js';
import type { RunOptions } from '../src/matlab/run.js';

test('figureFileName：token 与序号进入文件名，避免覆盖', () => {
  assert.equal(figureFileName('ab12cd', 1), 'matlab_fig_ab12cd_1.png');
  assert.equal(figureFileName('ab12cd', 2), 'matlab_fig_ab12cd_2.png');
});

test('captureLimitNote：全部截到时不产生提示', () => {
  assert.equal(captureLimitNote(2, 2), '');
  assert.equal(captureLimitNote(1, 1), '');
});

test('captureLimitNote：只截一部分时说明总数与建议', () => {
  const note = captureLimitNote(6, 4);
  assert.match(note, /共有 6 个图窗/);
  assert.match(note, /只截取 4 张/);
  assert.match(note, /figure/);
});

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function assertNoLeadingUnderscore(source: string): void {
  let code = '';
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "'") {
      index += 1;
      while (index < source.length) {
        if (source[index] === "'" && source[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (source[index] === "'") break;
        index += 1;
      }
      code += ' ';
    } else {
      code += source[index];
    }
  }
  assert.doesNotMatch(code, /(?:^|[^A-Za-z0-9_])_[A-Za-z0-9_]*/m);
}

test('highRes MATLAB export command clamps dpi and uses legal ASCII MATLAB identifiers', () => {
  const command = buildHighResExportCommand('tok123', 2, 999);
  assert.match(command, /^[\x20-\x7e]+$/);
  assert.match(command, /Resolution', 600/);
  assert.match(command, /findobj\(0, 'Type', 'figure'\)/);
  assert.match(command, /sort\(\[dshv_figures_tok123.Number\]\)/);
  assert.match(command, /exportgraphics\(dshv_targets_tok123\(dshv_index_tok123\), dshv_stage_png_tok123/);
  assert.match(command, /print\(dshv_targets_tok123\(dshv_index_tok123\), dshv_stage_png_tok123/);
  assert.match(command, /dshv_export_failed_tok123 = ~copyfile\(dshv_stage_png_tok123, dshv_png_tok123, 'f'\); catch, dshv_export_failed_tok123 = true/);
  assert.match(command, /delete\(dshv_stage_png_tok123\).*~isfile\(dshv_png_tok123\)/);
  assertNoLeadingUnderscore(command);
});

test('captureFigures highRes：导出、回读 PNG、解析尺寸并删除远端临时图', async () => {
  const calls: RunOptions[] = [];
  let remotePath = '';
  let expectedRemotePath = '';
  let stageRemotePath = '';
  const image = png(1600, 1200);
  const captured = await captureFigures({ highRes: true, dpi: 300, figure: 2 }, {
    runRemote: async (options) => {
      calls.push(options);
      if (options.value?.startsWith('try, if isfile(')) return { kind: 'raw-ok', output: '' };
      const token = /dsh_highres_stage_([A-Za-z0-9]+)_/.exec(options.value ?? '')?.[1];
      assert.ok(token);
      expectedRemotePath = `/MATLAB Drive/dsh_highres_${token}_1.png`;
      stageRemotePath = `/MATLAB Drive/dsh_highres_stage_${token}_1.png`;
      return {
        kind: 'raw-ok' as const,
        output: '<<<DSH:HIGHRES:5:1>>>',
      };
    },
    readRemoteFile: async (options) => {
      remotePath = options.remotePath;
      return { data: image, attempts: 1, savedPath: 'C:/screenshots/highres.png' } satisfies ReadRemoteResult;
    },
  });
  assert.equal(captured.total, 5);
  assert.equal(captured.figures[0].width, 1600);
  assert.equal(captured.figures[0].height, 1200);
  assert.equal(remotePath, expectedRemotePath);
  assert.match(calls[0].value ?? '', /Resolution', 300/);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].value?.includes(`delete('${expectedRemotePath}')`));
  assert.ok(calls[1].value?.includes(`delete('${stageRemotePath}')`));
});

test('captureFigures highRes：no-figures marker is reported', async () => {
  await assert.rejects(
    () => captureFigures({ highRes: true }, {
      runRemote: async () => ({ kind: 'raw-ok', output: '<<<DSH:HIGHRES:NO_FIGURE>>>' }),
    }),
    (error: unknown) => error instanceof MatlabError && error.code === 'no-figures',
  );
});

test('captureFigures highRes：export failure is not downgraded to a canvas screenshot', async () => {
  const calls: RunOptions[] = [];
  await assert.rejects(
    () => captureFigures({ highRes: true }, {
      runRemote: async (options) => {
        calls.push(options);
        return { kind: 'raw-ok', output: '<<<DSH:HIGHRES:EXPORT_FAILED>>>' };
      },
    }),
    (error: unknown) => error instanceof MatlabError && error.code === 'screenshot-failed',
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].value?.match(/delete\(/g)?.length, 8);
  assert.equal(calls[1].value?.match(/delete\('\/MATLAB Drive\/dsh_highres_stage_/g)?.length, 4);
});
