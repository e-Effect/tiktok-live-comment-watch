import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createGzip, constants } from 'node:zlib';
import { liveOutput, outputStats } from '../lib/live-output.js';

for (const gzip of [false,true]) {
  test('stalled client is bounded and detached once, gzip='+gzip,()=>{
    const response=new Writable({write(){}});
    const stream=gzip?createGzip({flush:constants.Z_SYNC_FLUSH}):response;
    if(gzip)stream.pipe(response);
    let removed=0;
    const output=liveOutput(response,stream,()=>removed++);
    for(let i=0;i<5000;i++)output.write('x'.repeat(8192));
    assert.equal(removed,1);
    assert.ok(response.destroyed && stream.destroyed);
    assert.equal(outputStats().connections,0);
    output.close();
    assert.equal(removed,1);
  });
}
test('healthy clients continue receiving events until disconnect',()=>{
  let count=0,removed=0;
  const response=new Writable({write(chunk,encoding,done){count++;done();}});
  const output=liveOutput(response,response,()=>removed++);
  for(let i=0;i<5000;i++)output.write('x'.repeat(8192));
  assert.equal(count,5000);
  assert.equal(removed,0);
  response.emit('close');
  assert.equal(removed,1);
});
