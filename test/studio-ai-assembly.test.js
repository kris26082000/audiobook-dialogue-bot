"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {buildAnalysisInput,normalizeAnalysis}=require("../studio/openai-analysis.js");
const {mp3Duration,buildFilterGraph}=require("../studio/audio-assembly.js");

test("analysis input keeps word-level timestamps from SpeechKit",()=>{
 const value=buildAnalysisInput("Глава", {text:"Она вошла.",words:[{text:"Она",startMs:1000,endMs:1200},{text:"вошла",startMs:1300,endMs:1700}]});
 assert.equal(value.chapter,"Глава");
 assert.match(value.timedTranscript,/1000-1200ms Она/);
 assert.equal(value.wordCount,2);
});

test("analysis normalizer retains confirmed timestamps and flags uncertain speakers",()=>{
 const result=normalizeAnalysis({summary:"ok",missing:[{text:"— Привет.",speaker:"Гермиона",insertAtMs:1200,confidence:.95,evidence:"matched",anchorText:"Она",chapterOrder:2}],review:[{text:"— Да.",speaker:null,insertAtMs:null,confidence:.4,evidence:"unclear",anchorText:"",reason:"speaker unclear",chapterOrder:3}]},{text:"Она вошла",words:[{text:"Она",startMs:1000,endMs:1200}]});
 assert.equal(result.method,"openai-responses");
 assert.equal(result.missing[0].insertAtMs,1200);
 assert.equal(result.review[0].needsReview,true);
 assert.equal(result.review[0].speaker,null);
});

test("MP3 duration parser reads MPEG-1 Layer III frames",()=>{
 const frame=Buffer.alloc(417);
 frame.set([0xff,0xfb,0x90,0x64],0);
 const bytes=Buffer.concat([frame,Buffer.from(frame)]);\n bytes.set([0xff,0xfb,0x90,0x64],417);
 assert.ok(Math.abs(mp3Duration(bytes)-(2304/44100))<0.00001);
});

test("assembly graph inserts one second before and after each clip in chapter order",()=>{
 const {filterComplex,sorted}=buildFilterGraph([
  {id:"b",insertAtMs:5000,chapterOrder:2},
  {id:"a",insertAtMs:5000,chapterOrder:1}
 ],20);
 assert.deepEqual(sorted.map(x=>x.id),["a","b"]);
 assert.match(filterComplex,/anullsrc=r=44100:cl=stereo:d=1/);
 assert.match(filterComplex,/concat=n=/);
 assert.match(filterComplex,/atrim=start=5\.000:end=20\.000/);
});
