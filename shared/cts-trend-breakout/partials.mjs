// A partial is locked on entry. The unit shadow, including reduced trades,
// trains only this path and only after settlement. Rows are newest first.
const axisRatios = [.05,.1,.15,.2]
const blockRatios = [.25,.5,.75,1]
export function strategyFor(sizing) {
  if (/^axis(?:4|8|12|Reserve)?$/i.test(sizing)) return 'axis'
  const m = /^block(?:Reserve)?([1-6]|Auto)?$/i.exec(sizing)
  return m ? (Number(m[1]) || 'block') : null
}
export function initialPartial(kind) {
  return { kind, rows: [], low: kind === 'axis' ? .1 : 1, high: kind === 'axis' ? .1 : 1 }
}
export function partialEntry(state) {
  const {kind,rows,low,high}=state
  let strong=false
  if (kind==='axis') {
    // Four local settlements classify the opportunity for sizing only.
    strong=rows.length>=4 && rows.slice(0,4).reduce((a,r)=>a+r.net,0)>0
  } else if (rows.length>=2*kind) {
    let a=0,b=0
    for(let i=0;i<kind;i++){a+=rows[i].net;b+=rows[i+kind].net}
    strong=a>0 && b>0
  }
  return {strong, ratio:strong?high:low}
}

// Require better gain share in both disjoint halves without larger losses.
// A constant rescaling alone never qualifies as a PF improvement.
export function partialClose(state, entry, net) {
  const rows=[{strong:entry.strong,net},...state.rows.slice(0,23)]
  const axis=state.kind==='axis', baseline=axis ? .1 : 1
  const plan={kind:state.kind,rows,low:baseline,high:baseline}
  if(rows.length>=12) {
    const halves=[]
    const n=Math.floor(rows.length/2)
    for(const start of [0,n]){
      const sums=[0,0,0,0]
      for(let j=start;j<start+n;j++){
        const x=rows[j]
        sums[(x.strong?2:0)+(x.net<0?1:0)]+=Math.abs(x.net)
      }
      halves.push(sums)
    }
    choosePartial(halves,axis,plan)
  }
  return plan
}

export function choosePartial(halves,axis,plan){
  const baseline=axis ? .1 : 1
  let best=0
  plan.low=plan.high=baseline
  // Constant evidence, missing losses or one class only cannot
  // demonstrate any gain-share improvement.
  for(const [g,l,h,k] of halves)if(!(l+k) || !(g+l) || !(h+k))return
  const ratios=axis?axisRatios:blockRatios
  for(const a of ratios)for(const b of ratios){
    if(a===b || (!axis && Math.max(a,b)!==1))continue
    let score=0
    for(const [g,l,h,k] of halves){
      const gain=g*a+h*b, loss=l*a+k*b
      const base=(g+h)/(g+h+l+k), quality=gain/(gain+loss)
      if(!(gain>loss && quality>base+.005 && loss<=(l+k)*baseline+1e-14)){
        score=0;break
      }
      score+=quality-base+.01*(gain/(g+h))
    }
    if(score>best){best=score;plan.low=a;plan.high=b}
  }
}
