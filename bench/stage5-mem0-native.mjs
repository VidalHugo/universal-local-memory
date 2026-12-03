// Optional benchmark-only repair for the cached Windows Mem0 installation. No package in the SDK is touched.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cp, mkdir, mkdtemp, rename, rm, stat, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {root, sha256, writeJson} from './files.mjs';
import {read} from './stage3-protocol.mjs';

assert.equal(process.platform,'win32'); assert.equal(process.arch,'x64'); assert.equal(process.versions.modules,'137');
const source = join(root,'.cache/competitive-mem0'), parent = join(root,'.cache/bench');
const target = join(parent,'stage5-mem0-native');
assert.equal((await read(join(source,'node_modules/mem0ai/package.json'))).version,'3.3.1');
const version = '12.11.1';
assert.equal((await read(join(source,'node_modules/better-sqlite3/package.json'))).version,version);
const asset = 'better-sqlite3-v12.11.1-node-v137-win32-x64.tar.gz';
const url = 'https://github.com/WiseLibs/better-sqlite3/releases/download/v'+version+'/'+asset;
const archiveSha256 = '4ee5e653174d6ddd301605d351798cdae2613da06c4f37ecdce263021fcf1255';
async function verify(dir) {
    const local = createRequire(join(dir,'package.json'));
    const db = new (local('better-sqlite3'))(':memory:');
    try { assert.equal(db.prepare('SELECT 1 AS value').get().value,1); } finally { db.close(); }
}
if (await stat(target).catch(e=>{if(e.code!=='ENOENT')throw e;})) {
    await verify(target); console.log('Verified existing isolated Mem0 native installation.'); process.exit(0);
}
await mkdir(parent,{recursive:true});
const temp = await mkdtemp(join(parent,'mem0-native-'));
try {
    const res = await fetch(url,{signal:AbortSignal.timeout(60000)});
    assert.ok(res.ok,'Upstream native binary download failed: HTTP '+res.status);
    const compressed = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(compressed),archiveSha256,'Upstream native archive SHA-256 mismatch');
    await cp(source,temp,{recursive:true});
    const tar = join(temp,asset);
    await writeFile(tar,compressed);
    const binary = execFileSync('tar',['-xOzf',tar,'build/Release/better_sqlite3.node'],{windowsHide:true,maxBuffer:16*1024*1024});
    const path=join(temp,'node_modules/better-sqlite3/build/Release');
    await mkdir(path,{recursive:true}); await writeFile(join(path,'better_sqlite3.node'),binary);
    await writeJson(join(temp,'native-receipt.json'),{url,archiveSha256,bindingSha256:sha256(binary),version,abi:process.versions.modules});
    // Load the native DLL in a child so Windows permits renaming the staging directory.
    execFileSync(process.execPath,['-e',"const db=new (require('better-sqlite3'))(':memory:'); if(db.prepare('SELECT 1 AS value').get().value!==1)process.exit(1); db.close()"],
        {cwd:temp,windowsHide:true});
    await rename(temp,target);
    console.log('Prepared',target);
} finally { await rm(temp,{recursive:true,force:true}); }
