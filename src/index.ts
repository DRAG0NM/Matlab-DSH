/**
 * 包的 ESM 入口：只 re-export 公共 API，不执行任何副作用。
 *
 * CLI 入口在 `lib/cli/`，由 `node lib/cli/<name>.js` 直接运行。
 */

export { Cdp } from './cdp/client.js';
export { hasControlCharacters, isPlainAscii, toMatlabCharExpr } from './utils.js';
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
  MatlabError,
  classifyPage,
  connectionFailure,
  formatError,
  isMatlabError,
  pageStateError,
  structureError,
  timeoutError,
} from './matlab/errors.js';
export type { MatlabErrorCode, PageFacts, PageState } from './matlab/errors.js';

export {
  CMD_WINDOW,
  READ_WINDOW,
  blockingStructures,
  buildHashFromUrl,
  ensureIde,
  ensureIdeStructure,
  isIdeReady,
  missingStructures,
  openOnlineSession,
  readIdeStructure,
  readIdeUrl,
  readPageFacts,
  refreshOnlineIdeContext,
  resolveConnection,
  waitForIdeReady,
} from './matlab/session.js';
export type { IdeStructure, OnlineSession, ResolvedConnection, SessionConnection } from './matlab/session.js';

export {
  buildProbeCommand,
  formatStatus,
  parseProbeOutput,
  probeSession,
} from './matlab/status.js';
export type { ServerProbe, SessionEngineInfo, SessionState, SessionStatus } from './matlab/status.js';

export {
  RUN_HELPER_VERSION,
  UPLOAD_MISS_MARKER,
  buildCodeRunCommand,
  buildUploadAliasCleanupCommand,
  buildInstallRunHelperCommand,
  buildRawCommand,
  buildSearchRunCommand,
  buildUploadRunCommand,
  ensureCleanCommandLine,
  extractSentinelOutput,
  focusCommandWindow,
  looksLikeMissingHelper,
  looksLikeMissingUpload,
  parseArgs as parseMrunArgs,
  parseOmittedChars,
  parseRunMarker,
  runRemote,
  sentinelMarks,
  typeAndVerify,
  waitForSentinels,
} from './matlab/run.js';
export type {
  RunConnection,
  RunMode,
  RunOptions,
  RunOutcome,
  RunRemoteDeps,
  UploadAlias,
  SentinelWaitOk,
  SentinelWaitResult,
  SentinelWaitTimeout,
} from './matlab/run.js';

export {
  CHECK_RESULT_BEGIN,
  CHECK_RESULT_END,
  CHECK_FILE_MARKER,
  WORKSPACE_RESULT_BEGIN,
  WORKSPACE_RESULT_END,
  WORKSPACE_FILE_MARKER,
  buildMatlabCheckScript,
  buildOctaveCheckScript,
  buildOnlineCheckCommand,
  buildOnlineUploadedCheckCommand,
  buildOnlineWorkspaceCommand,
  buildWorkspaceScript,
  matlabString,
  parseCodeCheckResult,
  parsePayloadFileName,
  parseWorkspaceResult,
  workspacePayloadPath,
} from './matlab/check.js';
export type {
  CodeCheckResult,
  CodeIssue,
  DiagnosticSeverity,
  WorkspaceResult,
  WorkspaceVariable,
} from './matlab/check.js';

export { downloadRemoteFile } from './matlab/download.js';
export type { DownloadOptions, DownloadResult } from './matlab/download.js';

export { resolveBackend } from './matlab/backend.js';
export type { BackendConfig, ResolvedBackend, ResolveBackendDeps } from './matlab/backend.js';

export {
  LOCAL_ENGINE_HINT,
  LOCAL_PROBE_CODE,
  captureLocalFigures,
  detectMatlabMcpServer,
  discoverLocalEngine,
  getLastLocalRun,
  localUnavailable,
  parseLocalProbeOutput,
  parsePngSize,
  probeLocalSession,
  readLocalFile,
  runLocal,
  truncateLocalOutput,
  workspaceSnapshotPath,
} from './matlab/local.js';
export type {
  CaptureLocalOptions,
  DiscoverDeps,
  LocalEngine,
  LocalEngineKind,
  LocalEngineOption,
  LocalEngineOptions,
  LocalFigure,
  LocalProbeDeps,
  LocalProbeResult,
  LocalRunDeps,
  LocalRunOptions,
  LocalRunRecord,
  LocalRunResult,
  ProbeLocalOptions,
  ReadLocalOptions,
} from './matlab/local.js';

export { enterFolder } from './matlab/folder.js';
export type {
  EnterFolderOptions,
  EnterFolderResult,
  FolderHit,
  FolderHitFound,
  FolderHitMissing,
} from './matlab/folder.js';

export { buildHighResExportCommand, captureFigures, captureLimitNote, figureFileName } from './matlab/screenshot.js';
export type { CaptureFigureDeps, CaptureOptions, CaptureResult, CapturedFigure } from './matlab/screenshot.js';

export {
  buildReadCommand,
  decodeReadResult,
  defaultArtifactDir,
  parseReadWindow,
  prepareReadHelper,
  readChecksum,
  READ_ATTEMPT_PAUSES,
  READ_BLOCK_BYTES,
  readRemoteFile,
  safeLocalName,
} from './matlab/transfer.js';
export type { ParsedRead, ReadBlock, ReadRemoteOptions, ReadRemoteResult } from './matlab/transfer.js';
