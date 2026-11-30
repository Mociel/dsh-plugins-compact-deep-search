import type { Context } from '@deepseek-ai/cordis';
/** Cordis 插件名，供 loader 诊断使用。 */
export declare const name = "web-searcher";
/** `apply` 运行前需就绪的服务。 */
export declare const inject: {
    readonly tools: true;
    readonly web: false;
};
/**
 * 注册 `web_searcher` 工具与轮次事件日志监听器。
 * @param ctx - 插件上下文（`tools` 与 `web` 已注入）。
 */
export declare function apply(ctx: Context): void;
