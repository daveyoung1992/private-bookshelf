import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const generator = require('../package.json').devDependencies['openapi-typescript'];

test('generated voice inputs distinguish creation from partial updates', {
  skip: generator ? false : 'OpenAPI type generation is not installed on this branch',
}, () => {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict',
    '--skipLibCheck', '--target', 'ES2022', 'voice-input.types.ts'], { cwd: new URL('.', import.meta.url), stdio: 'inherit' });
});
