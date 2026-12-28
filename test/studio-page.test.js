"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

test("Vercel studio inline browser script parses",()=>{
 const html=fs.readFileSync(require("node:path").join(__dirname,"../studio/index.html"),"utf8");
 const start=html.indexOf("<script>"),end=html.indexOf("</script>",start+8);
 assert.ok(start>=0&&end>start,"studio page should contain its application script");
 const source=html.slice(start+8,end);
 try { new vm.Script(source); } catch (error) { console.error(error.stack); throw error; }
 for(const id of ["upload","transcribe","analyze","refreshTimeline","assemble","analysis","timeline","assembly"]) {
  assert.ok(html.includes('id="'+id+'"'),"missing UI element "+id);
 }
});
