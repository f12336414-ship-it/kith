import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs']);
const MEMORY_CODE_EXTENSIONS = new Set(['.ts', '.js', '.mjs']);
const MAX_FILE_LINES = 300;
const MAX_KERNEL_LINES = 800;
const MAX_WATCHDOG_LINES = 80;
const MAX_SIBLING_STATEMENTS_PER_LINE = 2;
const RUNTIME_FS_ALLOWLIST = new Set(['runtime/doctor.ts']);
const NO_NOTIFIER_BUSINESS_MODULES = new Set([
  'runtime/discovery-creation.ts',
  'runtime/discovery-research.ts',
  'runtime/discovery-review.ts',
  'runtime/workstreams/event-router.ts',
  'runtime/workstreams/event-settlement.ts',
  'runtime/workstreams/monitor-coordinator.ts',
]);
const NO_HARDCODED_OPS_MODULES = new Set([
  'runtime/permissions/permission-policy.ts',
  'runtime/memory/constraint-compaction.ts',
  'runtime/memory/constraint-parser.ts',
  'runtime/discovery-creation.ts',
]);
const WAIT_WRITE_ALLOWLIST = new Set([
  'runtime/workstreams/workstream-state-machine.ts',
  'runtime/workstreams/workstream-step-commit.ts',
  'runtime/workstreams/workstream-service.ts',
  'runtime/workstreams/workstream-mapper.ts',
  'runtime/workstreams/workstream-protocol.ts',
]);
const BANNED_OPS_LITERALS_RE = /blog-csdn-comments|blog-cnblogs-comments|blog-juejin-comments|\bdouyin-ops\b|甲模|乙模|用甲|用乙/i;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function countLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function collectSourceFiles(dir, extensions = CODE_EXTENSIONS) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath, extensions));
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

function checkSiblingStatements(sf, node, fileLabel, violations) {
  if (!(ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node))) return;
  const byLine = new Map();
  for (const st of node.statements) {
    if (ts.isEmptyStatement(st)) continue;
    const line = sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
    byLine.set(line, (byLine.get(line) || 0) + 1);
  }
  for (const [line, count] of byLine) {
    if (count > MAX_SIBLING_STATEMENTS_PER_LINE) {
      violations.push({
        file: fileLabel,
        rule: 'max-statements-per-line',
        message: `line ${line} packs ${count} sibling statements (max ${MAX_SIBLING_STATEMENTS_PER_LINE})`,
      });
    }
  }
}

function checkMemoryService(rootDir, violations) {
  const memorySrcDir = path.join(rootDir, 'services', 'memory', 'src');
  if (!fs.existsSync(memorySrcDir)) return 0;

  const files = collectSourceFiles(memorySrcDir, MEMORY_CODE_EXTENSIONS);
  const graph = new Map();

  for (const file of files) {
    const rel = toPosix(path.relative(memorySrcDir, file));
    const fileLabel = `services/memory/src/${rel}`;
    const content = fs.readFileSync(file, 'utf8');
    const lines = countLines(content);

    if (lines > MAX_FILE_LINES) {
      violations.push({
        file: fileLabel,
        rule: 'max-file-lines',
        message: `${lines} lines exceeds limit of ${MAX_FILE_LINES}`,
      });
    }

    const imports = new Set();
    graph.set(`services/memory/src/${rel.replace(/\.(ts|js|mjs)$/, '')}`, { file: fileLabel, imports });
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const spec = importedModule(node);
      if (spec && ts.isStringLiteralLike(spec)) {
        const targetSpec = spec.text;
        if (targetSpec.startsWith('node:')) {
          // Built-in Node.js modules are allowed.
        } else if (targetSpec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), targetSpec);
          const targetRel = toPosix(path.relative(memorySrcDir, resolved));
          if (targetRel.startsWith('..') || path.isAbsolute(targetRel)) {
            violations.push({
              file: fileLabel,
              rule: 'dependency-direction',
              message: `escapes services/memory/src/ boundary (${targetSpec})`,
            });
          } else {
            imports.add(`services/memory/src/${targetRel.replace(/\.(ts|js|mjs)$/, '')}`);
          }
        } else {
          violations.push({
            file: fileLabel,
            rule: 'no-external-packages',
            message: `services/memory/src/ must have zero external npm dependencies (found '${targetSpec}')`,
          });
        }
      }
      checkSiblingStatements(sf, node, fileLabel, violations);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  checkCycles(graph, violations);
  return files.length;
}

function importedModule(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
    return node.arguments[0];
  }
}

function checkCycles(graph, violations) {
  const visited = new Set();
  const stack = [];
  function visit(id) {
    const start = stack.indexOf(id);
    if (start >= 0) {
      const cycle = [...stack.slice(start), id].join(' -> ');
      violations.push({ file: graph.get(id).file, rule: 'dependency-cycle', message: cycle });
      return;
    }
    if (visited.has(id) || !graph.has(id)) return;
    visited.add(id);
    stack.push(id);
    for (const dep of graph.get(id).imports) visit(dep);
    stack.pop();
  }
  for (const id of graph.keys()) visit(id);
}

function classifySrcPath(relPosix) {
  const parts = relPosix.split('/');
  if (parts[0] === 'main.ts' || parts[0] === 'main.js' || parts[0] === 'main.mjs') {
    return { layer: 'main', sub: null, parts };
  }
  const top = parts[0];
  if (['contracts', 'kernel', 'domain', 'runtime', 'adapters', 'wiring', 'watchdog'].includes(top)) {
    return { layer: top, sub: parts[1] ?? null, parts };
  }
  return { layer: 'unknown', sub: null, parts };
}

function resolveImportTarget(srcDir, fromFile, spec) {
  if (spec.startsWith('node:')) return { kind: 'node', spec };
  if (spec.startsWith('.')) {
    const resolved = path.resolve(path.dirname(fromFile), spec);
    const rel = toPosix(path.relative(srcDir, resolved));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return { kind: 'outside_src', spec, rel };
    }
    const cleanRel = rel.replace(/\.(ts|tsx|js|mjs)$/, '');
    return { kind: 'internal', spec, rel: cleanRel, info: classifySrcPath(cleanRel) };
  }
  if (spec.startsWith('src/')) {
    const cleanRel = spec.slice(4).replace(/\.(ts|tsx|js|mjs)$/, '');
    return { kind: 'internal', spec, rel: cleanRel, info: classifySrcPath(cleanRel) };
  }
  return { kind: 'package', spec };
}

function isAllowedDependency(sourceInfo, sourceRel, target) {
  if (target.kind === 'outside_src') {
    return `escapes src/ boundary (${target.spec})`;
  }

  if (target.kind === 'package') {
    const pkg = target.spec;
    if (sourceInfo.layer === 'runtime') {
      if (pkg === 'child_process') {
        return { rule: 'no-runtime-child-process', message: `runtime/ must not import '${pkg}' (use SandboxPort)` };
      }
      if ((pkg === 'fs' || pkg === 'fs/promises') && !RUNTIME_FS_ALLOWLIST.has(toPosix(sourceRel))) {
        return { rule: 'no-runtime-fs', message: `runtime/ must not import '${pkg}' directly (use Memory/Storage ports)` };
      }
    }
    if ((pkg === 'better-sqlite3' || pkg.startsWith('better-sqlite3/')) &&
        !(sourceInfo.layer === 'adapters' && sourceInfo.sub === 'storage')) {
      return `SQLite isolation: only src/adapters/storage/ may import '${pkg}'`;
    }
    if (sourceInfo.layer === 'adapters' && sourceInfo.parts[1] === 'engines' &&
        sourceInfo.parts[2] === 'acp' && pkg.toLowerCase().includes('opensandbox')) {
      return `ACP/Sandbox isolation: adapters/engines/acp must not import '${pkg}'`;
    }
    if (sourceInfo.layer === 'contracts') {
      return `contracts/ must have zero external dependencies (found '${pkg}')`;
    }
    if (sourceInfo.layer === 'kernel') {
      return `kernel/ may only import contracts/ and node:* (found '${pkg}')`;
    }
    if (sourceInfo.layer === 'watchdog') {
      return `watchdog/ may only import node:* (found '${pkg}')`;
    }
    if (sourceInfo.layer === 'domain' || sourceInfo.layer === 'runtime') {
      if (pkg === 'zod' || pkg.startsWith('zod/')) return null;
      return `${sourceInfo.layer}/ must not import third-party SDK '${pkg}'`;
    }
    if (sourceInfo.layer === 'main' || sourceInfo.layer === 'wiring') {
      return `${sourceInfo.layer}/ should only wire src/ layers and node:* (found '${pkg}')`;
    }
    return null;
  }

  if (target.kind === 'node') {
    if (sourceInfo.layer === 'contracts') {
      return `contracts/ must have zero dependencies including '${target.spec}'`;
    }
    if (target.spec === 'node:sqlite' && !(sourceInfo.layer === 'adapters' && sourceInfo.sub === 'storage')) {
      return `SQLite isolation: only src/adapters/storage/ may import '${target.spec}'`;
    }
    if (sourceInfo.layer === 'runtime') {
      if (target.spec === 'node:child_process') {
        return { rule: 'no-runtime-child-process', message: `runtime/ must not import '${target.spec}' (use SandboxPort)` };
      }
      if ((target.spec === 'node:fs' || target.spec === 'node:fs/promises') && !RUNTIME_FS_ALLOWLIST.has(toPosix(sourceRel))) {
        return { rule: 'no-runtime-fs', message: `runtime/ must not import '${target.spec}' directly (use Memory/Storage ports)` };
      }
    }
    return null;
  }

  const t = target.info;
  if (t.layer === 'unknown') {
    return `imports unknown top-level src path '${target.rel}'`;
  }

  switch (sourceInfo.layer) {
    case 'main':
      return null;
    case 'wiring':
      return t.layer === 'watchdog' ? `wiring/ cannot import ${t.layer}/` : null;
    case 'contracts':
      return t.layer === 'contracts' ? null : `contracts/ cannot import ${t.layer}/`;
    case 'kernel':
      return (t.layer === 'contracts' || t.layer === 'kernel')
        ? null
        : `kernel/ cannot import ${t.layer}/`;
    case 'domain':
      if (t.layer === 'contracts' || t.layer === 'kernel') return null;
      if (t.layer === 'domain' && t.sub && t.sub === sourceInfo.sub) return null;
      if (t.layer === 'domain') {
        return `domain/${sourceInfo.sub ?? '?'} cannot directly import domain/${t.sub ?? '?'} (use contracts/)`;
      }
      return `domain/ cannot import ${t.layer}/`;
    case 'runtime':
      return ['contracts', 'kernel', 'domain', 'runtime'].includes(t.layer)
        ? null
        : `runtime/ cannot import ${t.layer}/`;
    case 'adapters':
      if (t.layer === 'contracts') return null;
      if (t.layer === 'adapters') {
        if (sourceInfo.parts[1] === 'engines' && sourceInfo.parts[2] === 'acp' &&
            t.sub === 'sandbox') {
          return `adapters/engines/acp cannot directly import adapters/sandbox (use SandboxPort)`;
        }
        if (t.sub === sourceInfo.sub) return null;
        return `adapters/${sourceInfo.sub ?? '?'} cannot cross-import adapters/${t.sub ?? '?'}`;
      }
      return `adapters/ cannot import ${t.layer}/ (wire via contracts/ in main.ts)`;
    case 'watchdog':
      return t.layer === 'watchdog' ? null : `watchdog/ cannot import ${t.layer}/`;
    default:
      return `file at '${sourceRel}' is outside recognized architecture layers`;
  }
}

export function checkArchitecture(rootDir = process.cwd()) {
  const srcDir = path.join(rootDir, 'src');
  const violations = [];
  let filesChecked = 0;
  let kernelLines = 0;
  let watchdogLines = 0;

  if (fs.existsSync(srcDir)) {
    const files = collectSourceFiles(srcDir);
    filesChecked = files.length;
    const graph = new Map();

    for (const file of files) {
      const rel = toPosix(path.relative(srcDir, file));
      const info = classifySrcPath(rel);
      const content = fs.readFileSync(file, 'utf8');
      const lines = countLines(content);

      if (info.layer === 'unknown') {
        violations.push({ file: `src/${rel}`, rule: 'layer-layout', message: 'file is outside recognized src/ layers' });
      }
      if (lines > MAX_FILE_LINES) {
        violations.push({
          file: `src/${rel}`,
          rule: 'max-file-lines',
          message: `${lines} lines exceeds limit of ${MAX_FILE_LINES}`,
        });
      }
      if (info.layer === 'kernel') kernelLines += lines;
      if (info.layer === 'watchdog') watchdogLines += lines;

      const imports = new Set();
      graph.set(rel.replace(/\.(ts|tsx|js|mjs)$/, ''), { file: `src/${rel}`, imports });
      function checkImport(spec) {
        const target = resolveImportTarget(srcDir, file, spec);
        if (target.kind === 'internal') imports.add(target.rel);
        const err = isAllowedDependency(info, rel, target);
        if (err) {
          const rule = typeof err === 'string' ? 'dependency-direction' : err.rule;
          const message = typeof err === 'string' ? err : err.message;
          violations.push({ file: `src/${rel}`, rule, message });
        }
      }

      const relPosix = toPosix(rel);
      const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
      const visit = (node) => {
        const spec = importedModule(node);
        if (spec && ts.isStringLiteralLike(spec)) checkImport(spec.text);
        if (info.layer === 'runtime' && relPosix !== 'runtime/tasks/task-store-service.ts' &&
            ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'create') {
          const recv = node.expression.expression;
          const propName = ts.isPropertyAccessExpression(recv) ? recv.name.text : ts.isIdentifier(recv) ? recv.text : '';
          if (propName === 'taskRepo' || propName === 'tasksRepo') {
            violations.push({
              file: `src/${rel}`,
              rule: 'no-raw-task-create',
              message: 'runtime/ must admit tasks via TaskStoreService.dispatchTask instead of raw taskRepo.create()',
            });
          }
        }
        if (info.layer === 'domain' || NO_NOTIFIER_BUSINESS_MODULES.has(relPosix)) {
          if (ts.isImportSpecifier(node) && node.name.text === 'NotifierPort') {
            violations.push({
              file: `src/${rel}`,
              rule: 'no-im-notifier-in-business',
              message: 'business module must not import NotifierPort directly (use NoticeDelivery / ProactiveEngine)',
            });
          }
          if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'notify') {
            violations.push({
              file: `src/${rel}`,
              rule: 'no-im-notifier-in-business',
              message: 'business module must not call .notify() directly (use NoticeDelivery / ProactiveEngine)',
            });
          }
        }
        if (info.layer === 'runtime' && !WAIT_WRITE_ALLOWLIST.has(relPosix) &&
            ((ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'waitFor') ||
              (ts.isShorthandPropertyAssignment(node) && node.name.text === 'waitFor'))) {
          violations.push({
            file: `src/${rel}`,
            rule: 'no-scattered-workstream-wait-write',
            message: 'runtime/ must mutate workstream waitFor via workstream-state-machine.ts',
          });
        }
        if (NO_HARDCODED_OPS_MODULES.has(relPosix) && ts.isStringLiteralLike(node) && BANNED_OPS_LITERALS_RE.test(node.text)) {
          violations.push({
            file: `src/${rel}`,
            rule: 'no-hardcoded-ops-in-core',
            message: `forbidden hardcoded operational/test literal "${node.text}" in core module`,
          });
        }
        checkSiblingStatements(sf, node, `src/${rel}`, violations);
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    checkCycles(graph, violations);
    if (kernelLines > MAX_KERNEL_LINES) {
      violations.push({
        file: 'src/kernel/',
        rule: 'max-kernel-lines',
        message: `${kernelLines} total lines exceeds budget of ${MAX_KERNEL_LINES}`,
      });
    }
    if (watchdogLines > MAX_WATCHDOG_LINES) {
      violations.push({
        file: 'src/watchdog/',
        rule: 'max-watchdog-lines',
        message: `${watchdogLines} total lines exceeds budget of ${MAX_WATCHDOG_LINES}`,
      });
    }
  }

  const memoryFilesChecked = checkMemoryService(rootDir, violations);

  return {
    ok: violations.length === 0,
    filesChecked,
    memoryFilesChecked,
    kernelLines,
    watchdogLines,
    violations,
  };
}

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const result = checkArchitecture(process.cwd());
  if (!result.ok) {
    console.error(`Architecture check failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations) {
      console.error(`- [${v.rule}] ${v.file}: ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Architecture check passed (${result.filesChecked} src file(s), memory=${result.memoryFilesChecked} file(s), kernel=${result.kernelLines}/${MAX_KERNEL_LINES} lines, watchdog=${result.watchdogLines}/${MAX_WATCHDOG_LINES} lines).`
  );
}
