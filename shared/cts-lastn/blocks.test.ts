import test from 'node:test';
import assert from 'node:assert/strict';
import {blockState,calibratedBlockFloor,blockPolicies,blockPrefix,evaluateBlocks,blockPolicyKey,DEFAULT_BLOCK_POLICY,LONG_COUNTS,SHORT_COUNTS,MINIMAL_COUNTS} from './blocks.ts';
test('20/10/3 uses 33 disjoint closes and a negative tail cannot contaminate the long PF',()=>{
  const v=[-1,-1,-1,...Array(10).fill(-2),...Array(20).fill(3)];
  const p={...DEFAULT_BLOCK_POLICY,shortPolarity:'negative' as const,minimalPolarity:'negative' as const};
  const r=evaluateBlocks(blockPrefix(v),p,1.1);
  assert.equal(r.required,33);assert.equal(r.state,'qualified');assert.equal(r.long.net,60);assert.equal(r.short.net,-20);assert.equal(r.minimal.net,-3);
  assert.deepEqual([r.minimal.offset,r.short.offset,r.long.offset],[0,3,13]);
  assert.equal(evaluateBlocks(blockPrefix(v.slice(0,32)),p,1.1).state,'insufficient');
  v[4]=NaN;assert.equal(evaluateBlocks(blockPrefix(v),p,1.1).state,'unknown');
});
test('all requested signed combinations are distinct and agree with an independent scalar slicing oracle',()=>{
  assert.deepEqual(LONG_COUNTS,[10,15,20,25,30,35,40,45,50,55,60,65,70]);assert.deepEqual(SHORT_COUNTS,[6,9,12,15]);assert.deepEqual(MINIMAL_COUNTS,[1,2,3,4,5]);
  const policies=[...blockPolicies()];assert.equal(policies.length,1040);assert.equal(new Set(policies.map(blockPolicyKey)).size,1040);
  let seed=17;const rnd=()=>((seed=(1664525*seed+1013904223)>>>0)/2**32);
  for(let run=0;run<20;run++){
    const values=Array.from({length:99},()=>Math.floor(rnd()*19)-8),pre=blockPrefix(values,99);
    for(const p of policies){
      const r=evaluateBlocks(pre,p,1.1);
      for(const [name,offset,n] of [['long',p.short+p.minimal,p.long],['short',p.minimal,p.short],['minimal',0,p.minimal]] as const){
        const a=values.slice(offset,offset+n),gp=a.reduce((s,v)=>s+Math.max(v,0),0),gl=a.reduce((s,v)=>s+Math.max(-v,0),0);
        assert.equal(r[name].gp,gp);assert.equal(r[name].gl,gl);assert.equal(r[name].count,n);
      }
      const positive=(a:number[],floor:number)=>{const gp=a.reduce((s,v)=>s+Math.max(v,0),0),gl=a.reduce((s,v)=>s+Math.max(-v,0),0);return gp>gl&&(gl===0||gp/gl>=floor)};
      // The configured stage minimum is the floor of Long, Short and Last. 1.1 is not raised.
      const floor=1.1;
      // A negative range validates when its positions are negative on average.
      const negativeLast=(a:number[])=>a.length===0||a.reduce((s,v)=>s+v,0)<0;
      const long=values.slice(p.short+p.minimal,p.short+p.minimal+p.long),short=values.slice(p.minimal,p.minimal+p.short),minimal=values.slice(0,p.minimal);
      const pooled=[long,...(p.shortPolarity==='positive'?[short]:[]),...(p.minimalPolarity==='positive'?[minimal]:[])].flat();
      const pgp=pooled.reduce((s,v)=>s+Math.max(v,0),0),pgl=pooled.reduce((s,v)=>s+Math.max(-v,0),0);
      const pooledOk=!(p.long>0||p.short>0)||pooled.length<4||(pgl>0?pgp/pgl>=1:pgp>0);
      const pass=positive(long,floor)&&(p.shortPolarity==='positive'?positive(short,floor):negativeLast(short))&&(p.minimalPolarity==='positive'?positive(minimal,floor):negativeLast(minimal))&&pooledOk;
      assert.equal(r.state==='qualified',pass);
    }
  }
});
test('zero, unknown, insufficient and signed alternatives remain separate; sizing does not alter unit PF',()=>{
  const p={...DEFAULT_BLOCK_POLICY};
  assert.equal(evaluateBlocks(blockPrefix(Array(33).fill(0)),p,1.1).state,'failed');
  assert.equal(evaluateBlocks(blockPrefix([null,...Array(32).fill(2)]),p,1.1).state,'unknown');
  const values=Array.from({length:33},(_,i)=>i%4===0?-1:2);
  const a=evaluateBlocks(blockPrefix(values),p,1.1),b=evaluateBlocks(blockPrefix(values.map(x=>x*3)),p,1.1);
  assert.equal(a.long.pf,b.long.pf);assert.equal(a.state,b.state);
});

test('Auto PF reads older own positions and preserves the floor on unknown calibration',()=>{
  const recent=[.02,-.01,.01];
  const older: number[]=Array.from({length:24},(_,i)=>i%2 ? -.01 : .012);
  const p=blockPrefix([...recent,...older]);
  assert.ok(calibratedBlockFloor(p,3,1.05,8)>calibratedBlockFloor(p,3,1.05,4));
  older[2]=NaN;
  assert.equal(calibratedBlockFloor(blockPrefix([...recent,...older]),3,1.05,4),1.05);
});

test('a complete winning calibration window uses the weaker half and cap', () => {
  const current = [0.3, -0.2, 0.1];
  const winning = Array(12).fill(0.15);
  const mixed = [0.6, -0.5, ...Array(10).fill(0)];
  const floor = (older: number[]) => calibratedBlockFloor(blockPrefix([...current, ...older]), 3, 1.000001, 4);
  assert.ok(Math.abs(floor([...winning, ...winning]) - 1.200001) < 1e-8);
  assert.ok(Math.abs(floor([...winning, ...mixed]) - 1.1333336667) < 1e-8);
  assert.equal(floor([...winning, ...mixed.slice(1)]), 1.000001);
});

test('a Short window needs its minimum wins on top of its PF floor',()=>{
  const p={long:0,short:10,minimal:0,shortPolarity:'positive' as const,minimalPolarity:'positive' as const};
  const oneWin=[8,...Array(9).fill(-0.1)],twoWins=[4,4,...Array(8).fill(-0.1)];
  assert.equal(evaluateBlocks(blockPrefix(oneWin),p,1.1).state,'qualified');
  assert.equal(evaluateBlocks(blockPrefix(oneWin),{...p,shortMinWins:2},1.1).state,'failed');
  assert.equal(evaluateBlocks(blockPrefix(twoWins),{...p,shortMinWins:2},1.1).state,'qualified');
  assert.equal(evaluateBlocks(blockPrefix(twoWins),{...p,shortMinWins:2},1.1).short.wins,2);
  assert.notEqual(blockPolicyKey(p),blockPolicyKey({...p,shortMinWins:2}));
});

test('blockState gives the state of evaluateBlocks for every policy and tape',()=>{
  let seed=11;const next=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
  const policies=[...blockPolicies()].filter((_,i)=>i%7===0);
  for(const p of [...policies])if(p.short>=6)policies.push({...p,long:0,shortMinWins:2},{...p,short:0});
  const seen=new Set<string>();
  for(let tape=0;tape<120;tape++){
    const values=Array.from({length:Math.floor(next()*110)},()=>next()<.004?NaN:(next()-.4)*2);
    const pre=blockPrefix(values);
    for(const p of policies){
      const minPf=1.000001+next()*.3,expected=evaluateBlocks(pre,p,minPf).state;
      assert.equal(blockState(pre,p,minPf),expected,JSON.stringify([tape,p]));
      seen.add(expected);
    }
  }
  assert.deepEqual([...seen].sort(),['failed','insufficient','qualified','unknown']);
});
