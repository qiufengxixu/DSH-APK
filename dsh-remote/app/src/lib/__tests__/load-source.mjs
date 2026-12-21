import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Load the real store/transport while substituting only native storage and IO. */
export function sourceLoader(overrides = {}) {
  const cache = new Map();
  function load(name) {
    const file = resolve(root, name.endsWith('.ts') ? name : name + '.ts');
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const localRequire = (specifier) => {
      if (Object.hasOwn(overrides, specifier)) return overrides[specifier];
      if (specifier.startsWith('.')) return load(resolve(dirname(file), specifier));
      return require(specifier);
    };
    new Function('require', 'module', 'exports', code)(localRequire, module, module.exports);
    return module.exports;
  }
  return load;
}

/**
 * expo-file-system 的桩：真的包在 node 下加载不了（原生模块 + 无扩展名 import），
 * 而 store 现在会（经由 lib/archives）引用它。桩只需要「空文件系统」的行为：
 * 文件都不存在、写入丢弃、创建目录无动作 —— 于是档案代码走「没有档案」分支。
 */
export function stubExpoFileSystem() {
  const uriOf = (parts) => parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  class Directory {
    constructor(...parts) {
      this.uri = uriOf(parts);
    }
    create() {}
    list() {
      return [];
    }
  }
  class File {
    constructor(...parts) {
      this.uri = uriOf(parts);
    }
    get exists() {
      return false;
    }
    get size() {
      return 0;
    }
    create() {}
    async write() {}
    async text() {
      return '';
    }
    delete() {}
    async move() {}
  }
  const module = {
    Directory,
    File,
    Paths: { document: new Directory('file:///document') },
    EncodingType: { UTF8: 'utf8', Base64: 'base64' },
  };
  return module;
}
