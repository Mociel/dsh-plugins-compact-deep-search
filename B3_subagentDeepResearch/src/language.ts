/**
 * Output-language resolution for the pipeline's user-visible text.
 *
 * The role prompts are written in English on purpose (schema names, citation
 * rules and failure wording are easier to keep consistent), but a model follows
 * the language of its *instructions* when generating prose. Without an explicit
 * directive a Chinese question therefore comes back as an English report. This
 * module derives one directive from the request and every prose-producing role
 * appends it.
 *
 * @module @local/dsh-deep-research/language
 */

/** Language the pipeline writes its prose in. */
export type OutputLanguage = 'zh' | 'en'

/** Config value accepted for {@link resolveOutputLanguage}. */
export type OutputLanguageSetting = 'auto' | OutputLanguage

/**
 * Resolve the prose language from config plus the request text.
 *
 * `auto` uses a CJK-versus-Latin balance rather than requiring mostly-Chinese
 * input, so a short Chinese instruction with English product names still counts
 * as Chinese.
 *
 * @param setting - configured value: `auto`, `zh`, or `en`.
 * @param question - the user's research request.
 * @returns the language every prose-producing role should use.
 */
export function resolveOutputLanguage(
  setting: OutputLanguageSetting | string,
  question: string,
): OutputLanguage {
  if (setting === 'zh' || setting === 'en') return setting
  const cjk = (question.match(/[\u3400-\u4dbf\u4e00-\u9fff]/gu) ?? []).length
  const latin = (question.match(/[A-Za-z]/gu) ?? []).length
  return cjk >= 6 && cjk * 2 >= latin ? 'zh' : 'en'
}

/**
 * One prompt line that pins the output language.
 * @param language - resolved language.
 * @returns the directive to append to a role prompt.
 */
export function languageDirective(language: OutputLanguage): string {
  return language === 'zh'
    ? 'Output language: Simplified Chinese. Write every heading, summary, finding and the final report in '
      + 'Simplified Chinese. Quoted source titles, product names and URLs stay in their original language.'
    : 'Output language: English. Write every heading, summary, finding and the final report in English. '
      + 'Quoted source titles, product names and URLs stay in their original language.'
}
