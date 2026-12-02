const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const publicDir = path.join(__dirname, '..', 'public');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auladrop-inline-'));
let failed = false;

try {
  for (const filename of fs.readdirSync(publicDir).filter(name => name.endsWith('.html'))) {
    const source = fs.readFileSync(path.join(publicDir, filename), 'utf8');
    const inlineScripts = [...source.matchAll(/<script\\b(?![^>]*\\bsrc=)[^>]*>([\\s\\S]*?)<\\/script>/gi)];
    inlineScripts.forEach((match, index) => {
      const tempFile = path.join(tempDir, filename.replace(/[^a-z0-9.-]/gi, '_') + '-' + index + '.js');
      fs.writeFileSync(tempFile, match[1], 'utf8');
      const result = spawnSync(process.execPath, ['--check', tempFile], { encoding: 'utf8' });
      if (result.status !== 0) {
        failed = true;
        process.stderr.write('Error de sintaxis en ' + filename + ' (script ' + (index + 1) + ')\\n');
        process.stderr.write(result.stderr || result.stdout);
      }
    });
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log('Sintaxis de scripts HTML correcta.');
