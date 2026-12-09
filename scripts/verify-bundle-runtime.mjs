// 打包产物运行期依赖检查：核对 esbuild 目标架构，以及核心声明的 TOML 解析器与许可文件。
// 只读检查 bundle 资源，不执行被检查的二进制；参数为目标根目录（含 watch-core）。
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('用法: node scripts/verify-bundle-runtime.mjs <含 watch-core 的目录>');
  process.exit(2);
}

// esbuild 按 process.platform / os.arch() 选包，宿主架构与安装包目标必须一致。
function expectedEsbuildPackage(platform, arch) {
  const keys = {
    'darwin arm64': '@esbuild/darwin-arm64',
    'darwin x64': '@esbuild/darwin-x64',
    'linux x64': '@esbuild/linux-x64',
    'linux arm64': '@esbuild/linux-arm64',
    'win32 x64': '@esbuild/win32-x64',
    'win32 arm64': '@esbuild/win32-arm64',
  };
  return keys[`${platform} ${arch}`] ?? null;
}

const rawTarget = process.argv[3] ?? process.platform + '/' + process.arch;
const targetParts = rawTarget.split('/');
// 显式 target 必须是恰好两段、去掉首尾空白后都非空；整段或某一段带空白、重复斜杠都不能
// 落到「未登记平台」的 note 分支静默通过。日志与报告保留原文，便于看出用户输入了什么。
const validTarget = targetParts.length === 2 && targetParts.every((part) => part.trim().length > 0) &&
  targetParts.every((part) => part === part.trim());
const [platform, arch] = validTarget ? targetParts : [];
const wanted = validTarget ? expectedEsbuildPackage(platform, arch) : null;
const inner = path.join(root, 'watch-core');
const core = await existsDirectory(path.join(inner, 'node_modules')) ? inner : root;
const esbuildRoot = path.join(core, 'node_modules', 'esbuild');
const optionalRoot = path.join(core, 'node_modules', '@esbuild');
const problems = [];
if (!validTarget) {
  problems.push(`target 格式错误：${JSON.stringify(rawTarget)}；应为 platform/arch（如 darwin/arm64、linux/x64），两段都不能有空白`);
}
const facts = {};

async function existsDirectory(p) {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

function hasVersion(value) {
  return typeof value === 'string' && value.trim() !== '';
}

try {
  const version = JSON.parse(await readFile(path.join(esbuildRoot, 'package.json'), 'utf8'))?.version;
  facts.esbuildVersion = hasVersion(version) ? version : null;
  if (!facts.esbuildVersion) problems.push('esbuild/package.json 缺少有效的 version 字段');
  // `watch --version` / `doctor` 经 src/core/watch-version.ts 读 watch-core/package.json；
  // 打包资源漏了它，安装包就只能报「未知版本」（0.1.26 修复）。
  try {
    const corePackage = JSON.parse(await readFile(path.join(core, 'package.json'), 'utf8'));
    const coreVersion = corePackage.version;
    facts.corePackageVersion = typeof coreVersion === 'string' ? coreVersion : null;
    if (typeof coreVersion !== 'string') problems.push('watch-core/package.json 缺少 version 字段');
    // 历史安装包可能没有该依赖；声明过就必须随包交付，不能依赖构建机的 node_modules。
    const expectedTomlVersion = corePackage.dependencies?.['smol-toml'];
    if (expectedTomlVersion) {
      try {
        const tomlRoot = path.join(core, 'node_modules', 'smol-toml');
        const tomlPackage = JSON.parse(await readFile(path.join(tomlRoot, 'package.json'), 'utf8'));
        facts.tomlVersion = tomlPackage.version;
        if (tomlPackage.version !== expectedTomlVersion) problems.push('smol-toml 版本与 watch-core 声明的固定版本不一致');
        for (const filename of ['dist/index.js', 'LICENSE']) {
          if (!(await stat(path.join(tomlRoot, filename))).isFile()) problems.push(`smol-toml/${filename} 不是普通文件`);
        }
      } catch (error) {
        problems.push(`smol-toml 运行期依赖或许可文件不完整：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    problems.push(`缺少 watch-core/package.json（运行期 --version / doctor 会报未知版本）：${error instanceof Error ? error.message : String(error)}`);
  }
  // Rust 桥在打包态需要 watch-core/src/cli.ts 与 tsx 的命令包装器和直启加载器
  // （desktop/src-tauri/src/lib.rs 的 run_cli_json）：只核对 esbuild / smol-toml 时，
  // 资源映射被改名也能通过发布门禁，安装后每次调用都报「找不到 CLI」或「请先 npm install」。
  for (const [label, relative] of [
    ['watch-core/src/cli.ts', 'src/cli.ts'],
    ['watch-core/node_modules/tsx/dist/cli.mjs', 'node_modules/tsx/dist/cli.mjs'],
    ['watch-core/node_modules/tsx/dist/loader.mjs', 'node_modules/tsx/dist/loader.mjs'],
  ]) {
    try {
      const info = await stat(path.join(core, relative));
      if (!info.isFile() || info.size === 0) problems.push(`${label} 不是非空普通文件`);
    } catch (error) {
      problems.push(`缺少 ${label}（桌面端启动核心必需）：${error.code ?? '未知错误'}`);
    }
  }
  const bins = await readdir(path.join(esbuildRoot, 'bin')).catch(() => []);
  facts.esbuildBinEntries = bins;
  const packages = await readdir(optionalRoot).catch(() => []);
  facts.optionalPackages = packages.sort();
  // esbuild 的 lib/main.js 在运行期解析 @esbuild/<platform>/bin/esbuild，
  // 但 npm 装依赖时按安装机架构选择；交叉构建必须显式补装目标包。
  if (wanted) {
    const shortName = wanted.replace('@esbuild/', '');
    const platformRoot = path.join(optionalRoot, shortName);
    if (!packages.includes(shortName)) {
      problems.push(`缺少目标架构依赖 ${wanted}（存在: ${facts.optionalPackages.join(', ') || '无'}）`);
    } else {
      const executable = platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
      facts.esbuildExecutable = null;
      try {
        const info = await stat(path.join(platformRoot, executable));
        if (!info.isFile() || info.size === 0) {
          problems.push(`${wanted}/${executable} 不是非空普通文件`);
        } else {
          facts.esbuildExecutable = executable;
        }
      } catch (error) {
        const reason = error.code === 'ENOENT' ? '缺少可执行文件' : '无法检查可执行文件';
        problems.push(`${wanted} ${reason}（${executable}；${error.code ?? '未知错误'}）`);
      }
      // 交叉构建补装的平台包必须与 esbuild 的 JS 主包版本一致。
      try {
        const platformVersion = JSON.parse(await readFile(path.join(platformRoot, 'package.json'), 'utf8'))?.version;
        facts.esbuildPlatformVersion = hasVersion(platformVersion) ? platformVersion : null;
        if (!facts.esbuildPlatformVersion) {
          problems.push(`${wanted}/package.json 缺少有效的 version 字段`);
        } else if (facts.esbuildVersion && platformVersion !== version) {
          problems.push(`${wanted} 版本 ${JSON.stringify(platformVersion)} 与 esbuild ${JSON.stringify(version)} 不一致`);
        }
      } catch (error) {
        problems.push(`${wanted} 缺少或无法读取平台包 package.json：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const downloaded = (await readdir(path.join(esbuildRoot, 'lib')).catch(() => [])).filter((name) => name.startsWith('downloaded-'));
  facts.downloadedFallbacks = downloaded;
  if (validTarget && !wanted) {
    facts.note = `未登记平台 ${rawTarget}：只记录现有包，无法判断运行期可执行文件`;
  }
} catch (error) {
  problems.push(`读取 esbuild 运行期依赖失败：${error instanceof Error ? error.message : String(error)}`);
}

const report = { target: rawTarget, expectedPackage: wanted, ...facts, problems };
console.log(JSON.stringify(report, null, 2));
if (problems.length) process.exit(1);
