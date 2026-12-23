interface PinyinMatch {
    readonly kind: 'full' | 'initials';
    readonly prefix: boolean;
    readonly complete: boolean;
}
/** 规范化查询：至少两个 ASCII 拉丁字母，忽略大小写，ü 用 v 输入。 */
export declare function pinyinTerm(query: string): string | undefined;
/**
 * 固定容量转音缓存的匹配器；由调用方持有生命周期，避免模块级缓存长期保留名称。
 * 超出容量的片段只计算不写入，保留已缓存的首批片段；测试可注入转音函数与更小容量。
 */
export declare class PinyinMatcher {
    #private;
    constructor(maxEntries?: number, translateRun?: (run: string) => readonly string[]);
    clear(): void;
    /** 用 pinyinTerm 规范化后的查询词匹配路径末段。 */
    matchTerm(text: string, term: string): PinyinMatch | undefined;
}
export {};
