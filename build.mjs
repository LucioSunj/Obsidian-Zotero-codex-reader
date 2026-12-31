import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
const dependencies = await Promise.all(
  ['parse5', 'entities'].map(
    async (name) => name + '\n' + (await readFile('node_modules/' + name + '/LICENSE', 'utf8')),
  ),
);
const licenses = [await readFile('LICENSE', 'utf8'), ...dependencies];
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  outfile: 'dist/main.js',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  treeShaking: true,
  legalComments: 'inline',
  footer: { js: '/*\n' + licenses.join('\n\n') + '\n*/' },
});
await copyFile('manifest.json', 'dist/manifest.json');
await writeFile(
  'dist/styles.css',
  (await Promise.all(['styles.css', 'folder-tree.css', 'snapshot.css'].map((p) => readFile(p, 'utf8')))).join(
    '\n',
  ),
);
