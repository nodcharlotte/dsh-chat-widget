/**
 * @local/chat-widget —— **脚本模式**的原生引擎（和"编译成 EXE"互为备份）。
 *
 * ## 为什么要有第二条腿
 *
 * 引擎原本是运行时生成的 `.ps1`（`Add-Type` 内联 C# + P/Invoke）。因为**部分机器上 Defender
 * 的启发式会把"截图 + 编码 + 存盘"这类脚本判成恶意**，才改成编成 EXE —— 没有脚本文本，
 * AMSI 的扫描面消失。
 *
 * 但 EXE 又踩上另一个坑：**Smart App Control 只放行签过名的二进制**，而且没有按应用的
 * 白名单。于是同一台机器上：脚本被 Defender 咬，EXE 被 SAC 拦。
 *
 * 两条路的限制恰好是**互补**的：
 *   - SAC 只看二进制，**不拦脚本**（脚本跑在微软签过名的 `powershell.exe` 里）；
 *   - Defender 的启发式只看内容，不看是不是 EXE。
 *
 * 所以新机器第一次用到引擎时**先试脚本**，能用就一直用脚本；脚本被删/跑不起来就编 EXE；
 * EXE 一启动就被 SAC 拦掉，就把"关掉 SAC"的提示显示出来（见 `host/native-build.js`）。
 *
 * ## 为什么写成文件而不是走 stdin
 *
 * `powershell.exe -Command -` 从标准输入读脚本时用的是**控制台代码页**，C# 里的中文注释会被
 * 打成乱码，编译直接失败。写成带 BOM 的 UTF-8 文件（`-File`）才稳。
 *
 * 而且"写成文件"正好对上要检测的失败：**Defender 把文件删掉** → 下次 `existsSync` 为假 →
 * 判定脚本模式不可用 → 回去编译 EXE。用 stdin 就没有这个信号可看。
 *
 * @module @local/chat-widget/host/native-script
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 脚本模式给 powershell.exe 的固定前缀参数（调用方只加引擎自己的参数）。 */
export const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** 音轨引擎必须跑在 MTA 里（WASAPI loopback 的回调在 MTA 线程池上，见 AudioEngine.cs）。 */
export const MTA_ARG = '-MTA';

/**
 * 脚本文件名（`dshcw-capture-ocr.ps1` 这种，和 EXE 一一对应）。
 *
 * @param {string} dir - 数据目录（`nativeDir()`）。
 * @param {'capture'|'audio'|'watch'} target - 引擎。
 * @param {boolean} withOcr - capture 专用：带不带 OCR。
 * @returns {string} 绝对路径。
 */
export function scriptFile(dir, target, withOcr) {
  const name = target === 'capture' && withOcr === true ? 'dshcw-capture-ocr.ps1' : `dshcw-${target}.ps1`;
  return join(dir, name);
}

/**
 * 生成一份脚本：把 `.cs` 原文嵌进去，`Add-Type` 内存编译后直接调它的 `Main`。
 *
 * @param {object} options - 参数。
 * @param {string} options.outPath - 脚本落盘路径。
 * @param {string} options.sourcePath - `.cs` 源码路径。
 * @param {string} options.className - 要调用的类型名（`Program` / `WindowWatch`）。
 * @param {string[]} options.refs - 传给编译器的引用（绝对路径或强名）。
 * @param {string[]} options.defines - 编译宏（如 `WITH_OCR`）。
 * @returns {{ok: boolean, path: string, bytes?: number, error?: string}} 结果。
 */
export function writeScript({ outPath, sourcePath, className, refs, defines }) {
  let code = '';
  try {
    code = readFileSync(sourcePath, 'utf8');
  } catch (error) {
    return { ok: false, path: outPath, error: `读不到源码 ${sourcePath}：${String(error)}` };
  }
  // C# 里不会有行首的 `'@`（PowerShell here-string 终止符），但源码末尾的换行要保住
  const compilerOptions = [`/optimize+`, ...(defines ?? []).map((one) => `/define:${one}`)].join(' ');
  const refList = (refs ?? []).map((one) => `'${String(one).replace(/'/g, "''")}'`).join(',');
  const lines = [
    '# 由 dsh-chat-widget 生成（脚本模式）。改这份没用 —— 源头是 native/*.cs。',
    "$ErrorActionPreference = 'Stop'",
    "$WarningPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$code = @'",
    code,
    "'@",
    '$cp = New-Object System.CodeDom.Compiler.CompilerParameters',
    `$cp.CompilerOptions = '${compilerOptions}'`,
    `foreach ($r in @(${refList})) { [void]$cp.ReferencedAssemblies.Add($r) }`,
    '$types = Add-Type -TypeDefinition $code -CompilerParameters $cp -PassThru -WarningAction SilentlyContinue',
    `$t = $types | Where-Object { $_.Name -eq '${className}' }`,
    "if ($null -eq $t) { [Console]::Error.WriteLine('engine-type-missing'); exit 90 }",
    "$mi = $t.GetMethod('Main', [System.Reflection.BindingFlags]'NonPublic,Static')",
    "if ($null -eq $mi) { [Console]::Error.WriteLine('engine-main-missing'); exit 91 }",
    'exit $mi.Invoke($null, @(,[string[]]$args))',
  ];
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    // 带 BOM：Windows PowerShell 5.1 没有 BOM 就按 ANSI 读，中文注释会碎
    writeFileSync(outPath, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
    return { ok: true, path: outPath, bytes: statSync(outPath).size };
  } catch (error) {
    return { ok: false, path: outPath, error: `写脚本失败：${String(error)}` };
  }
}

/**
 * 脚本还在不在、比源码新不新。
 *
 * @param {string} path - 脚本路径。
 * @param {string} sourcePath - `.cs` 路径。
 * @returns {{present: boolean, fresh: boolean}} 状态。
 */
export function scriptState(path, sourcePath) {
  try {
    if (existsSync(path) !== true) return { present: false, fresh: false };
    if (existsSync(sourcePath) !== true) return { present: true, fresh: false };
    return { present: true, fresh: statSync(path).mtimeMs >= statSync(sourcePath).mtimeMs };
  } catch {
    return { present: false, fresh: false };
  }
}