"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

test("Vercel studio inline browser script parses",()=>{
 const html=fs.readFileSync(require("node:path").join(__dirname,"../studio/index.html"),"utf8");
 const match=html.match(/<script>([\\s\\S]*?)<\\/script>/);
 assert.ok(match,"studio page should contain its application script");
 assert.doesNotThrow(()=>new vm.Script(match[1]),"studio browser script should be valid JavaScript");
 for(const id of ["upload","transcribe","analyze","refreshTimeline","assemble","analysis","timeline","assembly"]) {
  assert.match(html,new RegExp('id="'+id+'"'),"missing UI element "+id);
 }
});
