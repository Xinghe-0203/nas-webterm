import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolFilter, stripProtocolTags } from '../src/ai/tool-filter';

test('legacy and DSML markup never render, at every split and one character at a time', () => {
  for (const [open,close] of [
    ['<execute_command>', '</execute_command>'], ['<|DSML|calls>', '</|DSML|calls>'],
    ['<｜DSML｜function_calls>', '</｜DSML｜function_calls>'],
    ['< | DSML | calls>', '</ | DSML | calls>'],
  ]) {
    const text = '前文' + open + '< | DSML | invoke name="execute_command">not shell</ | DSML | invoke>' + close + '后文';
    const parts = (parts: string[]) => {
      const f = new ToolFilter(); let out = '';
      for (const p of parts) out += f.push(p);
      assert.equal(out + f.finish(), '前文后文'); assert.equal(f.sawToolMarkup,true);
    };
    for (let i=0;i<text.length;i++) parts([text.slice(0,i),text.slice(i)]);
    parts([...text]); assert.equal(stripProtocolTags(text),'前文后文');
  }
});

test('ordinary tags and comparison operators remain prose; incomplete tool body remains hidden', () => {
  const prose = '2 < 3; <e>example</e> <toolbox>tool</toolbox> <';
  const f = new ToolFilter();
  assert.equal([...prose].map(c => f.push(c)).join('') + f.finish(), prose);
  assert.equal(f.sawToolMarkup,false);
  assert.equal(stripProtocolTags('before<｜DSML｜function_calls>'+'a'.repeat(250_000)),'before');
});
