/** Completed-position blocks, newest first. Inputs already contain costs exactly once. */
export const LONG_COUNTS = Object.freeze(Array.from({length:13},(_,i)=>10+i*5));
export const SHORT_COUNTS = Object.freeze([6, 9, 12, 15]);
export const MINIMAL_COUNTS = Object.freeze([1,2,3,4,5]);
export type Polarity = 'positive' | 'negative';
export interface BlockPolicy { long:number; short:number; minimal:number; shortPolarity:Polarity; minimalPolarity:Polarity; autoPfRatio?:number; /** Wins the Short window must hold (Exec Short 10 needs two). */ shortMinWins?:number }
/** The stage minimum is the floor of every window. A later stage passes a higher minimum. */
export const DEFAULT_BLOCK_POLICY: Readonly<BlockPolicy> = Object.freeze({long:20,short:10,minimal:3,shortPolarity:'positive',minimalPolarity:'positive'});
export function checkBlockPolicy(p:BlockPolicy):void {
  if(!p||!Number.isSafeInteger(p.long)||!Number.isSafeInteger(p.short)||!Number.isSafeInteger(p.minimal)||p.long<0||p.long>500||p.short<0||p.short>200||p.minimal<0||p.minimal>5||
    blockRequired(p)===0||
    (p.autoPfRatio!==undefined&&(!Number.isInteger(p.autoPfRatio)||p.autoPfRatio<1||p.autoPfRatio>10))||
    (p.shortMinWins!==undefined&&(!Number.isInteger(p.shortMinWins)||p.shortMinWins<0||p.shortMinWins>p.short))||
    !['positive','negative'].includes(p.shortPolarity)||!['positive','negative'].includes(p.minimalPolarity))throw new Error('Invalid disjoint Last-N policy');
}
export const blockRequired=(p:BlockPolicy)=>p.long+p.short+p.minimal;
// Cache only immutable identities. Mutable settings must reflect every edit.
const policyKeys = new WeakMap<BlockPolicy, string>();
export function blockPolicyKey(p:BlockPolicy):string {
  const prior = policyKeys.get(p);
  if (prior !== undefined) return prior;
  const key = JSON.stringify(['disjoint-positions-v1',p.long,p.short,p.minimal,p.shortPolarity,p.minimalPolarity,...(p.autoPfRatio===undefined?[]:[p.autoPfRatio]),...(p.shortMinWins?['w'+p.shortMinWins]:[])]);
  if (Object.isFrozen(p)) policyKeys.set(p, key);
  return key;
}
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

/** The most one ratio point can raise the floor: 0.2 at the default ratio 4, 0.5 at ratio 10. */
export const AUTO_PF_RAISE_PER_RATIO = .05;
/** At least this much under the minimum earns the full raise when the minimum itself sits close to 1. */
const AUTO_PF_SHORTFALL_SPAN_MIN = .05;

/**
 * A Set that did not hold the minimum on its older closes has to show more on its newer ones. The weaker of two older,
 * disjoint halves decides: at the minimum or above there is no raise, at PF 1 or below the raise is full, between them it
 * is proportional. A higher ratio raises more, so it means fewer orders at a higher PF, and never lowers a floor.
 * Without both complete halves the floor stays at the minimum.
 */
export function calibratedBlockFloor(pre:BlockPrefix, required:number, minimum:number, ratio:number):number {
  const half = AUTO_PF_CALIBRATION / 2;
  const recent = blockWindow(pre, required, half, minimum);
  const earlier = blockWindow(pre, required + half, half, minimum);
  if (recent.pf === null || earlier.pf === null) return minimum;
  const shortfall = minimum - Math.min(recent.pf, earlier.pf);
  const share = Math.min(1, Math.max(0, shortfall / Math.max(minimum - 1, AUTO_PF_SHORTFALL_SPAN_MIN)));
  return minimum + AUTO_PF_RAISE_PER_RATIO * ratio * share;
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
/** Samples the overall PF-of-1 check needs before it runs. Configurable (`lastNOverallMinSamples`). */
export const DEFAULT_OVERALL_PF_MIN_SAMPLES = 4;
export const OVERALL_PF_MIN_SAMPLES_MIN = 1;
export const OVERALL_PF_MIN_SAMPLES_MAX = 200;
let overallMinSamples = DEFAULT_OVERALL_PF_MIN_SAMPLES;
export function normalizeOverallPfMinSamples(value:unknown):number {
  const n=Math.floor(Number(value));
  return Number.isFinite(n)?Math.min(OVERALL_PF_MIN_SAMPLES_MAX,Math.max(OVERALL_PF_MIN_SAMPLES_MIN,n)):DEFAULT_OVERALL_PF_MIN_SAMPLES;
}
/** Applied from the coordination settings, for every lane. */
export function setOverallPfMinSamples(value:unknown):void { overallMinSamples=normalizeOverallPfMinSamples(value); }
export function overallPfMinSamples():number { return overallMinSamples; }

/**
 * Overall minimum PF of 1, independent of the stage floor. Taken over the samples of the positive ranges only
 * (Long, and Short / Last when positive), pooled. It runs only when Long or Short is set, and only with at least
 * `minSamples` positive-range samples; otherwise it does not apply.
 */
export function overallPositivePf(long:BlockResult,short:BlockResult,minimal:BlockResult,p:BlockPolicy,minSamples=overallMinSamples):{applies:boolean;count:number;pf:number|null;passed:boolean} {
  if(!(p.long>0||p.short>0))return {applies:false,count:0,pf:null,passed:true};
  let count=0,gp=0,gl=0;
  if(long.requested>0){ count+=long.count; gp+=long.gp; gl+=long.gl; }
  if(p.shortPolarity==='positive' && short.requested>0){ count+=short.count; gp+=short.gp; gl+=short.gl; }
  if(p.minimalPolarity==='positive' && minimal.requested>0){ count+=minimal.count; gp+=minimal.gp; gl+=minimal.gl; }
  if(count<minSamples)return {applies:false,count,pf:null,passed:true};
  const pf=gl>0?gp/gl:gp>0?Infinity:0;
  return {applies:true,count,pf,passed:pf>=1};
}

/**
 * The state `evaluateBlocks` gives, without building the window details. Lanes that fail (most of them) need no more.
 * Same rules, same order: Last, Short, Long, then the overall PF of the positive ranges.
 */
export function blockState(pre:BlockPrefix,p:BlockPolicy,minPf:number):BlockResult["state"] {
  checkBlockPolicy(p);if(!Number.isFinite(minPf)||minPf<=1)throw new Error('Last-N PF floor must exceed one');
  const required=blockRequired(p),end=Math.min(pre.n,required);
  // An unknown close, or a sum that is not finite, decides before anything else.
  if(pre.unknown[end]!==0||!Number.isFinite(pre.gp[end])||!Number.isFinite(pre.gl[end]))return 'unknown';
  if(pre.n<required)return 'insufficient';
  const shortEnd=p.minimal+p.short;
  if(!rangeHolds(pre,0,p.minimal,p.minimalPolarity==='negative',minPf,0)||
    !rangeHolds(pre,p.minimal,shortEnd,p.shortPolarity==='negative',minPf,p.shortMinWins??0)||
    !rangeHolds(pre,shortEnd,required,false,minPf,0))return 'failed';
  if(!(p.long>0||p.short>0))return 'qualified';
  let count=0,gp=0,gl=0;
  if(p.long>0){ count+=p.long; gp+=pre.gp[required]-pre.gp[shortEnd]; gl+=pre.gl[required]-pre.gl[shortEnd]; }
  if(p.shortPolarity==='positive'&&p.short>0){ count+=p.short; gp+=pre.gp[shortEnd]-pre.gp[p.minimal]; gl+=pre.gl[shortEnd]-pre.gl[p.minimal]; }
  if(p.minimalPolarity==='positive'&&p.minimal>0){ count+=p.minimal; gp+=pre.gp[p.minimal]-pre.gp[0]; gl+=pre.gl[p.minimal]-pre.gl[0]; }
  if(count<overallMinSamples)return 'qualified';
  return (gl>0?gp/gl:gp>0?Infinity:0)>=1?'qualified':'failed';
}
function rangeHolds(pre:BlockPrefix,from:number,to:number,negative:boolean,minPf:number,minWins:number):boolean {
  if(to===from)return true;
  const gp=pre.gp[to]-pre.gp[from],gl=pre.gl[to]-pre.gl[from],net=gp-gl;
  if(!(negative?net<0:net>0&&(gl>0?gp/gl:Infinity)>=minPf))return false;
  return minWins===0||pre.wins[to]-pre.wins[from]>=minWins;
}

/** One prefix per exact configuration can evaluate all 1,040 policies without copying position arrays. */
export function evaluateBlocks(pre:BlockPrefix,p:BlockPolicy,minPf:number) {
  checkBlockPolicy(p);if(!Number.isFinite(minPf)||minPf<=1)throw new Error('Last-N PF floor must exceed one');
  // Windows are disjoint and ordered oldest to newest: Long, then Short, then Last. A zero window bypasses its check.
  // Ranges are decided sequentially, newest first: Last, then Short, then Long; the first that does not qualify decides.
  // A positive range clears the stage minimum. A negative range validates when its positions are negative on average.
  // Separately from those PF evaluations, the positive ranges together must hold a PF of at least 1
  // (overallPositivePf): only when Long or Short is set and with at least the minimal samples.
  // Too few closes for the whole policy is insufficient, so it is never evaluated as a pass.
  const minimal=blockWindow(pre,0,p.minimal,minPf,p.minimalPolarity,p.minimalPolarity==='negative');
  const short=blockWindow(pre,p.minimal,p.short,minPf,p.shortPolarity,p.shortPolarity==='negative',p.shortMinWins??0);
  const long=blockWindow(pre,p.minimal+p.short,p.long,minPf);
  const first = minimal.state !== 'qualified' ? minimal.state : short.state !== 'qualified' ? short.state : long.state;
  let state:BlockResult["state"] = minimal.state==='unknown'||short.state==='unknown'||long.state==='unknown'
    ? 'unknown' : pre.n<blockRequired(p) ? 'insufficient' : first;
  const overall=overallPositivePf(long,short,minimal,p);
  if(state==='qualified'&&!overall.passed)state='failed';
  return {key:blockPolicyKey(p),required:blockRequired(p),count:Math.min(pre.n,blockRequired(p)),state,long,short,minimal,overall};
}
