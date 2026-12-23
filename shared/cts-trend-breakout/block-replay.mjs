import { choosePartial } from './partials.mjs'

// Real input consists of grouped, identical ordered source IDs. Enumerate
// counts only here, after grouping, and release each processed input.
export function blockReplay(counts, values, raw, from, floor, edge, trace) {
  const ratio = (g,l) => l ? g/l : g ? Infinity : null
  const final={stage:'Final',evaluated:0,filtered:0,passed:0,closed:0,volume:0,
    gain:0,loss:0,validationGain:0,validationLoss:0}
  const weights=new Float64Array(raw.length), units=new Float64Array(raw.length)
  const runs=counts.map(count=>({count,weights:new Float64Array(raw.length),units:new Float64Array(raw.length)}))
  // Reuse temporary storage across histories. Each item reads only
  // earlier slots written for this same count and admission sequence.
  const strong=new Uint8Array(raw.length), prior=new Float64Array(24)
  const halves=[new Float64Array(4),new Float64Array(4)], plan={}
  const adjustments={volume:0,gain:0,loss:0}
  return {consume,finish}
  function consume(inputs){
    for(const [key,{ids,weight}] of inputs){
      inputs.delete(key)
      // No adaptive size or Final admission is possible through close 12.
      if(ids.length<=12 && (!edge || edge.minSamples>=12)){
        if(edge)for(const id of ids)if(raw[id][0]>=from)final.filtered+=weight*2*counts.length
        continue
      }
      for(const run of runs){
        const count=run.count
        let gp=0,gl=0
        for(let j=0;j<ids.length;j++){
          const id=ids[j], measured=raw[id][0]>=from
          let a=0,b=0,size=1
          if(j>=2*count)for(let k=1;k<=count;k++){
            a+=values[ids[j-k]]
            b+=values[ids[j-k-count]]
          }
          strong[j]=+(a>0 && b>0)
          if(j>=12){
            const n=Math.min(12,j>>1)
            for(let t=0;t<2;t++){
              const sums=halves[t]
              sums.fill(0)
              for(let k=j-1-t*n;k>=j-(t+1)*n;k--){
                const x=values[ids[k]]
                sums[2*strong[k]+(x<0?1:0)]+=Math.abs(x)
              }
            }
            choosePartial(halves,false,plan)
            size=strong[j]?plan.high:plan.low
          }
          const cash=values[id]*size, up=Math.max(0,cash),down=Math.max(0,-cash)
          if(measured){
            adjustments.volume+=weight*(size-1)
            adjustments.gain+=weight*(up-Math.max(0,values[id]))
            adjustments.loss+=weight*(down-Math.max(0,-values[id]))
          }
          if(edge && (j<edge.minSamples || gp<=gl || gp<gl*edge.minPf)){
            if(measured)final.filtered+=weight*2
          }else if(j>=12){
            let g=0,l=0
            for(let k=1;k<=Math.min(24,j);k++){
              const net=prior[(j-k)%24]
              if(net>0)g+=net
              else l-=net
              if((k!==12 && k!==24) || g<=l || g<floor*l)continue
              run.weights[id]+=weight
              run.units[id]+=weight*size
              weights[id]+=weight
              units[id]+=weight*size
              if(measured){
                final.passed+=weight
                final.volume+=weight*size
                final.validationGain+=weight*g
                final.validationLoss+=weight*l
                final.gain+=weight*up
                final.loss+=weight*down
              }
            }
          }
          gp+=up
          gl+=down
          prior[j%24]=cash
        }
      }
    }
  }
  function finish(real){
    for(const k of ['passed','closed','evaluated','filtered','validationGain','validationLoss','volume','gain','loss'])
      real[k]*=counts.length
    for(const k of Object.keys(adjustments))real[k]+=adjustments[k]
    final.evaluated=2*real.passed
    final.closed=final.passed
    final.validationPF=ratio(final.validationGain,final.validationLoss)
    for(const row of [real,final])row.settledPF=ratio(row.gain,row.loss)
    const byCount={}
    for(const run of runs)byCount[run.count]=summarize(run.weights,run.units)
    return {final,byCount,...summarize(weights,units)}
  }


  function summarize(weights,units){
    let gain=0,loss=0,dd=0,peak=0,closes=0,volume=0
    const indices=[],factors=[]
    for(let id=0;id<weights.length;id++){
      if(!weights[id])continue
      const size=units[id]/weights[id]
      if(trace){indices.push(id);factors.push(size)}
      if(raw[id][0]<from)continue
      closes++
      volume+=size
      gain+=Math.max(0,values[id]*size)
      loss+=Math.max(0,-values[id]*size)
      peak=Math.max(peak,gain-loss)
      dd=Math.max(dd,peak-(gain-loss))
    }
    return {selected:{closes,volume,gain,loss,dd,pf:ratio(gain,loss)},...(trace?{indices,factors}:{})}
  }
}
