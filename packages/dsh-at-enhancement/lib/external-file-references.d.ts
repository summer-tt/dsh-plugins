import type { FileReferenceCandidateLike, FileReferenceServiceLike, HostContextLike, ProviderStatus } from './types.js';
/**
 * 展开 `~`（家目录）并把反斜杠统一成 `/`。
 *
 * - `~` → `os.homedir()`
 * - `~/x` → `<home>/x`
 * - 其它 → 仅做反斜杠归一
 */
export declare function expandSpecial(input: string, home?: string): string;
/** 判断一次补全查询是否是「工作区外绝对路径」查询。 */
export declare function isExternalQuery(query: string): boolean;
/**
 * 逐级列出工作区外某个目录下的文件/目录候选。
 *
 * 语义：
 * - `''` → `[]`；
 * - `~` 或展开后正好是家目录且无 fragment → 列出家目录子项；
 * - 展开后以 `/` 结尾（含 `@/`、`@~/`）→ 目录 = 展开值，fragment = `''`；
 * - 否则目录 = `dirname(展开值)`，fragment = `basename(展开值)`。
 *
 * 隐藏项只有在 fragment 也以 `.` 开头时才列出；目录不存在 / 无权限返回 `[]`。
 * 符号链接用 `stat` 判定类型（目录算 directory，但不递归）。
 */
export declare function listExternal(query: string, signal: AbortSignal, maxResults?: number): Promise<FileReferenceCandidateLike[]>;
/** 读取当前设置的入口；由插件在每次补全请求时调用。 */
export type SettingsReader = () => {
    enabled: boolean;
};
/** Register the Host-only provider with the plugin fiber as its owner. */
export declare function provideDraftExternalFileReferences(ctx: HostContextLike, readSettings: SettingsReader): void;
/** 包装结果：`restore()` 还原原始行为。 */
export interface FileReferencesWrapper {
    restore(): void;
}
/**
 * 包装宿主 `fileReferences` 服务的 `list`。
 *
 * @param base - 宿主 provider（`LocalFileReferenceService` 等）。
 * @param readSettings - 设置读取器；每次调用 `list` 时求值。
 * @param warn - 可选告警回调（同一消息由调用方去重）。
 * @param ctx - 宿主上下文；提供 `bail` 时消费可选搜索策略事件。
 * @returns `restore()`；若该实例已被包装过则返回空实现（防双包）。
 */
export declare function wrapFileReferences(base: FileReferenceServiceLike, readSettings: SettingsReader, warn?: (message: string) => void, ctx?: HostContextLike): FileReferencesWrapper;
/** 挂载结果：读取 provider 状态。 */
export interface ExternalFileReferencesMount {
    status(): {
        enabled: boolean;
        provider: ProviderStatus;
    };
}
/**
 * 挂载外部文件引用增强。
 *
 * 用 `ctx.inject(['fileReferences'], cb)` 等宿主 provider 就绪后再包装；服务变化
 * 时 Cordis 会先执行清理（还原）再重跑。宿主缺 `inject` / provider 形态不符时
 * 一律旁路，只记录一次告警。
 *
 * @param ctx - 宿主插件上下文。
 * @param readSettings - 当前设置读取器。
 * @returns 状态读取器。
 */
export declare function mountExternalFileReferences(ctx: HostContextLike, readSettings: SettingsReader): ExternalFileReferencesMount;
