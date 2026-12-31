import {test} from 'node:test';
import assert from 'node:assert/strict';
import {displayBackup, parseBackup, readPreferences, restorePreferences, safeHealth, FONT, THEME} from '../src/support-data.ts';

test('only display preferences are read; no key or raw commands read/exported',()=>{
  const reads=[]; const prefs=readPreferences({getItem(key){reads.push(key);return key===FONT?'18':'dark';}});
  assert.deepEqual(reads,[THEME,FONT]); assert.deepEqual(parseBackup(JSON.stringify(displayBackup(prefs))),{theme:'dark',fontSize:18});
});
test('unsupported input is rejected, never partially applied',()=>{
  for (const body of ['{}',JSON.stringify({...displayBackup({}), token:'x'}),
      ...[{theme:'admin'},{fontSize:'20'},{fontSize:9.5},{fontSize:100},{sudo:true},{command:'id'}].map(p=>JSON.stringify(displayBackup(p))),
      '{"format":"nas-webterm.display-preferences","schema":1,"preferences":{"__proto__":{"x":1}}}',' '.repeat(4100)]) {
    assert.throws(()=>parseBackup(body));
  }
});
test('failed second write rolls first back, leaves all other values intact',()=>{
  const values=new Map([[THEME,'dark'],[FONT,'14'],['key','secret']]);
  const store={getItem:k=>values.get(k)??null, setItem:(k,v)=>{if(k===FONT)throw Error('quota');values.set(k,v);},removeItem:k=>values.delete(k)};
  assert.throws(()=>restorePreferences(store,{theme:'light',fontSize:20}));assert.equal(values.get(THEME),'dark');assert.equal(values.get('key'),'secret');
});
test('only aggregate numeric health fields and semver can reach a support file',()=>{
 const s=safeHealth({ok:true,data:{version:'2.0.1',app:'PRIVATE',pid:100,uid:1000,cwd:'/PRIVATE',host:'PRIVATE',rssKb:123,sessions:2,clients:3,uptime:4,replayBytes:5,env:{TOKEN:'PRIVATE'}}});
 assert.deepEqual(s,{version:'2.0.1',serverRssKiB:123,sessions:2,clients:3,uptimeSeconds:4,replayBytes:5});
 assert.equal(safeHealth({ok:false}),null);assert.equal(safeHealth({ok:true,data:{version:'token',clients:-1}}).clients,null);
 assert.equal(safeHealth({ok:true,data:{version:'token'}}).version,null);
});
