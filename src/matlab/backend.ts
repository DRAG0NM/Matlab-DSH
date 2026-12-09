/**
 * 双后端调度：把「配置里写的是什么」翻译成「这次调用实际用哪个后端」。
 *
 * 规则（docs/DESIGN.md「分层」与 README 的后端表）：
 *   - `online`：始终走浏览器；缺页面/未登录的失败语义完全保持现状；
 *   - `local` ：必须发现本机引擎，找不到就抛 `local-unavailable`，不静默回退；
 *   - `auto`  ：先找本地引擎，找到就用本地，找不到回退 online（不抛错）。
 *
 * 发现本身不启动引擎，因此 auto 的来回切换成本很低。
 */

import { MatlabError } from './errors.js';
import {
  LOCAL_ENGINE_HINT,
  discoverLocalEngine,
  type DiscoverDeps,
  type LocalEngine,
  type LocalEngineOption,
} from './local.js';

/** 插件的后端配置（apply 会补全默认值）。 */
export interface BackendConfig {
  backend: 'auto' | 'online' | 'local';
  localEngine: LocalEngineOption;
  localExecutable: string;
  cdpPort: number;
  frame: string;
  timeoutSeconds: number;
  /** 运行后清理插件生成的一次性脚本；缺省视为 true。 */
  cleanupTempScripts?: boolean;
  /** local 快照持久化 / Online base 工作区持久化的默认值。 */
  persistWorkspace?: boolean;
}

/** 调度结果。 */
export type ResolvedBackend =
  | { kind: 'online' }
  | { kind: 'local'; engine: LocalEngine };

/** 调度过程的外部依赖（测试注入发现函数）。 */
export interface ResolveBackendDeps {
  discover?: (options: { engine: LocalEngineOption; executable: string }) => Promise<LocalEngine | null>;
  discoverDeps?: DiscoverDeps;
}

/**
 * 解析这次调用实际使用的后端。
 *
 * @throws MatlabError `local-unavailable`：backend 明确为 local 但没有可用引擎
 */
export async function resolveBackend(
  config: BackendConfig,
  deps: ResolveBackendDeps = {},
): Promise<ResolvedBackend> {
  if (config.backend === 'online') return { kind: 'online' };

  const discover = deps.discover ?? ((options) => discoverLocalEngine(options, deps.discoverDeps));
  const discoverOptions = { engine: config.localEngine, executable: config.localExecutable };

  if (config.backend === 'local') {
    const engine = await discover(discoverOptions);
    if (!engine) {
      throw new MatlabError(
        'local-unavailable',
        '本机没有找到可用的 MATLAB 或 GNU Octave（backend 配置为 local）。',
        LOCAL_ENGINE_HINT,
      );
    }
    return { kind: 'local', engine };
  }

  // auto：本地优先，找不到再回退 online。
  const engine = await discover(discoverOptions);
  return engine ? { kind: 'local', engine } : { kind: 'online' };
}
