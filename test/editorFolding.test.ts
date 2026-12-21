import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { scanScarpStructure } from '../src/editorStructure';
import { scarpFolds, scarpFoldsFromStructure } from '../src/editorFolding';

test('multiline functions and nested blocks fold at real lines', () => {
  const text = 'funcra f() {\n if true {\n  print(1);\n }\n}';
  assert.deepEqual(scarpFolds(text).map(f => [f.start, f.end]),
    [[0, 4], [1, 3]]);
});
test('one-line expressions are not folded', () => {
  assert.deepEqual(scarpFolds('funcra f() { print(1); }'), []);
});
test('nested region markers and braces produce independent folds', () => {
  const source = '// #region fold\nfuncra f() {\n print(1);\n}\n// #endregion';
  const folds = scarpFolds(source);
  assert.ok(folds.some(f => f.kind === 'region' && f.start === 0 && f.end === 4));
  assert.ok(folds.some(f => f.kind === 'structure' && f.start === 1 && f.end === 3));
});
test('array and grouped expressions support multiline folding', () => {
  const text = 'bind x = [array:\n  (1,\n   2)\n];';
  assert.deepEqual(scarpFolds(text).map(f => [f.start, f.end]),
    [[0, 3], [1, 2]]);
});
test('comment folds require adjacent whole-line comments', () => {
  const text = '// a\n// b\nbind x = 1; // inline\n// c\n// d';
  assert.deepEqual(scarpFolds(text).filter(f => f.kind === 'comment')
    .map(f => [f.start, f.end]), [[0, 1], [3, 4]]);
});
test('complete consecutive imports create one local import fold', () => {
  const text = 'import "a.srp" as a;\nimport "b.srp" as b;\n\nbind x = 1;';
  assert.deepEqual(scarpFolds(text).filter(f => f.kind === 'imports')
    .map(f => [f.start, f.end]), [[0, 1]]);
});
test('folding feature gates and count bounds work independently', () => {
  const src = '// #region v\n// a\n// b\nfuncra f() {\n print(1);\n}\n// #endregion';
  assert.deepEqual(scarpFolds(src, {
    foldRegions: false, foldComments: false, foldBraces: false,
    foldBrackets: false, foldParens: false, foldImports: false
  }), []);
  assert.equal(scarpFolds(src, { maximumRanges: 1 }).length, 1);
  assert.deepEqual(scarpFolds(src, { maximumRanges: 0 }), []);
  assert.deepEqual(scarpFolds(src, { minimumLines: 100 }), []);
});
test('CRLF and blank trailing source lines do not inflate the closing line', () => {
  const src = 'funcra f() {\r\n print(1);\r\n}\r\n';
  assert.deepEqual(scarpFolds(src).map(f => [f.start, f.end]), [[0, 2]]);
});
test('invalid snapshots and excessive source length fail closed', () => {
  const src = 'funcra f() {\n print(1);\n}';
  const parsed = scanScarpStructure(src);
  assert.ok(parsed);
  assert.deepEqual(scarpFoldsFromStructure(src + 'x', parsed), []);
  assert.deepEqual(scarpFolds(' '.repeat(2_000_001)), []);
});
test('repeated sections retain deterministic order and no duplicate intervals', () => {
  const src = Array.from({ length: 30 }, (_, i) =>
    '// #region ' + i + '\nfuncra f_' + i +
    '() {\n print(1);\n}\n// #endregion').join('\n');
  const folds = scarpFolds(src);
  assert.equal(folds.filter(f => f.kind === 'region').length, 30);
  assert.equal(new Set(folds.map(f => f.start + ':' + f.end)).size, folds.length);
});

test('closed triple strings fold without interpreting their contents as source', () => {
  const source = 'funcra f() {\r\n  bind text = """first\r\n// #region fake\r\n{ not source }\r\nlast""";\r\n}';
  const folds = scarpFolds(source);
  assert.deepEqual(folds.map(f => [f.kind, f.start, f.end]), [
    ['structure', 0, 5], ['string', 1, 4]
  ]);
  const literal = folds[1];
  assert.equal(source.slice(literal.startOffset, literal.endOffset),
    '"""first\r\n// #region fake\r\n{ not source }\r\nlast"""');
  assert.equal(scarpFolds(source, { foldStrings: false }).some(f => f.kind === 'string'), false);
});
test('one-line, raw and unterminated literals never fabricate multiline folds', () => {
  for (const source of ['bind t = """one""";', 'bind t = r"raw";', 'bind t = """one\nunfinished']) {
    assert.deepEqual(scarpFolds(source), [], source);
  }
});
test('multiple triple string folds remain bounded and ordered', () => {
  const source = Array.from({ length: 100 }, (_, i) =>
    'bind v' + i + ' = """a\nb""";').join('\n');
  const folds = scarpFolds(source, { maximumRanges: 20 });
  assert.equal(folds.length, 20);
  assert.ok(folds.every((f, i) => f.kind === 'string' && f.start === i * 2 && f.end === i * 2 + 1));
});

test('shared opening lines retain the outer fold and still preserve deeper nesting', () => {
  const source = 'funcra f() { if true {\n print((\n  1,\n  2));\n }\n}';
  const folds = scarpFolds(source);
  assert.deepEqual(folds.map(f => [f.start, f.end]), [[0, 5], [1, 3]]);
  assert.equal(new Set(folds.map(f => f.start)).size, folds.length);
});

test('crossing regions and structural blocks cannot produce invalid line ranges', () => {
  const source = '// #region outside\nfuncra f() {\n// #endregion\n print(1);\n}\n';
  const folds = scarpFolds(source);
  assert.deepEqual(folds.map(f => [f.kind, f.start, f.end]), [['region', 0, 2]]);
  assert.deepEqual(scarpFolds(source, { foldRegions: false }).map(f => [f.start, f.end]), [[1, 4]]);
});

test('adjacent multiline strings sharing one physical boundary line do not cross', () => {
  const source = 'bind a = """first\nend"""; bind b = """next\nlast""";';
  assert.deepEqual(scarpFolds(source).map(f => [f.kind, f.start, f.end]), [['string', 0, 1]]);
});

test('outer literal-related folds win shared opening lines but string gates remain independent', () => {
  const source = 'print("""first\r\nlast"""\r\n);';
  assert.deepEqual(scarpFolds(source).map(f => [f.kind, f.start, f.end]), [['structure', 0, 2]]);
  assert.deepEqual(scarpFolds(source, { foldParens: false }).map(f => [f.kind, f.start, f.end]), [['string', 0, 1]]);
});

test('zero minimum never emits single-line folds and dense comments and imports stay foldable', () => {
  assert.deepEqual(scarpFolds('print(1);', { minimumLines: 0 }), []);
  const comments = Array.from({ length: 10 }, () => '// a\n// b\nprint(1);').join('\n');
  const imports = Array.from({ length: 10 }, (_, i) =>
    'import "a' + i + '.srp" as a;\nimport "b' + i + '.srp" as b;\n').join('\n');
  assert.deepEqual(scarpFolds(comments, { maximumRanges: 1 }).map(f => [f.kind, f.start, f.end]), [['comment', 0, 1]]);
  assert.deepEqual(scarpFolds(imports, { maximumRanges: 1 }).map(f => [f.kind, f.start, f.end]), [['imports', 0, 1]]);
});

test('a tight fold budget keeps top-level sections before nested ranges', () => {
  const src = '{\n {\n  print(1);\n }\n}\n{\n print(2);\n}';
  assert.deepEqual(scarpFolds(src, { maximumRanges: 2 }).map(f => [f.start, f.end]),
    [[0, 4], [5, 7]]);
  assert.deepEqual(scarpFolds(src, { maximumRanges: 3 }).map(f => [f.start, f.end]),
    [[0, 4], [1, 3], [5, 7]]);
});

test('large candidate sets retain the earliest sections instead of clearing all folds', () => {
  const src = '{\n print(1);\n}\n'.repeat(200);
  assert.deepEqual(scarpFolds(src, { maximumRanges: 2 }).map(f => [f.start, f.end]),
    [[0, 2], [3, 5]]);
});

test('the budget includes complete triple-quoted strings without crowding out outer sections', () => {
  const src = '{\n """hello\n  world"""\n}\n{\n print(2);\n}';
  assert.deepEqual(scarpFolds(src, { maximumRanges: 2 }).map(f => f.kind),
    ['structure', 'structure']);
  assert.deepEqual(scarpFolds(src, { maximumRanges: 3 }).map(f => f.kind),
    ['structure', 'string', 'structure']);
});

test('only the earliest sections at the cutoff nesting depth are included', () => {
  const src = '{\n {\n  {\n   print(1);\n  }\n }\n {\n  print(2);\n }\n}';
  assert.deepEqual(scarpFolds(src, { maximumRanges: 2 }).map(f => [f.start, f.end]),
    [[0, 9], [1, 5]]);
  assert.deepEqual(scarpFolds(src, { maximumRanges: 3 }).map(f => [f.start, f.end]),
    [[0, 9], [1, 5], [6, 8]]);
});
