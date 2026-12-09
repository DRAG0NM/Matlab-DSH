import { MatlabError } from './errors.js';
import { toMatlabCharExpr } from '../utils.js';

export type DiagnosticSeverity = 'warning' | 'error' | 'info';

export interface CodeIssue {
  line: number;
  column?: number;
  id?: string;
  severity: DiagnosticSeverity;
  message: string;
}

export interface CodeCheckResult {
  issues: CodeIssue[];
  count: number;
  summary: string;
  backend: 'online' | 'local';
  notes: string[];
}

export interface WorkspaceVariable {
  name: string;
  size: number[];
  class: string;
  bytes: number;
  global?: boolean;
  sparse?: boolean;
  complex?: boolean;
}

export interface WorkspaceResult {
  count: number;
  totalBytes: number;
  variables: WorkspaceVariable[];
  backend: 'online' | 'local';
  notes: string[];
}

export const CHECK_RESULT_BEGIN = '<<<DSH:CHECK:BEGIN>>>';
export const CHECK_RESULT_END = '<<<DSH:CHECK:END>>>';
export const CHECK_FILE_MARKER = '<<<DSH:CHECK:FILE>>>';
export const WORKSPACE_RESULT_BEGIN = '<<<DSH:WORKSPACE:BEGIN>>>';
export const WORKSPACE_RESULT_END = '<<<DSH:WORKSPACE:END>>>';
export const WORKSPACE_FILE_MARKER = '<<<DSH:WORKSPACE:FILE>>>';

export function matlabString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function matlabCheckScript(
  targetPath: string,
  backend: 'online' | 'local',
  uploadedName?: string,
  resultFile?: string,
  separator = '\n',
): string {
  const resolveTarget = uploadedName
    ? [
        `dshv_matches = [dir('**/${uploadedName}'); dir('/MATLAB Drive/**/${uploadedName}')];`,
        "dshv_target = '';",
        "if ~isempty(dshv_matches), [~, dshv_match_index] = max([dshv_matches.datenum]); dshv_target = fullfile(dshv_matches(dshv_match_index).folder, dshv_matches(dshv_match_index).name); end",
      ]
    : [`dshv_target = ${backend === 'online' ? toMatlabCharExpr(targetPath) : matlabString(targetPath)};`];
  const lines = [
    ...resolveTarget,
    "dshv_issues = struct('line', {}, 'column', {}, 'id', {}, 'severity', {}, 'message', {});",
    'dshv_notes = {};',
    'dshv_ok = true;',
    ...(uploadedName
      ? ["if isempty(dshv_target), dshv_ok = false; dshv_issues(1) = struct('line', 0, 'column', [], 'id', 'FILE_NOT_FOUND', 'severity', 'error', 'message', 'Uploaded diagnostic script was not found.'); dshv_notes = {'Uploaded diagnostic script was not found.'}; end"]
      : []),
    'if dshv_ok',
    'try',
    "  dshv_raw = checkcode(dshv_target, '-id');",
    '  for dshv_i = 1:numel(dshv_raw)',
    '    dshv_fields = fieldnames(dshv_raw(dshv_i));',
    '    dshv_line = 0;',
    "    if any(strcmp(dshv_fields, 'line')), dshv_value = dshv_raw(dshv_i).line; if isnumeric(dshv_value) && ~isempty(dshv_value), dshv_line = double(dshv_value(1)); end, end",
    '    dshv_column = [];',
    "    if any(strcmp(dshv_fields, 'column')), dshv_value = dshv_raw(dshv_i).column; if isnumeric(dshv_value) && ~isempty(dshv_value), dshv_column = double(dshv_value(1)); end, end",
    "    dshv_id = '';",
    "    if any(strcmp(dshv_fields, 'id')), dshv_id = char(dshv_raw(dshv_i).id); end",
    "    dshv_severity = 'warning';",
    "    if any(strcmp(dshv_fields, 'severity')), dshv_value = lower(char(dshv_raw(dshv_i).severity)); if any(strcmp(dshv_value, {'warning','error','info'})), dshv_severity = dshv_value; end, end",
    "    dshv_message = '';",
    "    if any(strcmp(dshv_fields, 'message')), dshv_message = char(dshv_raw(dshv_i).message); end",
    "    dshv_issues(end + 1) = struct('line', dshv_line, 'column', dshv_column, 'id', dshv_id, 'severity', dshv_severity, 'message', dshv_message);",
    '  end',
    'catch dshv_error',
    "  dshv_issues(end + 1) = struct('line', 0, 'column', [], 'id', 'CHECKCODE_ERROR', 'severity', 'error', 'message', dshv_error.message);",
    "  dshv_notes = {dshv_error.message};",
    'end',
    'end',
    "dshv_summary = 'No static diagnostics.';",
    "if ~isempty(dshv_issues), dshv_summary = sprintf('%d static diagnostics', numel(dshv_issues)); end",
    "dshv_result = struct('ok', dshv_ok, 'issues', dshv_issues, 'count', numel(dshv_issues), 'summary', dshv_summary, 'backend', '" + backend + "', 'notes', {dshv_notes});",
    ...(resultFile
      ? [
          'dshv_json = jsonencode(dshv_result);',
          `dshv_result_fid = fopen(${matlabString(resultFile)}, 'w', 'n', 'UTF-8');`,
          "if dshv_result_fid > 0, dshv_written = fwrite(dshv_result_fid, unicode2native(dshv_json, 'UTF-8'), 'uint8'); dshv_closed = fclose(dshv_result_fid); fprintf('" + CHECK_FILE_MARKER + resultFile + "\\n'); else, fprintf('<<<DSH:CHECK:FILE_ERROR>>>\\n'); end",
        ]
      : ["fprintf('" + CHECK_RESULT_BEGIN + "\\n%s\\n" + CHECK_RESULT_END + "\\n', jsonencode(dshv_result));"]),
    ...(uploadedName ? ["if exist(dshv_target, 'file'), delete(dshv_target); end"] : []),
    'clear dshv_target dshv_matches dshv_match_index dshv_issues dshv_notes dshv_ok dshv_raw dshv_i dshv_fields dshv_line dshv_column dshv_id dshv_severity dshv_message dshv_value dshv_error dshv_summary dshv_result dshv_json dshv_result_fid' + (resultFile ? ' dshv_written dshv_closed' : ''),
  ];
  return separator === '\n' ? lines.join(separator) : lines.map((line) => line.trim().replace(/;$/, '')).join(separator);
}

export function buildMatlabCheckScript(targetPath: string): string {
  return matlabCheckScript(targetPath, 'local');
}

export function buildMatlabCheckFileScript(targetPath: string, resultPath: string): string {
  return matlabCheckScript(targetPath, 'local', undefined, resultPath);
}

export function buildOnlineCheckCommand(targetPath: string, token: string): string {
  return matlabCheckScript(targetPath, 'online', undefined, `dsh_check_result_${token}.json`, '; ');
}

export function buildOnlineUploadedCheckCommand(scriptName: string, token: string): string {
  return matlabCheckScript('', 'online', scriptName, `dsh_check_result_${token}.json`, '; ');
}

export function buildOctaveCheckScript(targetPath: string, resultPath?: string): string {
  const target = matlabString(targetPath);
  return [
    `dshv_target = ${target};`,
    "dshv_issues = struct('line', {}, 'column', {}, 'id', {}, 'severity', {}, 'message', {});",
    "dshv_notes = {'使用 Octave 解析器做语法检查，不提供 MATLAB checkcode 风格性能 lint。'};",
    'dshv_ok = true;',
    "if exist('__parse_file__', 'builtin') || exist('__parse_file__', 'file')",
    '  try',
    "    feval('__parse_file__', dshv_target);",
    '  catch dshv_error',
    '    dshv_ok = true;',
    "    dshv_issues(1) = struct('line', 0, 'column', [], 'id', 'OCTAVE_PARSE', 'severity', 'error', 'message', dshv_error.message);",
    '  end',
    'else',
    '  dshv_ok = true;',
    "  dshv_notes{end + 1} = '当前 Octave 不提供安全的文件解析入口，目标文件未执行。';",
    "  dshv_issues(1) = struct('line', 0, 'column', [], 'id', 'OCTAVE_PARSER_UNAVAILABLE', 'severity', 'info', 'message', dshv_notes{end});",
    'end',
    "dshv_summary = '没有静态诊断告警。';",
    "if ~isempty(dshv_issues), dshv_summary = sprintf('%d 条 Octave 语法诊断', numel(dshv_issues)); end",
    "dshv_result = struct('ok', dshv_ok, 'issues', dshv_issues, 'count', numel(dshv_issues), 'summary', dshv_summary, 'backend', 'local', 'notes', {dshv_notes});",
    ...(resultPath
      ? [
          'dshv_json = jsonencode(dshv_result);',
          `dshv_result_fid = fopen(${matlabString(resultPath)}, 'w', 'n', 'UTF-8');`,
          "if dshv_result_fid > 0, fwrite(dshv_result_fid, dshv_json, 'char'); fclose(dshv_result_fid); end",
        ]
      : ["fprintf('" + CHECK_RESULT_BEGIN + "\\n%s\\n" + CHECK_RESULT_END + "\\n', jsonencode(dshv_result));"]),
    'clear dshv_target dshv_issues dshv_notes dshv_ok dshv_error dshv_summary dshv_result dshv_json dshv_result_fid',
  ].join('\n');
}

export function buildWorkspaceScript(snapshotPath: string): string {
  const snapshot = matlabString(snapshotPath);
  return [
    `dshv_snapshot = ${snapshot};`,
    "dshv_vars = whos('-file', dshv_snapshot);",
    "dshv_result_vars = struct('name', {}, 'size', {}, 'class', {}, 'bytes', {}, 'global', {}, 'sparse', {}, 'complex', {});",
    'for dshv_i = 1:numel(dshv_vars)',
    "  dshv_result_vars(end + 1) = struct('name', dshv_vars(dshv_i).name, 'size', dshv_vars(dshv_i).size, 'class', dshv_vars(dshv_i).class, 'bytes', dshv_vars(dshv_i).bytes, 'global', dshv_vars(dshv_i).global, 'sparse', dshv_vars(dshv_i).sparse, 'complex', dshv_vars(dshv_i).complex);",
    'end',
    "dshv_result = struct('count', numel(dshv_result_vars), 'totalBytes', sum([dshv_vars.bytes]), 'variables', dshv_result_vars, 'backend', 'local', 'notes', {{}});",
    'dshv_json = jsonencode(dshv_result);',
    "dshv_result_fid = fopen(fullfile(pwd, 'dsh_workspace_result.json'), 'w', 'n', 'UTF-8');",
    "if dshv_result_fid > 0, fwrite(dshv_result_fid, dshv_json, 'char'); fclose(dshv_result_fid); end",
  ].join('\n');
}

export function buildOnlineWorkspaceCommand(token: string): string {
  const suffix = token.replace(/[^A-Za-z0-9]/g, '');
  const vars = `dshv_workspace_${suffix}`;
  const list = `${vars}_list`;
  const row = `${vars}_row`;
  const i = `${vars}_i`;
  const payload = `${vars}_payload`;
  const json = `${vars}_json`;
  const fid = `${vars}_fid`;
  const written = `${vars}_written`;
  const closed = `${vars}_closed`;
  const fileName = `dsh_workspace_${suffix}.json`;
  return [
    `${list} = whos`,
    `${row} = struct('name', {}, 'size', {}, 'class', {}, 'bytes', {}, 'global', {}, 'sparse', {}, 'complex', {})`,
    `for ${i} = 1:numel(${list})`,
    `${row}(end + 1) = struct('name', ${list}(${i}).name, 'size', ${list}(${i}).size, 'class', ${list}(${i}).class, 'bytes', ${list}(${i}).bytes, 'global', ${list}(${i}).global, 'sparse', ${list}(${i}).sparse, 'complex', ${list}(${i}).complex)`,
    'end',
    `${payload} = struct('count', numel(${row}), 'totalBytes', sum([${list}.bytes]), 'variables', ${row}, 'backend', 'online', 'notes', {{}})`,
    `${json} = jsonencode(${payload})`,
    `${fid} = fopen('${fileName}', 'w', 'n', 'UTF-8')`,
    `if ${fid} > 0, ${written} = fwrite(${fid}, ${json}, 'char'); ${closed} = fclose(${fid}); fprintf('${WORKSPACE_FILE_MARKER}${fileName}\\n'); else, fprintf('<<<DSH:WORKSPACE:FILE_ERROR>>>\\n'); end`,
    `clear ${list} ${row} ${i} ${payload} ${json} ${fid} ${written} ${closed}`,
  ].join('; ');
}

export function parsePayloadFileName(text: string, marker: typeof CHECK_FILE_MARKER | typeof WORKSPACE_FILE_MARKER): string {
  const filePattern = marker === CHECK_FILE_MARKER
    ? '(dsh_check_result_[A-Za-z0-9]+\\.json)'
    : '(dsh_workspace_[A-Za-z0-9]+\\.json)';
  const match = new RegExp(`${marker}${filePattern}`).exec(text);
  if (!match) throw new MatlabError('input-failed', 'MATLAB 没有生成完整的结果文件。', '检查 MATLAB Drive 是否可写后重试。');
  return match[1];
}

export function workspacePayloadPath(): string {
  return 'dsh_workspace_result.json';
}

function extractJson(text: string, begin: string, end: string): Record<string, unknown> {
  const start = text.lastIndexOf(begin);
  const finish = text.indexOf(end, start + begin.length);
  try {
    const json = start >= 0 && finish >= 0 ? text.slice(start + begin.length, finish).trim() : text.trim();
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid payload');
    return value as Record<string, unknown>;
  } catch {
    throw new MatlabError('input-failed', 'MATLAB 返回的诊断数据格式不完整。', '缩短诊断输入或重新执行检查。');
  }
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value !== null && typeof value === 'object' ? [value] : [];
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return asArray(value).filter((item): item is string => typeof item === 'string');
}

export function parseCodeCheckResult(text: string): CodeCheckResult {
  const payload = extractJson(text, CHECK_RESULT_BEGIN, CHECK_RESULT_END);
  const issues = asArray(payload.issues).flatMap((item): CodeIssue[] => {
    if (item === null || typeof item !== 'object') return [];
    const issue = item as Record<string, unknown>;
    const severity = issue.severity === 'error' || issue.severity === 'info' ? issue.severity : 'warning';
    return [{
      line: typeof issue.line === 'number' && Number.isFinite(issue.line) ? issue.line : 0,
      ...(typeof issue.column === 'number' && Number.isFinite(issue.column) ? { column: issue.column } : {}),
      ...(typeof issue.id === 'string' && issue.id ? { id: issue.id } : {}),
      severity,
      message: typeof issue.message === 'string' ? issue.message : '',
    }];
  });
  const count = typeof payload.count === 'number' ? payload.count : issues.length;
  const backend = payload.backend === 'online' ? 'online' : 'local';
  return {
    issues,
    count,
    summary: typeof payload.summary === 'string' && payload.summary ? payload.summary : count ? `${count} 条静态诊断` : '没有静态诊断告警。',
    backend,
    notes: strings(payload.notes),
  };
}

export function parseWorkspaceResult(text: string): WorkspaceResult {
  const payload = extractJson(text, WORKSPACE_RESULT_BEGIN, WORKSPACE_RESULT_END);
  const variables = asArray(payload.variables).flatMap((item): WorkspaceVariable[] => {
    if (item === null || typeof item !== 'object') return [];
    const variable = item as Record<string, unknown>;
    if (typeof variable.name !== 'string' || typeof variable.class !== 'string') return [];
    return [{
      name: variable.name,
      size: Array.isArray(variable.size) ? variable.size.map((part) => Number(part) || 0) : [],
      class: variable.class,
      bytes: Number(variable.bytes) || 0,
      ...(typeof variable.global === 'boolean' ? { global: variable.global } : {}),
      ...(typeof variable.sparse === 'boolean' ? { sparse: variable.sparse } : {}),
      ...(typeof variable.complex === 'boolean' ? { complex: variable.complex } : {}),
    }];
  });
  return {
    count: typeof payload.count === 'number' ? payload.count : variables.length,
    totalBytes: Number(payload.totalBytes) || 0,
    variables,
    backend: payload.backend === 'online' ? 'online' : 'local',
    notes: strings(payload.notes),
  };
}
