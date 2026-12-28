function parseEvents(raw){try{const p=JSON.parse(raw);return Array.isArray(p)?p:Array.isArray(p.events)?p.events:Array.isArray(p.results)?p.results:p.result&&Array.isArray(p.result.events)?p.result.events:[p]}catch{return raw.split(/\r?\n/).filter(Boolean).map(x=>{try{return JSON.parse(x)}catch{return null}}).filter(Boolean)}}
function transcriptFrom(raw){
 const events=parseEvents(raw),wordMap=new Map(),finals=new Map(),refinements=new Map(),fallbackTexts=[];
 for(const item of events){
  const e=item?.result&&typeof item.result==="object"?{...item,...item.result}:item||{};
  const final=e.final||e.finalResult||e.final_result;
  const refinement=e.finalRefinement||e.final_refinement;
  const finalIndex=String(final?.finalIndex??final?.final_index??refinement?.finalIndex??refinement?.final_index??fallbackTexts.length);
  const candidates=[final,refinement,e].filter(Boolean);
  for(const c of candidates){
   const n=c?.normalizedText||c?.normalized_text||c;
   const a=n?.alternatives?.[0];
   if(a?.text){
    if(c===refinement)refinements.set(finalIndex,a.text);
    else if(c===final)finals.set(finalIndex,a.text);
    else fallbackTexts.push(a.text);
   }
   if(a?.words)for(const w of a.words){
    const text=String(w.text||"").trim();
    const start=Number(w.startTimeMs??w.start_time_ms),end=Number(w.endTimeMs??w.end_time_ms);
    if(!text||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<start)continue;
    const key=[text.toLocaleLowerCase("ru"),start,end].join("|");
    if(!wordMap.has(key))wordMap.set(key,{text,startMs:start,endMs:end});
   }
  }
 }
 const words=[...wordMap.values()].sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs);
 const indexes=new Set([...finals.keys(),...refinements.keys()]);
 const texts=[...indexes].sort((a,b)=>Number(a)-Number(b)).map(k=>refinements.get(k)||finals.get(k)).filter(Boolean);
 const transcriptText=(texts.length?texts:fallbackTexts).join(" ").replace(/\s+/g," ").trim();
 return {text:transcriptText||words.map(w=>w.text).join(" "),words,timedText:words.map(w=>"["+(w.startMs/1000).toFixed(3)+"s] "+w.text).join("\n"),eventsCount:events.length};
}
module.exports={parseEvents,transcriptFrom};
