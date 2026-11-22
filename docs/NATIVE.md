# 原生引擎：脚本 / EXE、发布、签名

这个插件有四个 C# 小引擎，负责 PowerShell 写不稳、或者编译成 EXE 才快的事。源码在 [`native/`](../native/)。
同一份 C# 可以**编译成 EXE**，也可以**在 PowerShell 里内存编译后直接跑**（下文「两种运行方式」）。

| 产物 | 源码 | 干什么 | 用它的功能 |
| --- | --- | --- | --- |
| `dshcw-capture.exe` | `CaptureEngine.cs` | 截屏、拼 2×2 宫格、写 JPEG | 屏幕陪看 |
| `dshcw-capture-ocr.exe` | 同上 + `OcrProbe.cs` | 同上，另带 WinRT OCR（读画面里的硬字幕） | 字幕 OCR |
| `dshcw-audio.exe` | `AudioEngine.cs` | WASAPI loopback 抓扬声器音轨 | ASR |
| `dshcw-watch.exe` | `WindowWatch.cs` | `SetWinEventHook` 盯前台窗口 | 窗口监测、专注模式 |

四个都不联网、不写注册表、不提权，只做上表里的事。源码全文都在仓库里，可逐行核对；
也能自己编一份和 Release 里的对比（见下文「自己编译」）。

## 两种运行方式：脚本 / EXE

**新机器第一次用到引擎时自动探一次，探到哪种就一直用哪种**（记在数据目录的 `engine-mode.json`）。

| 方式 | 怎么跑 | 谁会拦它 |
| --- | --- | --- |
| `script` | 把 `.cs` 嵌进 `.ps1`，`powershell.exe` 用 `Add-Type` **内存编译**后直接调入口，不产生独立二进制 | Smart App Control（SAC）**不拦脚本** —— 脚本跑在签过名的 `powershell.exe` 里 |
| `exe` | `csc.exe` 编成独立 EXE（6–20 KB） | Defender 的启发式不咬它，但 SAC 会拦**未签名**的二进制 |

两条腿的限制恰好互补，所以探测顺序是：

1. 先试**脚本**（拿截图引擎的 `-Probe` 当探针：它最像恶意脚本，也最快出结论）；
2. 脚本文件被删 / 跑不起来（Defender 咬了）→ 试**编译 EXE**；
3. EXE 一启动就挂（SAC 拦未签名二进制）→ 记成 `blocked`，界面在 OCR / ASR / 窗口监测
   三处写上「本机有 SAC，信得过就临时关掉」并给一个跳到设置的入口。

之后不再重复探测；用户把 SAC 关掉后，下次用到引擎会自动重探（`blocked` 不是永久状态）。

脚本为什么写成文件、不走 stdin：`powershell -Command -` 按控制台代码页读标准输入，
C# 里的中文注释会碎、编译必失败；所以脚本写进数据目录（带 UTF-8 BOM）。
这也正好给了要检测的失败信号：**文件被 Defender 删掉** → 下次启动直接判定脚本不可用，退回 EXE。

## 为什么需要签名

Windows 11 的 **智能应用控制（Smart App Control，SAC）** 只放行两类程序：

- 微软的 App Intelligence 判定为安全的；
- 由 **受信任根证书计划**里的 CA 签发证书签过名的。

它**不看**文件来源、不看路径、不看 Mark-of-the-Web，也**没有按应用放行的白名单**。
所以本机 `csc.exe` 当场编出来的 EXE 在开了 SAC 的机器上会被直接拦掉，
Windows 安全中心报「此应用的一部分已被阻止…因为我们无法确认谁发布了它」。

好消息是**关掉 SAC 是可逆的**：微软支持页写明，最近的 Windows 更新允许在 Windows 安全中心里把 Smart App Control 重新打开，不用重装系统。

插件对此的处理（`host/native-build.js`）：

1. 先读注册表判断 SAC 是否开着（`VerifiedAndReputablePolicyState`，0 关 / 1 强制 / 2 评估）；
2. **没开** → 照旧本机 `csc.exe` 编译，约 0.4 秒，不联网；
3. **开着** → 目前**没有签名产物可用**（SignPath 申请被拒，见 [SIGNING.md](SIGNING.md)），
   下载到的 Release 清单是 `"signed": false`，插件会拒收，直接退回本机编译，同样会被拦；
4. 于是在 OCR / ASR / 窗口监测 三处小字里说明原因，并给一个跳到
   「Windows 安全中心 → 应用和浏览器控制」的入口，关掉 SAC 即可恢复。

## Release 里有什么

一次发版（推 `v*` 标签）产出的资产：

```
dshcw-capture.exe
dshcw-capture-ocr.exe
dshcw-audio.exe
dshcw-watch.exe
native-manifest.json
```

`native-manifest.json` 是插件下载时用来校验的清单：

```json
{
  "version": "v0.3.0",
  "signed": false,
  "files": {
    "dshcw-capture.exe": "<sha256>",
    "...": "..."
  }
}
```

插件只认清单里列了、且哈希对得上的文件；对不上就不落盘，退回本机编译。
`signed` 是 CI 打的标记，告诉插件这批产物过没过代码签名。**目前没有签名渠道**
（SignPath 申请被拒），所以发出来的一律是 `false`；
**SAC 开着的机器直接拒收 `signed: false` 的清单**，因为未签名的文件下载下来也跑不起来，
不如当场退回本机编译、把「关掉 SAC」的提示显示出来。

## 怎么编出来的

`.github/workflows/build-native.yml`，`windows-latest`：

1. `actions/checkout` → `actions/setup-node`（Node 20）
2. `node native/build.mjs "$GITHUB_REF_NAME"`
3. 缺 WinRT 契约时，脚本从 NuGet 拉 `microsoft.windows.sdk.contracts` 并用 `tar.exe` 解压
   （不装 Windows SDK、不提权）
4. 用系统自带的 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` 逐个编译
5. 产物打包成 GitHub Actions artifact（未签名）
6. **SignPath** 提交签名请求，等它签完，把签好的产物取回来
7. 对**最终**（签名后）的文件重算 sha256，写 `native-manifest.json`
8. `gh release create/upload` 发版

第 2 步和插件在本机编译用的是**同一份代码**（`host/native-build.js` 的 `compileEngine`），
只把 `DSH_HOME` 指到工作目录，产物落到 `<DSH_HOME>/chat-widget/native/`。
没有第二套编译参数，也就不会两边编出不一样的东西。

签名由 [SignPath Foundation](https://signpath.org/) 提供（开源项目免费），
发布者显示为 `SignPath Foundation`。申请、配置与验收步骤见 [SIGNING.md](SIGNING.md)。

## 自己编译（验证用）

```bat
set DSH_HOME=%CD%\.native
node native\build.mjs v0.0.0-local
dir .native\chat-widget\native
```

四个 EXE 加一份清单会出现在 `%CD%\.native\chat-widget\native\`。
`csc.exe` 不保证可复现，所以**哈希和你下载到的那份不会一样**——这是正常的；
要判断"是不是同一份代码编的"，看的是源码，不是哈希。

## 相关文件

- `host/native-build.js` —— 检测 SAC、下载校验、本机编译、`nativeStatus()` 上报给界面
- `native/build.mjs` —— CI 入口
- `.github/workflows/build-native.yml` —— 构建 + 签名 + 发版
- `client.js` —— 三处小字里那段「联网拉取…失败」的提示与【SAC设置】链接