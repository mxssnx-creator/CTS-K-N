import test from 'node:test'
import assert from 'node:assert/strict'
import {StageBook,axisGrids} from './progression.mjs'
import {ExecutionPipeline} from './execution.mjs'
import {partialEntry,partialClose,initialPartial} from './partials.mjs'
import {batch} from './batch.mjs'
const floors=[1,1,1,1]
const meta={set:'A',lane:'1',family:'trend',range:'Short',mode:'fixed',symbol:'IMX',side:'long'}
const root=['10/0/0','0/0/0']
const key=n=>[...root,n+':0/0/0']
test('Axis uses disjoint 20 + 12 then independent 12 close stages and final 12/24',()=>{
  assert.deepEqual(axisGrids.map(g=>g.map(x=>x.id)),[['20/12/0'],['12/0/0'],['12/0/0'],['12/0/0','24/0/0']])
  const b=new StageBook(floors,null,{strategy:'axis'})
  for(let i=0;i<82;i++){
    assert.deepEqual(b.open(i,2),[+(i>=32),+(i>=44),+(i>=56),+(i>=68)+ +(i>=80)])
    if(i>=68) assert.equal(b.stageFactor(i),.1)
    b.close(i,1)
  }
  assert.equal(b.inspect(['20/12/0']).history[0],.2)
  assert.ok(Math.abs(b.report()[3].volume-3.2)<1e-10)
  for(const start of [0,20]){
    const a=new StageBook(floors,null,{strategy:'axis'})
    for(let i=0;i<32;i++){a.open(i);a.close(i,i===start?-25:1)}
    assert.equal(a.open(32)[0],0)
  }
})
test('Block starts at Real, preserves open positions and never shares the six count decisions',()=>{
  const b=new StageBook(floors,null,{strategy:'block'})
  for(let i=0;i<10;i++){b.open(i);b.close(i,1)}
  assert.deepEqual(b.open(10),[1,1,6,0])
  b.open(11)
  b.close(11,-1)
  for(let n=1;n<=6;n++){
    const v=b.inspect(key(n))
    assert.equal(v.kind,n)
    assert.deepEqual(v.pending,[10])
    assert.deepEqual(v.history,[-1])
  }
  b.close(10,2)
  assert.equal(b.close(10,2),false)
  for(let i=12;i<28;i++){b.open(i);b.close(i,[3,3,-1][i%3])}
  assert.notEqual(b.inspect(key(1)).high,b.inspect(key(3)).high)
  assert.equal(b.inspect(key(3)).high,1)
  assert.equal(b.inspect(key(1)).samples,18)
})
test('two halves must confirm sizing and pending orders use their original ratio',()=>{
  let s=initialPartial(1)
  for(let i=0;i<18;i++)s=partialClose(s,partialEntry(s),[2,2,-1][i%3])
  assert.equal(s.high,.25)
  assert.equal(s.low,1)
  assert.equal(initialPartial(2).high,1)
  const b=new StageBook(floors,null,{strategy:1})
  for(let i=0;i<26;i++){b.open(i);b.close(i,i<10?2:[2,2,-1][(i-10)%3])}
  b.open(26);b.close(26,2)
  assert.equal(b.inspect(key(1)).next,.25)
  b.open(27);b.open(28);b.close(28,-1);b.close(27,4)
  assert.deepEqual(b.inspect(key(1)).history.slice(0,2),[1,-.25])
})
test('Axis and Block stream and batch match and isolate sets even with the same symbol',()=>{
  for(const sizing of ['axis','axis4','block','block3','blockAuto']){
    const axis=sizing.startsWith('axis'),N=axis?84:29
    const engine=new ExecutionPipeline({sizing,check:'reference'},null)
    const tape=Array.from({length:N},(_,i)=>[i,i,i%8===7?-1:2])
    const r=batch(tape,[0,0,N],0,1,{sizing,trace:true})
    const indices=[],volumes=[]
    for(const [i,,net] of tape){
      const a=engine.open(meta,1),b=engine.open({...meta,set:'B'},1)
      if(a.intent){indices.push(i);volumes.push(a.intent.volume);engine.cancelUnfilled(a.id)}
      assert.equal(b.intent,null)
      engine.settleBatch([{id:b.id,net:-1},{id:a.id,net}])
    }
    assert.ok(indices.length)
    assert.deepEqual(indices,r.indices)
    assert.deepEqual(volumes,r.factors)
    assert.ok(volumes.every(x=>x>0 && x<=(axis ? .2 : 1)))
    assert.equal(engine.report({...meta,set:'B'}).stages[0].passed,0)
  }
})
test('combined counts preserve the separate count replays and all weighted stage totals',()=>{
  const tape=Array.from({length:36},(_,i)=>[i,i,i<10?2:[2,2,-1][(i-10)%3]])
  const run=sizing=>batch(tape,[0,20,36],0,1,{sizing,trace:true})
  const all=run('block')
  for(let n=1;n<=6;n++){
    const single=run('block'+n)
    assert.deepEqual(all.byCount[n].indices,single.indices)
    assert.deepEqual(all.byCount[n].factors,single.factors)
  }
  const b=new StageBook(floors,null,{strategy:'block'})
  for(const [i,,net] of tape){b.open(i,1,i>=20);b.close(i,net)}
  for(const [i,row] of b.report().entries()){
    for(const k of ['passed','evaluated','volume','gain','loss','validationGain','validationLoss'])
      assert.equal(row[k],all.lanes[i][k])
  }
})

test('partial allocation with Edge and Relate still creates at most one source intent',()=>{
  const edge={minSamples:12,minPf:1.1}
  for(const sizing of ['Block','Axis']){
    const engine=new ExecutionPipeline({sizing,check:'reference',relate:true},edge)
    const n=sizing==='Block'?54:85
    for(let i=0;i<n;i++){
      const row=engine.open(meta,1,2)
      if(i===(sizing==='Block'?48:68)){
        assert.ok(row.intent)
        assert.equal(row.intent.volume,sizing==='Block'?2:.2)
        assert.equal(row.intent.stageFactor,sizing==='Block'?1:.1)
      }
      if(row.intent)engine.cancelUnfilled(row.id)
      engine.settleBatch([{id:row.id,net:1}])
    }
    const report=engine.report(meta)
    assert.equal(report.flow.intents,n-(sizing==='Block'?48:68))
    assert.equal(report.flow.outstanding,0)
  }
})
