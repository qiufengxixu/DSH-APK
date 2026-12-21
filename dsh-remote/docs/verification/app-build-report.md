# DSH Remote Android APK 构建验证报告

- 生成时间：2026-11-28T02:24:25.950Z
- APK：`D:\dsh-apk-stage\dsh-remote-0.3.44.apk`
- 大小：71.69 MB，SHA-256：`14b79788bcbdba7fd50140b28894568d7f5ecf583bc1e06ec81dd658e6fa32fd`
- 包名：`-`，版本：-（code -）
- 启动 Activity：`-`
- 变体：unknown，JS bundle：assets/index.android.bundle ✅（5705483 bytes，sha256 07c02b39eb4d6a0f…）
- 明文 HTTP：android:usesCleartextTraffic = null
- ABIs：arm64-v8a；签名证书：-
- minSdk/targetSdk：- / -，badging native-code：-
- 结果：**FAIL** — pass 10 / fail 6 / warn 3

## 检查项

| # | 检查 | 结果 | 说明 |
|---|---|---|---|
| 1 | `apk.exists` | ✅ PASS | {"path":"D:\\dsh-apk-stage\\dsh-remote-0.3.44.apk","file":"dsh-remote-0.3.44.apk","variant":"unknown"} |
| 2 | `apk.size` | ✅ PASS | {"bytes":75170906,"mb":71.69} |
| 3 | `apk.sha256` | ✅ PASS | {"sha256":"14b79788bcbdba7fd50140b28894568d7f5ecf583bc1e06ec81dd658e6fa32fd"} |
| 4 | `apk.aapt2-available` | ⚠️ WARN | aapt2 not found (set ANDROID_HOME or pass --aapt2 D:\Android\Sdk\build-tools\36.0.0\aapt2.exe) |
| 5 | `apk.badging` | ❌ FAIL | aapt2 missing |
| 6 | `apk.package-name` | ❌ FAIL | package name is null, expected dev.dsh.remote |
| 7 | `apk.launcher-activity` | ❌ FAIL | no launchable-activity in badging |
| 8 | `apk.contents` | ✅ PASS | {"totalEntries":1322,"dex":["classes.dex"]} |
| 9 | `apk.js-bundle` | ✅ PASS | {"present":true} |
| 10 | `apk.native-abis` | ✅ PASS | {"abis":["arm64-v8a"]} |
| 11 | `apk.manifest-cleartext` | ❌ FAIL | aapt2 missing |
| 12 | `apk.signature` | ✅ PASS | {"note":"apksigner not found; skipped"} |
| 13 | `apk.extract` | ✅ PASS | {"extractDir":"C:\\Users\\PC\\Documents\\deepseek-harness\\default-workspace\\dsh-remote\\tools\\verify\\.apk-extract"} |
| 14 | `apk.js-bundle-size` | ✅ PASS | {"bytes":5705483,"sha256":"07c02b39eb4d6a0f9110d13feec8b142ec458ef665b1b1d9b8dbea794eea90b8","expected":null} |
| 15 | `app.icon.resources` | ❌ FAIL | aapt2 missing |
| 16 | `app.icon.densities` | ✅ PASS | {"densities":["mdpi","hdpi","xhdpi","xxhdpi","xxxhdpi"]} |
| 17 | `app.icon.adaptive-xml` | ⚠️ WARN | no anydpi-v26 adaptive icon xml for mipmap/ic_launcher |
| 18 | `app.icon.deepseek-foreground` | ⚠️ WARN | foreground icon file not found via resources.arsc |
| 19 | `app.icon.monochrome-alpha-mask` | ❌ FAIL | mipmap/ic_launcher_monochrome missing from resources.arsc |

## 图标资源

- 提取的图标（可直接打开检查 deepseek 图形）：无
- foreground SHA-256：`-`
- monochrome SHA-256：`-`

## APK 内容摘要

- 条目总数：1322
- dex：classes.dex
- mipmap launcher 图标：0 个
