import test from 'node:test';
import assert from 'node:assert/strict';
import factory from '../dist/server.js';

test('agent and workflow handoffs preserve the clock; actual idle and a new request reset it', async t => {
  t.mock.timers.enable({apis:['Date'],now:10000});
  let api,status='active',stage=10000,run=null;
  const requests=[{createdAt:9000,data:{originPluginId:null}}];
  factory({events:{on(){}},agents:{configure(){}},cli:{register(){}},rpc:{register(_,handlers){api=handlers}},storage:{kv:new Map()},sdk:{threads:{get:async()=>({runtime:{displayStatus:status}}),interactions:{list:async()=>[]},events:{list:async({types})=>types[0]==='turn/started'
    ? [{id:`root-${stage}`,type:'turn/started',scope:{kind:'turn',turnId:`turn-${stage}`},data:{},createdAt:stage}]
    : requests}},plugins:{callRpc:async()=>({runs:run?[{status:'running',createdAt:run,startedAt:run}]:[]})}}});
  const badge=async()=>{t.mock.timers.tick(3000);return (await api.threadStatuses({threadIds:['sample']})).statuses.sample};
  assert.equal((await badge()).since,9000);
  status='idle';run=Date.now();assert.equal((await badge()).since,9000);
  run=null;assert.equal((await badge()).kind,'running');
  stage=Date.now();requests.unshift({createdAt:stage,data:{originPluginId:'workflows'}});status='active';assert.equal((await badge()).since,9000);
  status='idle';run=Date.now();assert.equal((await badge()).since,9000);
  run=null;t.mock.timers.tick(9000);assert.equal((await badge()).kind,'idle');
  stage=Date.now();requests.unshift({createdAt:stage,data:{originPluginId:null}});status='active';assert.equal((await badge()).since,stage);
});
