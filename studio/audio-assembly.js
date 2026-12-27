"use strict";

function mp3Duration(bytes) {
  let p=0;
  if(bytes.length>10&&bytes[0]===73&&bytes[1]===68&&bytes[2]===51){
    const n=((bytes[6]&127)<<21)|((bytes[7]&127)<<14)|((bytes[8]&127)<<7)|(bytes[9]&127);
    p=10+n+(bytes[5]&16?10:0);
  }
  const br1=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
  const br2=[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
  const sr=[44100,48000,32000];
  let samples=0,rate=0,frames=0;
  while(p+4<=bytes.length){
    const h=(bytes[p]*0x1000000)+(bytes[p+1]<<16)+(bytes[p+2]<<8)+bytes[p+3];
    if(((h&0xffe00000)>>>0)!==0xffe00000){if(!frames){p++;continue}break}
    const ver=(h>>>19)&3,layer=(h>>>17)&3,bi=(h>>>12)&15,si=(h>>>10)&3,pad=(h>>>9)&1;
    if(ver===1||layer!==1||bi===0||bi===15||si===3){if(!frames){p++;continue}break}
    const hz=sr[si]/(ver===3?1:ver===2?2:4),kb=(ver===3?br1:br2)[bi];
    const len=Math.floor((ver===3?144:72)*kb*1000/hz)+pad;
    if(len<24||p+len>bytes.length){if(!frames){p++;continue}break}
    rate=hz;samples+=(ver===3?1152:576);frames++;p+=len;
  }
  if(!frames||!rate)throw Object.assign(new Error("Исходная начитка должна быть корректным MP3-файлом."),{status:415});
  return samples/rate;
}

function buildFilterGraph(clips,duration) {
  const sorted=[...clips].sort((a,b)=>a.insertAtMs-b.insertAtMs||(a.chapterOrder??0)-(b.chapterOrder??0));
  const filters=[],sequence=[];
  let cursor=0,node=0,sourceCount=sorted.length+1,sourceIndex=0;
  filters.push("[0:a]asplit="+sourceCount+Array.from({length:sourceCount},(_,i)=>"[src"+i+"]").join(""));
  for(let i=0;i<sorted.length;i++){
    const clip=sorted[i],at=Math.max(cursor,Math.min(duration,clip.insertAtMs/1000));
    if(at>cursor+0.001){
      const label="s"+node++;
      filters.push("[src"+(sourceIndex++)+"]atrim=start="+cursor.toFixed(3)+":end="+at.toFixed(3)+",asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo["+label+"]");
      sequence.push("["+label+"]");
    }
    const before="z"+node++;
    filters.push("anullsrc=r=44100:cl=stereo:d=1["+before+"]");sequence.push("["+before+"]");
    const clipLabel="c"+node++;
    filters.push("["+(i+1)+":a]asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo["+clipLabel+"]");sequence.push("["+clipLabel+"]");
    const after="z"+node++;
    filters.push("anullsrc=r=44100:cl=stereo:d=1["+after+"]");sequence.push("["+after+"]");
    cursor=at;
  }
  if(cursor<duration-0.001){
    const label="s"+node++;
    filters.push("[src"+(sourceIndex++)+"]atrim=start="+cursor.toFixed(3)+":end="+duration.toFixed(3)+",asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo["+label+"]");
    sequence.push("["+label+"]");
  }
  while(sourceIndex<sourceCount)filters.push("[src"+(sourceIndex++)+"]anullsink");
  filters.push(sequence.join("")+"concat=n="+sequence.length+":v=0:a=1[out]");
  return {filterComplex:filters.join(";"),sorted};
}

module.exports={mp3Duration,buildFilterGraph};
