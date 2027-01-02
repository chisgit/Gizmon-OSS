import {readFile} from 'node:fs/promises';
import {ESLint} from 'eslint';
const src=await readFile('dist/server/index.js','utf8');
const [first,,...rest]=src.split('\n');
const bundle=JSON.parse(first.slice('const files = '.length,-1));
const eslint=new ESLint();
const results=await eslint.lintFiles(['scripts/**/*.mjs','host/**/*.mjs','packaging/gizmon.mjs','packaging/windows-background.mjs','packaging/npm-cli.mjs','packaging/setup.mjs','eslint.config.mjs']);
for(const [filePath,source] of [['client/__lint_app.js',bundle['/app.js'].body],['client/__lint_hosted.js',bundle['/hosted-claude.js'].body],['__lint_worker.js','const files = {};\nconst seed = [];\n'+rest.join('\n')]])results.push(...await eslint.lintText(source,{filePath}));
const format=await eslint.loadFormatter('stylish');console.log(format.format(results));process.exitCode=results.some(r=>r.errorCount)?1:0;
