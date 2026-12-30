import test from 'node:test';
import assert from 'node:assert/strict';
import factory from '../dist/server.js';

test('ask/reply tracks only accepted messages from the matching responder', async () => {
  const kv = new Map(), sent = [];
  let cli, config, offline = true;
  const start = () => factory({events:{on(){}}, agents:{configure(f){config=f;}}, cli:{register(c){cli=c;}}, rpc:{register(){}}, storage:{kv}, sdk:{threads:{async send(msg){if(offline) throw Error('offline'); sent.push(msg); return {ok:true,delivery:'queued'};}}}});
  start();
  assert.match(config().instructions,/thread-dependency ask/);
  const run = (threadId,...args) => cli.run(args,{threadId});
  const ask = () => run('requester','ask','reviewer','Check the example');
  await assert.rejects(ask,/offline/); assert.equal(kv.size,0);
  offline=false; await ask();
  const {requestId}=kv.get('waiting-on-thread:requester');
  assert.ok(sent[0].input[0].text.includes(requestId));
  assert.equal(sent[0].senderThreadId,'requester');
  start(); // Simulate a reload while a tracked request is outstanding.
  await assert.rejects(ask,/outstanding/);
  const reply=(from,id)=>run(from,'reply','requester',id,'Done');
  await assert.rejects(()=>reply('other',requestId),/matching/);
  await assert.rejects(()=>reply('reviewer','stale'),/matching/);
  assert.equal(sent.length,1);
  offline=true; await assert.rejects(()=>reply('reviewer',requestId),/offline/); assert.equal(kv.size,1);
  offline=false; await reply('reviewer',requestId); assert.equal(kv.size,0);
  assert.equal(sent[1].threadId,'requester');
  await assert.rejects(()=>reply('reviewer',requestId),/matching/); assert.equal(sent.length,2);
});
