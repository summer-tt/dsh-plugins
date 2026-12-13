/** 配置形状：只有一个总开关。缺字段时按 DEFAULT_CONFIG 补。 */
export interface StoredConfig {
    /** 总开关；false 时 `list` 纯透传，不追加大外部候选。 */
    enabled: boolean;
}
export declare const DEFAULT_CONFIG: StoredConfig;
export declare const DSH_HOME: string;
export declare const PROFILE_NAME: string;
export declare const PROFILE_DIR: string;
export declare function nowIso(): string;
/** 原子写：先写同目录临时文件再 rename，避免半截文件。 */
export declare function atomicWrite(path: string, content: string, mode?: number): void;
/** 把任意输入收敛成合法配置：只认布尔值，其余回落种子。 */
export declare function normalizeConfig(input: unknown, seed?: StoredConfig): StoredConfig;
/**
 * 配置存储。构造时读盘，写入即落盘；读失败不抛错，回落到默认配置
 * （一个纯增强性插件不该因为坏掉的 JSON 拖垮宿主启动）。
 */
export declare class ConfigStore {
    private state;
    readonly statePath: string;
    constructor(seed?: Partial<StoredConfig>, profileDir?: string);
    private load;
    get config(): StoredConfig;
    updateConfig(patch: Partial<StoredConfig>): StoredConfig;
}
