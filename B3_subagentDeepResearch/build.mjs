/**
 * 用 TypeScript 进程内的 `transpileModule` 从 TypeScript 源码构建 `lib/*.js`
 * （无需原生二进制，也不起子进程）。类型标注与 `import type` 会被剥离；相对 `.ts`
 * 导入说明符改写为 `.js`；包导入保持原样，交给 DSH 宿主在加载时解析。
 *
 *   node build.mjs
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, relative, join } from 'node:path'

/**
 * 加载 TypeScript 编译器。插件自身不携带 `node_modules`，因此裸 `typescript` 导入会失败：
 * 依次尝试 `DSH_TYPESCRIPT_DIR` 覆盖、本地安装，以及相邻的 DeepSeek Harness 代码检出。
 * @returns 供 `transpileModule` 使用的 TypeScript 模块命名空间。
 */
async function loadTypeScript() {
  const require = createRequire(import.meta.url)
  const candidates = [
    ...(process.env.DSH_TYPESCRIPT_DIR === undefined ? [] : [process.env.DSH_TYPESCRIPT_DIR]),
    'typescript',
    '../../../deepseek-harness/node_modules/typescript',
  ]
  for (const candidate of candidates) {
    try {
      return (await import(pathToFileURL(require.resolve(candidate)).href)).default
    } catch (error) {
      // 继续查找：某个候选无法解析是预期情况，不算构建失败。
      if (!(error instanceof Error)) throw error
    }
  }
  throw new Error(
    'build: cannot resolve "typescript"; install it locally or set DSH_TYPESCRIPT_DIR '
    + 'to a TypeScript package directory (for example <checkout>/node_modules/typescript)',
  )
}

const root = dirname(fileURLToPath(import.meta.url))
const srcDir = resolve(root, 'src')
const outDir = resolve(root, 'lib')

const ts = await loadTypeScript()

const compilerOptions = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022,
  isolatedModules: true,
  verbatimModuleSyntax: true,
  rewriteRelativeImportExtensions: true,
}

/** 递归收集目录下的 `.ts` 文件。 */
function collectTs(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...collectTs(full))
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

const files = collectTs(srcDir)
let count = 0
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const result = ts.transpileModule(source, {
    compilerOptions,
    fileName: file,
    reportDiagnostics: false,
  })
  // 兜底：编译器未改写扩展名时在此手动处理。
  let code = result.outputText
  if (code.includes(".ts'")) {
    code = code.replace(/(['"])(\.{1,2}\/[^'"]+)\.ts\1/gu, '$1$2.js$1')
  }
  const rel = relative(srcDir, file).replace(/\.ts$/u, '.js')
  const outFile = join(outDir, rel)
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, code, 'utf8')
  count += 1
}
console.log(`built ${count} modules into lib/`)
