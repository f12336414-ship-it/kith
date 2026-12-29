import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

// Typecheck must cover what the production HTML actually loads, not only a list
// of similar-looking standalone components or an unreferenced demo entry.
test('the effective web TypeScript program includes the actual Goal and pairing entry graphs',()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const config=ts.readConfigFile(path.join(root,'tsconfig.web.json'),ts.sys.readFile);
  assert.equal(config.error,undefined);
  const parsed=ts.parseJsonConfigFileContent(config.config,ts.sys,root);
  assert.deepEqual(parsed.errors,[]);assert.equal(parsed.options.allowJs,true);assert.equal(parsed.options.checkJs,true);
  const program=ts.createProgram(parsed.fileNames,parsed.options);
  const sources=new Set(program.getSourceFiles().map(s=>path.relative(root,s.fileName).split(path.sep).join('/')));
  const htmlRoots=['goal-app.html','pair.html'].flatMap(file=>{
    const html=fs.readFileSync(path.join(root,'web',file),'utf8');
    const scripts=[...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/g)].map(([,src])=>'web/'+src.replace(/^\.?\//,''));
    assert.ok(scripts.length,file+': no real entry');return scripts;
  });
  for(const name of [...htmlRoots,'web/goal-app.js','web/goal-app-settings.js','web/model-settings.js','web/model-connection.js','web/settings-ui.js']){
    assert.ok(sources.has(name),name+' is served in production but was omitted from typecheck');
  }
});
