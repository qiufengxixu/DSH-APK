#!/usr/bin/env node
/**
 * 把最新构建的 APK / 插件包自动发布到 GitHub Releases。
 *
 * 用法（在项目根目录，git push 之后运行）：
 *   node dsh-remote/tools/dev/publish-release.mjs            # 创建或更新 Release 并上传
 *   node dsh-remote/tools/dev/publish-release.mjs --dry-run  # 只打印将要上传的内容
 *
 * 自动识别：
 *   - App 版本：项目根目录里版本号最大的 `dsh-remote-<x.y.z>.apk`
 *   - 插件：总是从当前 `dsh-remote/plugin` 源码重新 npm pack，
 *     版本取 `dsh-remote/plugin/package.json` 的 version
 *   - Release：tag 为 `v<App 版本>`；已存在则更新说明并替换同名附件，不存在则新建
 *   - 校验文件：自动生成 SHA256SUMS.txt 一并上传
 *
 * 凭据：使用本机 `git credential fill` 已登录的 GitHub 账号（也可用环境变量 GITHUB_TOKEN）。
 */
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DRY_RUN = process.argv.includes('--dry-run');

function fail(message) {
  console.error('✖ ' + message);
  process.exit(1);
}

function cmpSemver(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
}

function credentialToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT,
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const token = /^password=(.+)$/m.exec(out)?.[1]?.trim();
    if (token) return token;
  } catch {}
  fail('拿不到 GitHub 凭证：请先在浏览器完成 GitHub 登录（git push 能成功就说明已登录），或设置环境变量 GITHUB_TOKEN。');
}

function repoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  let remote = '';
  try {
    remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {}
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
  if (!match) fail('找不到 GitHub 仓库地址（git remote get-url origin 不是 github.com）。');
  return `${match[1]}/${match[2]}`;
}

// ---------- 1. 找到最新版本的产物 ----------

const apkCandidates = readdirSync(ROOT)
  .map((name) => {
    const m = /^dsh-remote-(\d+\.\d+\.\d+)\.apk$/.exec(name);
    return m ? { name, version: m[1], file: join(ROOT, name) } : null;
  })
  .filter(Boolean)
  .sort((a, b) => cmpSemver(a.version, b.version));

if (apkCandidates.length === 0) fail('项目根目录没有找到 dsh-remote-<版本>.apk（先构建 APK 并放到根目录）。');
const apk = apkCandidates[apkCandidates.length - 1];
const appVersion = apk.version;

const pluginPackage = JSON.parse(readFileSync(join(ROOT, 'dsh-remote/plugin/package.json'), 'utf8'));
const pluginVersion = pluginPackage.version;
const tgzName = `dsh-remote-harness-${pluginVersion}.tgz`;
const packDir = mkdtempSync(join(tmpdir(), 'dsh-publish-pack-'));
const tgzFile = join(packDir, tgzName);
// Clean up even when fail()/process.exit() runs.
process.on('exit', () => rmSync(packDir, { recursive: true, force: true }));

console.log(`· 正在从当前插件源码重新打包 ${tgzName}…`);
try {
  execSync(`npm pack ./dsh-remote/plugin --pack-destination "${packDir}"`, { cwd: ROOT, stdio: 'inherit' });
} catch {
  fail('打包插件失败：请确认 npm 可用，并手动运行 npm pack ./dsh-remote/plugin 后再试。');
}
if (!existsSync(tgzFile)) fail(`npm pack 之后仍找不到 ${tgzFile}。`);

const tag = `v${appVersion}`;
const apkName = apk.name;
const apkSha = sha256(apk.file);
const tgzSha = sha256(tgzFile);
const sumsText =
  `# DSH Remote 交付包（App ${appVersion} / 插件 ${pluginVersion}）\n` +
  `${apkSha}  ${apkName}\n` +
  `${tgzSha}  ${tgzName}\n`;

const ownerRepo = repoSlug();
const [owner, repo] = ownerRepo.split('/');
const docsBase = `https://github.com/${owner}/${repo}/blob/main`;

const releaseName = `DSH Remote ${appVersion}（App ${appVersion} + 插件 ${pluginVersion}）`;
const releaseBody = [
  '## 下载',
  '',
  `- **${apkName}** —— 手机 App（Android 8.0+，arm64-v8a；覆盖安装即可，同一签名不用卸载）`,
  `- **${tgzName}** —— 电脑端 Host 插件（安装/更新后重启 DSH）`,
  '- **SHA256SUMS.txt** —— 校验值',
  '',
  '## 安装',
  '',
  `步骤见仓库的 [安装说明](${docsBase}/安装说明.md)；给 AI 助手看的执行清单见 [安装说明 · AI 版](${docsBase}/安装说明-AI版.md)。`,
  '',
  '## 校验值',
  '',
  `- ${apkName}：${apkSha}`,
  `- ${tgzName}：${tgzSha}`,
].join('\n');

console.log(`· 仓库：${ownerRepo}`);
console.log(`· App 版本：${appVersion}（${apkName}，${readFileSync(apk.file).length} 字节）`);
console.log(`· 插件版本：${pluginVersion}（${tgzName}，已从当前源码重新打包）`);
console.log(`· Release：${tag}（${releaseName}）`);

if (DRY_RUN) {
  console.log('· --dry-run：不调用 GitHub API。将会创建/更新 Release 并上传：');
  console.log('    - ' + apkName);
  console.log('    - ' + tgzName);
  console.log('    - SHA256SUMS.txt');
  console.log(sumsText.trim());
  process.exit(0);
}

// ---------- 2. 调用 GitHub API ----------

const token = credentialToken();
const headers = {
  Authorization: `Bearer ${token}`,
  'User-Agent': 'dsh-remote-publish-release',
  Accept: 'application/vnd.github+json',
};

async function github(pathname, init = {}) {
  const response = await fetch('https://api.github.com' + pathname, {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = new Error(`GitHub API ${init.method ?? 'GET'} ${pathname} -> HTTP ${response.status} ${text.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

// 找已有 Release（按 tag），没有就新建
let release = null;
try {
  release = await github(`/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`);
} catch (error) {
  if (error.status !== 404) throw error;
}
if (release) {
  release = await github(`/repos/${owner}/${repo}/releases/${release.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: releaseName, body: releaseBody }),
  });
  console.log(`· 已存在 Release ${tag}（id=${release.id}），已更新说明，准备替换附件`);
} else {
  release = await github(`/repos/${owner}/${repo}/releases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: 'main',
      name: releaseName,
      body: releaseBody,
      draft: false,
      prerelease: false,
      make_latest: 'true',
    }),
  });
  console.log(`· 已创建 Release ${tag}（id=${release.id}）`);
}

// 上传附件（同名旧附件先删掉再传，保证上传的一定是最新文件）
const work = mkdtempSync(join(tmpdir(), 'dsh-publish-'));
const sumsFile = join(work, 'SHA256SUMS.txt');
writeFileSync(sumsFile, sumsText, 'utf8');

const uploads = [
  { name: apkName, file: apk.file },
  { name: tgzName, file: tgzFile },
  { name: 'SHA256SUMS.txt', file: sumsFile },
];

// 清掉旧版本的附件（例如同一 Release 里上次上传的旧版插件 tgz），只留本次要上传的。
const firstAssets = await github(`/repos/${owner}/${repo}/releases/${release.id}/assets?per_page=100`);
const keepNames = new Set(uploads.map((item) => item.name));
for (const asset of firstAssets) {
  const isOurFamily = /^dsh-remote-.*\.apk$/.test(asset.name) || /^dsh-remote-harness-.*\.tgz$/.test(asset.name);
  if (!keepNames.has(asset.name) && (isOurFamily || asset.name === 'SHA256SUMS.txt')) {
    await github(`/repos/${owner}/${repo}/releases/assets/${asset.id}`, { method: 'DELETE' });
    console.log(`  · 删除旧版本附件：${asset.name}`);
  }
}

async function deleteAssetIfExists(name) {
  const assets = await github(`/repos/${owner}/${repo}/releases/${release.id}/assets?per_page=100`);
  for (const asset of assets) {
    if (asset.name === name) {
      await github(`/repos/${owner}/${repo}/releases/assets/${asset.id}`, { method: 'DELETE' });
      console.log(`  · 删除同名旧附件：${name}`);
    }
  }
}

async function uploadAsset(name, file) {
  const body = readFileSync(file);
  const url = `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/octet-stream' },
    body,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`上传 ${name} 失败：HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  const asset = await response.json();
  console.log(`  ✔ 已上传：${asset.name}（${asset.size} 字节，状态 ${asset.state}）`);
  return asset;
}

try {
  for (const item of uploads) {
    await deleteAssetIfExists(item.name);
    await uploadAsset(item.name, item.file);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(packDir, { recursive: true, force: true });
}

console.log(`\n完成：https://github.com/${owner}/${repo}/releases/tag/${tag}`);
