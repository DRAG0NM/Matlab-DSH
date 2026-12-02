/**
 * 包的 ESM 入口：只 re-export 公共 API，不执行任何副作用。
 *
 * CLI 入口在 `lib/cli/`，由 `node lib/cli/<name>.js` 直接运行。
 */

export { Cdp } from './cdp/client.js';
export { findContext, listTargets, pickPage } from './cdp/frames.js';
export { KEYS, keyCodeName, virtualKeyCode } from './cdp/keys.js';
export type { KeySpec } from './cdp/keys.js';
export type {
  CaptureScreenshotResult,
  CdpError,
  CdpEvent,
  CdpEventParams,
  CdpMessage,
  CdpResponse,
  ExceptionDetails,
  ExecutionContextAuxData,
  ExecutionContextCreatedEvent,
  ExecutionContextDescription,
  FileChooserOpenedEvent,
  PageTarget,
  RemoteObject,
  RuntimeEvaluateParams,
  RuntimeEvaluateResult,
  TargetInfo,
} from './cdp/types.js';

export {
  buildRawCommand,
  extractSentinelOutput,
  focusCommandWindow,
  parseArgs as parseMrunArgs,
  runRemote,
  sentinelMarks,
  waitForSentinels,
} from './matlab/run.js';
export type {
  RunConnection,
  RunMode,
  RunOptions,
  RunOutcome,
  SentinelWaitOk,
  SentinelWaitResult,
  SentinelWaitTimeout,
} from './matlab/run.js';

export { downloadRemoteFile } from './matlab/download.js';
export type { DownloadOptions, DownloadResult } from './matlab/download.js';

export { enterFolder } from './matlab/folder.js';
export type {
  EnterFolderOptions,
  EnterFolderResult,
  FolderHit,
  FolderHitFound,
  FolderHitMissing,
} from './matlab/folder.js';
