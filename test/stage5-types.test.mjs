import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('all six ESM entry points and public class methods match their strict TypeScript declarations', async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    const entries = Object.entries(pkg.exports);
    const program = ts.createProgram([resolve(root, 'test/stage5-consumer.mts')], {
        strict: true, noEmit: true, target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
        types: ['node'], skipLibCheck: false
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const host = {getCanonicalFileName: path => path, getCurrentDirectory: () => root, getNewLine: () => '\n'};
    assert.equal(ts.formatDiagnostics(diagnostics, host), '');
    const checker = program.getTypeChecker();
    for (const [name, entry] of entries) {
        const runtime = await import(pkg.name + (name === '.' ? '' : name.slice(1)));
        const source = program.getSourceFile(resolve(root, entry.types));
        assert.ok(source, 'TypeScript did not resolve ' + name);
        const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(source)).map(symbol =>
            [symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol]);
        const values = exported.filter(([, symbol]) => symbol.flags & ts.SymbolFlags.Value);
        assert.deepEqual(values.map(([key]) => key).sort(), Object.keys(runtime).sort(), name);
        for (const [key, symbol] of values.filter(([, symbol]) => symbol.flags & ts.SymbolFlags.Class)) {
            const type = checker.getDeclaredTypeOfSymbol(symbol);
            for (const method of Object.getOwnPropertyNames(runtime[key].prototype).filter(name => name !== 'constructor')) {
                assert.ok(type.getProperty(method), key + '.' + method);
            }
            const classType = checker.getTypeOfSymbolAtLocation(symbol, source);
            for (const prop of Object.getOwnPropertyNames(runtime[key]).filter(name => !['name','length','prototype'].includes(name))) {
                assert.ok(classType.getProperty(prop), key + '.' + prop);
            }
        }
    }
});
