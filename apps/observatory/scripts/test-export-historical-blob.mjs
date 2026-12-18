import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectExact, exportSnapshot, KEY, MAX_BYTES } from "./export-historical-blob.mjs";

const payload = new TextEncoder().encode('{"fixture":true}');
const item = {pathname:KEY,size:payload.length,uploadedAt:new Date(0),url:"https://example.invalid",etag:'"fixture-v1"'};
const page = {blobs:[item],hasMore:false};
test("exact match, no prefix substitution or ambiguity", async () => {
  assert.equal(await collectExact(async()=>page),item);
  await assert.rejects(collectExact(async()=>({blobs:[{...item,pathname:KEY+".old"}],hasMore:false})),/not_found/);
  await assert.rejects(collectExact(async()=>({blobs:[item,item],hasMore:false})),/ambiguous/);
  await assert.rejects(collectExact(async()=>({blobs:[{...item,size:MAX_BYTES+1}],hasMore:false})),/size/);
});
test("preserves exact bytes and refuses overwrite", async () => {
  const dir=await mkdtemp(path.join(tmpdir(),"brain-blob-test-"));
  try {
    const output=path.join(dir,"snapshot.json");
    const get=async(key,opts)=>{
      assert.equal(key,KEY);
      assert.equal(opts.access,"private");
      assert.equal(opts.useCache,false);
      if (opts.ifNoneMatch) {
        assert.equal(opts.ifNoneMatch,item.etag);
        return {statusCode:304,blob:item,stream:null};
      }
      return {statusCode:200,blob:item,stream:new Response(payload).body};
    };
    const args={list:async()=>page,get,output};
    const result=await exportSnapshot(args);
    assert.equal(result.release_verdict,"HOLD");
    assert.deepEqual(await readFile(output),Buffer.from(payload));
    assert.equal((await stat(output)).mode & 0o077,0);
    await assert.rejects(exportSnapshot(args),{code:"EEXIST"});
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test("changed source cannot publish", async () => {
  const dir=await mkdtemp(path.join(tmpdir(),"brain-blob-test-"));
  try {
    let calls=0;
    const output=path.join(dir,"snapshot.json");
    await assert.rejects(exportSnapshot({
      list:async()=>++calls===1?page:{blobs:[{...item,uploadedAt:new Date(1)}],hasMore:false},
      get:async()=>({statusCode:200,blob:item,stream:new Response(payload).body}),output
    }),/snapshot_changed/);
    await assert.rejects(stat(output),{code:"ENOENT"});
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("same-size generation change and missing tag fail closed", async () => {
  const dir=await mkdtemp(path.join(tmpdir(),"brain-blob-test-"));
  try {
    const output=path.join(dir,"snapshot.json");
    await assert.rejects(exportSnapshot({
      list:async()=>page,
      get:async(_key,opts)=>({statusCode:200,blob:opts.ifNoneMatch?{...item,etag:'"fixture-v2"'}:item,
        stream:new Response(payload).body}),output
    }),/generation_unconfirmed/);
    await assert.rejects(stat(output),{code:"ENOENT"});
    await assert.rejects(exportSnapshot({
      list:async()=>page,
      get:async()=>({statusCode:200,blob:{...item,etag:undefined},stream:new Response(payload).body}),output
    }),/metadata_mismatch/);
    await assert.rejects(stat(output),{code:"ENOENT"});
  } finally { await rm(dir,{recursive:true,force:true}); }
});
