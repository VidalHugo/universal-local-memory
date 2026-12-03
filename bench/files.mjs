import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function fileHash(path) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

export async function writeJson(path, value) {
    await mkdir(dirname(path), {recursive: true});
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temp, JSON.stringify(value, null, 2) + '\n');
        await rename(temp, path);
    } finally {
        await rm(temp, {force: true});
    }
}

export async function sourceManifest() {
    const relevant = async (dir, filter) => (await readdir(resolve(root, dir), {recursive: true}))
        .filter(filter).map(name => join(dir, name));
    const paths = ['package.json', 'package-lock.json',
        ...await relevant('src', name => name.endsWith('.mjs')),
        ...await relevant('bench', name => name.endsWith('.mjs') && !name.startsWith('probe'))]
        .map(path => relative(root, resolve(root, path)).replaceAll('\\', '/')).sort();
    const files = Object.fromEntries(await Promise.all(paths.map(async path => [path, await fileHash(join(root, path))])));
    return {sha256: sha256(JSON.stringify(files)), files};
}
