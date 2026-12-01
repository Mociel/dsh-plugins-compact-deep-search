/**
 * 单次流水线运行的终端记录：规划、派发、搜索与聚合的每一步都写入宿主 logger
 * 与终端（stdout；无头 profile 默认没有挂载 logger-console，ctx.logger 不落终端），
 * 配置了 `logFile` 时再追加到文件，使基准运行留下可追溯的执行记录。
 *
 * @module @local/dsh-deep-research/log
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
const PREFIX = '[deep-research]';
const MAX_TRACE_LINES = 400;
/** 收集本次运行的记录，并同时镜像到 logger 与文件。 */
export class ResearchLog {
    sink;
    file;
    #lines = [];
    /**
     * @param sink - 宿主 logger（`ctx.logger`）。
     * @param file - 可选的记录文件；首次写入时会创建其父目录。
     */
    constructor(sink, file) {
        this.sink = sink;
        this.file = file;
        if (file !== undefined) {
            try {
                mkdirSync(dirname(file), { recursive: true });
            }
            catch (error) {
                // 日志目录无法创建时不能中断研究流程。
                this.#lines.push(`${new Date().toISOString()} ${PREFIX} log file unavailable: ${String(error)}`);
            }
        }
    }
    /**
     * 记录一个步骤。
     * @param message - 人类可读的步骤描述。
     */
    info(message) {
        const stamped = `${new Date().toISOString()} ${PREFIX} ${message}`;
        this.#lines.push(stamped);
        if (this.#lines.length > MAX_TRACE_LINES)
            this.#lines.shift();
        // 终端日志必须出现在演示画面里：直接写 stdout，而不是只交给 ctx.logger。
        console.log(`${PREFIX} ${message}`);
        this.sink.info(`${PREFIX} ${message}`);
        if (this.file === undefined)
            return;
        try {
            appendFileSync(this.file, `${stamped}\n`, 'utf8');
        }
        catch (error) {
            // 记录文件是尽力而为的：该行已由 logger 输出。
            this.sink.info(`${PREFIX} transcript write failed: ${String(error)}`);
        }
    }
    /** 截至目前记录的行，最旧的在前。 */
    get trace() {
        return [...this.#lines];
    }
}
