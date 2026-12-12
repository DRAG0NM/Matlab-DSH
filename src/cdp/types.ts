/**
 * 手写的最小 CDP 类型子集。
 *
 * 只覆盖本项目实际发送的命令与订阅的事件，不引入任何第三方 CDP 类型包：
 * 字段名来自 Chrome DevTools Protocol 本身，类型只做"够用"的收窄，
 * 协议新增字段可以直接忽略，不会把代码绑死在某个协议版本上。
 */

/** `GET /json/list` 返回的目标描述；这里只关心 page 目标。 */
export interface TargetInfo {
  id?: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/** 已经确认带调试 WebSocket 地址的 page 目标。 */
export type PageTarget = TargetInfo & { webSocketDebuggerUrl: string };

/** `Runtime.executionContextCreated` 事件里的 auxData。 */
export interface ExecutionContextAuxData {
  frameId?: string;
  isDefault?: boolean;
  type?: string;
  [key: string]: unknown;
}

/** `Runtime.executionContextCreated` 事件里的执行上下文。 */
export interface ExecutionContextDescription {
  id: number;
  origin?: string;
  name?: string;
  uniqueId?: string;
  auxData?: ExecutionContextAuxData;
}

/** CDP 远程对象（Runtime.evaluate 的 result / exception）。 */
export interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
}

export interface ExceptionDetails {
  text?: string;
  exception?: RemoteObject;
}

/** `Runtime.evaluate` 的参数（最小子集）。 */
export interface RuntimeEvaluateParams {
  expression: string;
  returnByValue?: boolean;
  awaitPromise?: boolean;
  userGesture?: boolean;
  contextId?: number;
}

/** `Runtime.evaluate` 的返回。 */
export interface RuntimeEvaluateResult {
  result?: RemoteObject;
  exceptionDetails?: ExceptionDetails;
}

/** `Page.captureScreenshot` 的返回。 */
export interface CaptureScreenshotResult {
  data: string;
}

/** `Page.fileChooserOpened` 事件。 */
export interface FileChooserOpenedEvent {
  backendNodeId: number;
  mode?: string;
}

/** `Runtime.executionContextCreated` 事件。 */
export interface ExecutionContextCreatedEvent {
  context: ExecutionContextDescription;
}

/** `Runtime.executionContextDestroyed` 事件。 */
export interface ExecutionContextDestroyedEvent {
  executionContextId: number;
}

/** 已订阅事件名 → params 的映射（只列本项目用到的）。 */
export interface CdpEventParams {
  'Page.fileChooserOpened': FileChooserOpenedEvent;
  'Runtime.executionContextCreated': ExecutionContextCreatedEvent;
  'Runtime.executionContextDestroyed': ExecutionContextDestroyedEvent;
  'Runtime.executionContextsCleared': Record<string, never>;
}

export interface CdpError {
  code: number;
  message: string;
  data?: string;
}

/** 浏览器对某条命令的回应。 */
export interface CdpResponse {
  id: number;
  result?: unknown;
  error?: CdpError;
}

/** 浏览器主动推送的事件。 */
export interface CdpEvent {
  method: string;
  params?: unknown;
}

export type CdpMessage = CdpResponse | CdpEvent;
