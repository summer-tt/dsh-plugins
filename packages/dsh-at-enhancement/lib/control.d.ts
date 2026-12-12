import type { ExternalFileReferencesMount } from './external-file-references.js';
import type { ConfigStore } from './state.js';
import type { HostContextLike } from './types.js';
/**
 * 注册控制 API。
 * @param ctx - 宿主上下文（需要 webServer）。
 * @param store - 配置存储。
 * @param mount - 外部引用挂载结果（读取 provider 状态）。
 * @returns 释放函数，注销全部路由。
 */
export declare function registerControl(ctx: HostContextLike, store: ConfigStore, mount: ExternalFileReferencesMount): () => void;
