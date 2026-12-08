/** Completed-position blocks, newest first. Inputs already contain costs exactly once. */
export const LONG_COUNTS = Object.freeze(Array.from({length:13},(_,i)=>10+i*5));
export const SHORT_COUNTS = Object.freeze([12, 16, 20, 24]);
export const MINIMAL_COUNTS = Object.freeze([1,2,3,4,5]);
export type Polarity = 'positive' | 'negative';
export interface BlockPolicy { long:number; short:number; minimal:number; shortPolarity:Polarity; minimalPolarity:Polarity; autoPfRatio?:number; /** Wins the Short window must hold (Exec Short 10 needs two). */ shortMinWins?:number }
/** Window floors: the older Long window clears 1.25; Short and Last clear 1.15. A higher stage minimum takes precedence. */
export const LONG_WINDOW_FLOOR = 1.25;
export const SHORT_WINDOW_FLOOR = 1.15;
export const DEFAULT_BLOCK_POLICY: Readonly<BlockPolicy> = Object.freeze({long:20,short:10,minimal:3,shortPolarity:'positive',minimalPolarity:'positive'});
export function checkBlockPolicy(p:BlockPolicy):void {
  if(!p||![p.long,p.short,p.minimal].every(Number.isSafeInteger)||p.long<0||p.long>500||p.short<0||p.short>200||p.minimal<0||p.minimal>5||
    blockRequired(p)===0||
    (p.autoPfRatio!==undefined&&(!Number.isInteger(p.autoPfRatio)||p.autoPfRatio<1||p.autoPfRatio>10))||
    (p.shortMinWins!==undefined&&(!Number.isInteger(p.shortMinWins)||p.shortMinWins<0||p.shortMinWins>p.short))||
    !['positive','negative'].includes(p.shortPolarity)||!['positive','negative'].includes(p.minimalPolarity))throw new Error('Invalid disjoint Last-N policy');
}
export const blockRequired=(p:BlockPolicy)=>p.long+p.short+p.minimal;
export const blockPolicyKey=(p:BlockPolicy)=>JSON.stringify(['disjoint-positions-v1',p.long,p.short,p.minimal,p.shortPolarity,p.minimalPolarity,...(p.autoPfRatio===undefined?[]:[p.autoPfRatio]),...(p.shortMinWins?['w'+p.shortMinWins]:[])]);
/** No max(short/long) clipping: every requested combination has its own exact identity. */
export function* blockPolicies():Generator<Readonly<BlockPolicy>> {
  for(const long of LONG_COUNTS)for(const short of SHORT_COUNTS)for(const minimal of MINIMAL_COUNTS)
    for(const shortPolarity of ['positive','negative'] as const)for(const minimalPolarity of ['positive','negative'] as const)
      yield Object.freeze({long,short,minimal,shortPolarity,minimalPolarity});
}
export interface BlockPrefix { n:number; gp:Float64Array; gl:Float64Array; unknown:Uint32Array; wins:Uint32Array }
/** Defaults to every supplied value: a fixed cap silently disabled auto calibration for policies needing more. */
export function blockPrefix(values:ArrayLike<number|null>,limit=values.length):BlockPrefix {
  if(!Number.isSafeInteger(limit)||limit<0)throw new Error('Invalid block retention');
  const n=Math.min(values.length,limit),gp=new Float64Array(n+1),gl=new Float64Array(n+1),unknown=new Uint32Array(n+1),wins=new Uint32Array(n+1);
  for(let i=0;i<n;i++){
    const v=values[i],known=typeof v==='number'&&Number.isFinite(v);
    gp[i+1]=gp[i]+(known?Math.max(0,v):0);gl[i+1]=gl[i]+(known?Math.max(0,-v):0);unknown[i+1]=unknown[i]+Number(!known);wins[i+1]=wins[i]+Number(known&&(v as number)>0);
  }
  return {n,gp,gl,unknown,wins};
}
export const AUTO_PF_CALIBRATION = 24;
export const LAST_N_OUTCOME_RING_CAP = 600;
const MIN_SETTLED_PF = 1.000001;

/** The weaker half of older, disjoint observations can raise the decision floor. */
export function calibratedBlockFloor(pre:BlockPrefix, required:number, minimum:number, ratio:number):number {
  const half = AUTO_PF_CALIBRATION / 2;
  const recent = blockWindow(pre, required, half, minimum);
  const earlier = blockWindow(pre, required + half, half, minimum);
  if (recent.pf === null || earlier.pf === null) return minimum;
  // Positive infinity means a complete sample with gains and no losses.
  // The weaker half still controls the increase, including the existing cap.
  const surplus = Math.max(0, Math.min(recent.pf, earlier.pf) - minimum);
  return minimum + Math.min(.2, surplus * ratio / 6);
}

/** The block floor starts at the stage's own minimum (never below 1.000001) and the auto calibration adds on top. */
export function settledBlockProfitFactorFloor(pre:BlockPrefix, policy:BlockPolicy, stageMinimum:number = MIN_SETTLED_PF):number {
  const minimum = Number.isFinite(stageMinimum) ? Math.max(MIN_SETTLED_PF, stageMinimum) : MIN_SETTLED_PF;
  return policy.autoPfRatio === undefined ? minimum
    : calibratedBlockFloor(pre, blockRequired(policy), minimum, policy.autoPfRatio);
}

export interface BlockResult { offset:number; requested:number; count:number; gp:number; gl:number; net:number; wins:number; pf:number|null; state:'qualified'|'failed'|'insufficient'|'unknown' }
export function blockWindow(pre:BlockPrefix,offset:number,n:number,minPf:number,polarity:Polarity='positive',signOnly=false,minWins=0):BlockResult {
  const start=Math.min(pre.n,offset),end=Math.min(pre.n,offset+n),count=end-start;
  const gp=pre.gp[end]-pre.gp[start],gl=pre.gl[end]-pre.gl[start],net=gp-gl;
  const unknown=pre.unknown[end]!==pre.unknown[start]||![gp,gl,net].every(Number.isFinite);
  const pf=unknown||count<n?null:gl>0?gp/gl:gp>0?Infinity:0;
  const wins=pre.wins[end]-pre.wins[start];
  const passed=n===0||(polarity==='negative'
    ? net<0&&(signOnly||gl>=gp*minPf)
    : net>0&&(signOnly||pf!==null&&pf>=minPf))&&wins>=minWins;
  return {offset,requested:n,count,gp,gl,net,wins,pf,state:unknown?'unknown':count<n?'insufficient':passed?'qualified':'failed'};
}
/** One prefix per exact configuration can evaluate all 1,040 policies without copying position arrays. */
export function evaluateBlocks(pre:BlockPrefix,p:BlockPolicy,minPf:number) {
  checkBlockPolicy(p);if(!Number.isFinite(minPf)||minPf<=1)throw new Error('Last-N PF floor must exceed one');
  // Windows are disjoint and ordered oldest to newest: Long, then Short, then Last. A zero window bypasses its check.
  // A positive Last needs a net gain; a negative Last needs losses divided by gains to clear its floor.
  const shortFloor=Math.max(minPf,SHORT_WINDOW_FLOOR),longFloor=Math.max(minPf,LONG_WINDOW_FLOOR);
  const minimal=blockWindow(pre,0,p.minimal,shortFloor,p.minimalPolarity,p.minimalPolarity==='positive');
  const short=blockWindow(pre,p.minimal,p.short,shortFloor,p.shortPolarity,false,p.shortMinWins??0);
  const long=blockWindow(pre,p.minimal+p.short,p.long,longFloor);
  const rows=[long,short,minimal];const state:BlockResult["state"]=rows.some(w=>w.state==='unknown')?'unknown':rows.some(w=>w.state==='insufficient')?'insufficient':rows.every(w=>w.state==='qualified')?'qualified':'failed';
  return {key:blockPolicyKey(p),required:blockRequired(p),count:Math.min(pre.n,blockRequired(p)),state,long,short,minimal};
}
