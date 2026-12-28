const test=require("node:test");
const assert=require("node:assert/strict");
const {transcriptFrom}=require("./speechkit-parser.js");

test("prefers refined text and deduplicates word timestamps",()=>{
 const raw=JSON.stringify([{final:{finalIndex:0,normalizedText:{alternatives:[{text:"Привет мир",words:[{text:"Привет",startTimeMs:0,endTimeMs:300},{text:"мир",startTimeMs:310,endTimeMs:600}]}]}},finalRefinement:{finalIndex:0,normalizedText:{alternatives:[{text:"Привет, мир!",words:[{text:"Привет",startTimeMs:0,endTimeMs:300},{text:"мир",startTimeMs:310,endTimeMs:600}]}]}}}]);
 const out=transcriptFrom(raw);
 assert.equal(out.text,"Привет, мир!");
 assert.equal(out.words.length,2);
 assert.deepEqual(out.words.map(w=>w.startMs),[0,310]);
 assert.equal(out.eventsCount,1);
});

test("sorts words, ignores invalid timestamps, and reads newline-delimited events",()=>{
 const raw=[
  JSON.stringify({final:{finalIndex:1,normalizedText:{alternatives:[{text:"второй",words:[{text:"второй",startTimeMs:2000,endTimeMs:2300},{text:"битый",startTimeMs:-1,endTimeMs:0}]}]}}}),
  JSON.stringify({final:{finalIndex:0,normalizedText:{alternatives:[{text:"первый",words:[{text:"первый",startTimeMs:0,endTimeMs:400}]}]}}})
 ].join("\n");
 const out=transcriptFrom(raw);
 assert.equal(out.text,"первый второй");
 assert.deepEqual(out.words.map(w=>w.text),["первый","второй"]);
 assert.match(out.timedText,/\[0\.000s\] первый/);
});

test("falls back to word text when no normalized transcript text exists",()=>{
 const out=transcriptFrom(JSON.stringify({final:{normalizedText:{alternatives:[{words:[{text:"тест",startTimeMs:10,endTimeMs:100}]}]}}}));
 assert.equal(out.text,"тест");
});
