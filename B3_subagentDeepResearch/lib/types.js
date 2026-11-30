/**
 * 各角色共享的值类型，以及每个流水线角色必须满足的结构化输出 schema。
 *
 * 线上 schema 遵循 JSON Schema：对象级 `required` 数组与 `additionalProperties: false`，
 * 这是子智能体结构化输出校验器接受的形态。
 *
 * @module @local/dsh-deep-research/types
 */
/** 规划器的结构化输出。 */
export const OUTLINE_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        thesis: { type: 'string' },
        subtopics: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    id: { type: 'string' },
                    title: { type: 'string' },
                    focus: { type: 'string' },
                    keyQuestions: { type: 'array', items: { type: 'string' } },
                    searchSeeds: { type: 'array', items: { type: 'string' } },
                },
                required: ['id', 'title', 'focus', 'keyQuestions', 'searchSeeds'],
            },
        },
    },
    required: ['thesis', 'subtopics'],
};
/** 工作者的结构化输出。 */
export const DIGEST_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        subtopicId: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        citations: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    title: { type: 'string' },
                    url: { type: 'string' },
                    note: { type: 'string' },
                },
                required: ['title', 'url', 'note'],
            },
        },
        searchQueries: { type: 'array', items: { type: 'string' } },
        gaps: { type: 'array', items: { type: 'string' } },
    },
    required: ['subtopicId', 'title', 'summary', 'findings', 'citations', 'searchQueries', 'gaps'],
};
/** 撰写器的结构化输出。 */
export const DRAFT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        markdown: { type: 'string' },
        referenceUrls: { type: 'array', items: { type: 'string' } },
    },
    required: ['markdown', 'referenceUrls'],
};
/**
 * 审查器的结构化输出。
 *
 * 刻意保持扁平且短小：当判定载荷携带四个平行的中文字符串数组时，模型最容易把它输出成
 * 非法 JSON，而一次判定失败过去会直接丢弃已完成的报告。因此撰写器需要修的全部内容都
 * 进入 `issues`，并以首词打标签。
 */
export const VERDICT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        passed: { type: 'boolean' },
        issues: { type: 'array', items: { type: 'string' } },
    },
    required: ['passed', 'issues'],
};
