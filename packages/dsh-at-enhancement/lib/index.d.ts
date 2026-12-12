import type { HostContextLike } from './types.js';
/**
 * cordis 行配置（profile 的 cordis.patch.yml 里写的那层）。
 *
 * 它只是**初始种子**：首次加载时若 state.json 不存在，用这里的值建立状态；
 * 之后以设置页写入的 state.json 为准。
 */
export interface Config {
    /** 总开关，默认 true。关闭后 `list` 纯透传，不追加大外部候选。 */
    enabled?: boolean;
}
export declare const name = "dsh-at-enhancement";
export declare const inject: string[];
/**
 * 挂载插件：建立配置存储、包装宿主 fileReferences、注册控制 API。
 *
 * 包装后的 `list` 每次调用都读 store 的实时快照，所以设置页改完开关立即生效，
 * 无需重启 dsh。
 * @param ctx - 宿主上下文。
 * @param rawConfig - cordis 行配置，仅作为首次建立 state.json 的种子。
 */
export declare function apply(ctx: HostContextLike, rawConfig?: Config): void;
