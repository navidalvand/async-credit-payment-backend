/**
 * Static contract checks. Parse TypeScript without starting Nest or touching external services.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Check the source module graph without opening database or broker connections.
const root = path.join(__dirname, '../src');
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file) : file.endsWith('.ts') ? [file] : [];
  });
}
const files = walk(root).map((file) => ({
  file,
  ast: ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true),
}));
const classes = files.flatMap(({ file, ast }) => ast.statements
  .filter(ts.isClassDeclaration).map((node) => ({ file, node, name: node.name.text })));
function decorator(node, name) {
  return (ts.getDecorators(node) || []).map((d) => d.expression)
    .find((d) => ts.isCallExpression(d) && d.expression.getText() === name);
}
function entries(module, key) {
  const value = decorator(module.node, 'Module').arguments[0].properties
    .find((p) => p.name?.getText() === key)?.initializer;
  return value ? value.elements.map((n) => n.getText()) : [];
}
const modules = new Map(classes.filter((c) => decorator(c.node, 'Module')).map((c) => [c.name, c]));
const providers = (m) => entries(m, 'providers').map((p) => p.includes('useClass: AuthGuard') ? 'AuthGuard' : p);
function closure(name, active = new Set()) {
  assert.ok(!active.has(name), `Circular module dependency: ${name}`);
  const module = modules.get(name);
  assert.ok(module, `Missing module ${name}`);
  const next = new Set([...active, name]);
  return new Set([name, ...entries(module, 'imports').flatMap((n) => [...closure(n, next)])]);
}

test('all relative imports resolve and TypeScript parses without syntax errors', () => {
  for (const { file, ast } of files) {
    assert.equal(ast.parseDiagnostics.length, 0, file);
    for (const node of ast.statements.filter(ts.isImportDeclaration)) {
      const specifier = node.moduleSpecifier.text;
      if (specifier.startsWith('.')) {
        assert.ok(fs.existsSync(path.resolve(path.dirname(file), `${specifier}.ts`)), `${file}: ${specifier}`);
      }
    }
  }
});

test('feature modules have acyclic imports and visible constructor dependencies', () => {
  for (const [name, module] of modules) {
    closure(name);
    const own = providers(module);
    const visible = new Set([...own, ...entries(module, 'imports').flatMap((n) => entries(modules.get(n), 'exports')), 'Reflector']);
    for (const exported of entries(module, 'exports')) assert.ok(own.includes(exported), `${name} exports undeclared provider ${exported}`);
    for (const component of [...own, ...entries(module, 'controllers')]) {
      const cls = classes.find((c) => c.name === component);
      assert.ok(cls, `Missing provider/controller: ${component}`);
      const ctor = cls.node.members.find(ts.isConstructorDeclaration);
      for (const param of ctor?.parameters || []) {
        assert.ok(visible.has(param.type.getText()), `${name}: ${component} cannot inject ${param.type.getText()}`);
      }
    }
  }
});

test('API and worker composition roots isolate HTTP auth and payment execution', () => {
  const api = closure('AppModule');
  const worker = closure('WorkerModule');
  assert.deepEqual([...api].sort(), ['AccountsModule', 'AdminUiModule', 'AppModule', 'AuthModule', 'DatabaseModule', 'HealthModule', 'PaymentsModule', 'RedisModule', 'ReportsModule'].sort());
  assert.deepEqual([...worker].sort(), ['DatabaseModule', 'PaymentProcessingModule', 'WorkerModule'].sort());
  assert.ok(entries(modules.get('AuthModule'), 'providers').some((p) => p.includes('provide: APP_GUARD')));
  for (const service of ['PrismaService', 'RateLimitService', 'PaymentProcessorService']) {
    assert.equal([...modules.values()].filter((m) => providers(m).includes(service)).length, 1, `${service} must be declared once`);
  }
});

test('all HTTP routes retain their paths, roles, write status and idempotency headers', () => {
  const actual = [];
  for (const { node } of classes) {
    const controller = decorator(node, 'Controller');
    if (!controller) continue;
    const base = controller.arguments[0]?.text || '';
    const role = decorator(node, 'Access')?.arguments[0].text || 'user';
    for (const method of node.members.filter(ts.isMethodDeclaration)) {
      for (const verb of ['Get', 'Post']) {
        const route = decorator(method, verb);
        if (!route) continue;
        const url = '/' + [base, route.arguments[0]?.text].filter(Boolean).join('/');
        const code = decorator(method, 'HttpCode')?.arguments[0].getText() || (verb === 'Post' ? '201' : '200');
        const header = method.parameters.some((p) => decorator(p, 'Headers')?.arguments[0]?.text === 'idempotency-key');
        actual.push(`${verb.toUpperCase()} ${url} ${role} ${code}${header ? ' idempotency' : ''}`);
      }
    }
  }
  const expected = [
    'POST /v1/payments user 202 idempotency', 'GET /v1/payments/:id user 200',
    'GET /v1/users/:id/balance user 200', 'POST /v1/admin/users admin 201',
    'POST /v1/admin/users/:id/credits admin 200 idempotency', 'GET /v1/admin/users admin 200',
    'GET /v1/admin/users/:id admin 200', 'GET /v1/admin/users/:id/transactions admin 200',
    'GET /v1/admin/users/:id/usage admin 200', 'GET /v1/admin/reports admin 200',
    'GET /health/live public 200', 'GET /health/ready public 200',
    'GET /admin public 200', 'GET /admin.js public 200',
  ];
  assert.deepEqual(actual.sort(), expected.sort());
});

test('build and deployment reference the same two entry points', () => {
  const repo = path.join(root, '..');
  const pkg = require('../package.json');
  assert.equal(pkg.scripts['start:api'], 'node dist/main.js');
  assert.equal(pkg.scripts['start:worker'], 'node dist/worker/main.js');
  const compose = fs.readFileSync(path.join(repo, 'compose.yaml'), 'utf8');
  assert.ok(compose.includes('command: [node, dist/main.js]'));
  assert.ok(compose.includes('command: [node, dist/worker/main.js]'));
  assert.ok(fs.readFileSync(path.join(repo, 'Dockerfile'), 'utf8').includes('CMD ["node","dist/main.js"]'));
});
