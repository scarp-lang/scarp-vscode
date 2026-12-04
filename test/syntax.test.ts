import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as oniguruma from 'vscode-oniguruma';
import { Registry } from 'vscode-textmate';

interface Highlighted { text: string; scopes: readonly string[]; }

const root = path.resolve(__dirname, '../..');
const grammarPath = path.join(root, 'syntaxes/scarp.tmLanguage.json');

async function tokenizer() {
  const wasm = fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
  await oniguruma.loadWASM(new Uint8Array(wasm));
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: patterns => new oniguruma.OnigScanner(patterns),
      createOnigString: source => new oniguruma.OnigString(source)
    }),
    loadGrammar: async scope => scope === 'source.scarp'
      ? JSON.parse(fs.readFileSync(grammarPath, 'utf8'))
      : null
  });
  const grammar = await registry.loadGrammar('source.scarp');
  assert.ok(grammar, 'TextMate should load Scarp grammar with Oniguruma');
  return grammar;
}

function tokens(line: string, grammar: Awaited<ReturnType<typeof tokenizer>>): Highlighted[] {
  return grammar.tokenizeLine(line, null).tokens.map(token => ({
    text: line.slice(token.startIndex, token.endIndex),
    scopes: token.scopes
  }));
}

function hasScope(parts: readonly Highlighted[], fragment: string, scope: string): boolean {
  return parts.some(part => part.text.includes(fragment) && part.scopes.includes(scope));
}

test('published VS Code contribution registers the actual Scarp grammar file', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(packageJson.publisher, 'ScarpLang');
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  const [contribution] = packageJson.contributes.grammars;
  assert.deepEqual(contribution, {
    language: 'scarp', scopeName: 'source.scarp',
    path: './syntaxes/scarp.tmLanguage.json'
  });
  const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
  assert.equal(grammar.scopeName, contribution.scopeName);
  assert.ok(grammar.fileTypes.includes('srp'));
});

test('real TextMate tokenizer recognizes current Scarp syntax and avoids false comment tokens', async () => {
  const grammar = await tokenizer();
  const source = [
    'pure funcra add(a: integer, b: integer) -> integer {',
    '  bind flags = 0xAF | 0b1010; var total: float = 1.5e-2;',
    '  if true and not false { print("// string text"); } // actual comment',
    '  return add(42, total);',
    '}'
  ];
  const first = tokens(source[0], grammar);
  assert.ok(hasScope(first, 'pure', 'storage.modifier.scarp'));
  assert.ok(hasScope(first, 'funcra', 'storage.type.function.scarp'));
  assert.ok(hasScope(first, 'add', 'entity.name.function.definition.scarp'));
  assert.ok(hasScope(first, 'integer', 'support.type.scarp'));

  const second = tokens(source[1], grammar);
  assert.ok(hasScope(second, 'bind', 'storage.modifier.scarp'));
  assert.ok(hasScope(second, 'var', 'storage.modifier.scarp'));
  for (const number of ['0xAF', '0b1010', '1.5e-2']) {
    assert.ok(hasScope(second, number, 'constant.numeric.scarp'), number);
  }
  const third = tokens(source[2], grammar);
  for (const fragment of ['if', 'and', 'not', 'true', 'false']) {
    assert.ok(third.some(part => part.text === fragment && part.scopes.some(scope =>
      scope.startsWith('keyword.') || scope.startsWith('constant.language.'))), fragment);
  }
  assert.ok(hasScope(third, '// string text', 'string.quoted.double.scarp'));
  assert.ok(!third.some(part => part.text.includes('// string text') &&
    part.scopes.includes('comment.line.double-slash.scarp')));
  assert.ok(hasScope(third, '// actual comment', 'comment.line.double-slash.scarp'));
  assert.ok(hasScope(third, 'print', 'support.function.builtin.scarp'));

  const fourth = tokens(source[3], grammar);
  assert.ok(hasScope(fourth, 'return', 'keyword.control.scarp'));
  assert.ok(hasScope(fourth, 'add', 'entity.name.function.call.scarp'));
});

test('published alpha.20 exact decimal literals retain the lowercase suffix as one numeric token', async () => {
  const grammar = await tokenizer();
  const parts = tokens('bind amount = 0.1d + 42d + 1.20d + 0.1;', grammar);
  for (const literal of ['0.1d', '42d', '1.20d']) {
    assert.ok(parts.some(part => part.text === literal &&
      part.scopes.includes('constant.numeric.decimal.scarp')), literal);
  }
  assert.ok(parts.some(part => part.text === '0.1' &&
    part.scopes.includes('constant.numeric.scarp')), 'Unsuffixed floats remain binary64');
  for (const line of ['bind invalid = 1.2D;', 'bind invalid = 1e3d;',
    'bind invalid = 1.2d_more;', '// 0.1d', 'print("0.1d");']) {
    assert.ok(!tokens(line, grammar).some(part =>
      part.scopes.includes('constant.numeric.decimal.scarp')), line);
  }
});

test('published alpha.3 numerical builtins are highlighted only as calls', async () => {
  const grammar = await tokenizer();
  for (const name of ['topk', 'topk_values', 'softmax_temp', 'logsoftmax_temp']) {
    const highlighted = tokens(`bind result = ${name}(scores, 3);`, grammar);
    assert.ok(hasScope(highlighted, name, 'support.function.builtin.scarp'),
      `${name} should be recognized as an actual compiler built-in`);
  }

  const longer = tokens('bind result = topk_custom(scores);', grammar);
  assert.ok(hasScope(longer, 'topk_custom', 'entity.name.function.call.scarp'));
  assert.ok(!hasScope(longer, 'topk_custom', 'support.function.builtin.scarp'));
  const comment = tokens('// softmax_temp([1.0], 0.5)', grammar);
  assert.ok(!comment.some(part => part.scopes.includes('support.function.builtin.scarp')));
  const string = tokens('print("logsoftmax_temp([1.0], 0.5)");', grammar);
  assert.ok(!string.some(part =>
    part.text.includes('logsoftmax_temp') &&
    part.scopes.includes('support.function.builtin.scarp')));

  // User-declared functions are still declarations, not builtin calls.
  const definition = tokens('pure funcra topk(scores: vector) -> vector {', grammar);
  assert.ok(hasScope(definition, 'topk', 'entity.name.function.definition.scarp'));
  assert.ok(!hasScope(definition, 'topk', 'support.function.builtin.scarp'));
});

test('published alpha.4 scientific calls are scoped only at true function calls', async () => {
  const grammar = await tokenizer();
  for (const name of ['sample_area', 'sample_slopes', 'sample_cumulative_area', 'cosine_similarity']) {
    const call = tokens(`bind result = ${name}(time, values);`, grammar);
    assert.ok(hasScope(call, name, 'support.function.builtin.scarp'));
    const longer = tokens(`bind result = ${name}_custom(time, values);`, grammar);
    assert.ok(hasScope(longer, `${name}_custom`, 'entity.name.function.call.scarp'));
    assert.ok(!hasScope(longer, `${name}_custom`, 'support.function.builtin.scarp'));
    const comment = tokens(`// ${name}(time, values)`, grammar);
    assert.ok(!hasScope(comment, name, 'support.function.builtin.scarp'));
    const quoted = tokens(`print("${name}(time, values)");`, grammar);
    assert.ok(!hasScope(quoted, name, 'support.function.builtin.scarp'));
  }
});

test('published alpha.5 nucleus selection and Pearson correlation highlight only calls', async () => {
  const grammar = await tokenizer();
  for (const name of ['top_p', 'top_p_values', 'pearson_correlation']) {
    const called = tokens(`bind result = ${name}(scores, mass);`, grammar);
    assert.ok(hasScope(called, name, 'support.function.builtin.scarp'),
      `${name} must have the official builtin scope when called`);

    const longer = tokens(`bind result = ${name}_custom(scores, mass);`, grammar);
    assert.ok(hasScope(longer, `${name}_custom`, 'entity.name.function.call.scarp'));
    assert.ok(!hasScope(longer, `${name}_custom`, 'support.function.builtin.scarp'));

    const commented = tokens(`// ${name}(scores, mass)`, grammar);
    assert.ok(!hasScope(commented, name, 'support.function.builtin.scarp'));

    const quoted = tokens(`print("${name}(scores, mass)");`, grammar);
    assert.ok(!hasScope(quoted, name, 'support.function.builtin.scarp'));

    const declaration = tokens(`pure funcra ${name}(scores: vector) -> vector {`, grammar);
    assert.ok(hasScope(declaration, name, 'entity.name.function.definition.scarp'));
    assert.ok(!hasScope(declaration, name, 'support.function.builtin.scarp'));
  }
});

test('escaping, longest shift operators, and unterminated strings match compiler lexer rules', async () => {
  const grammar = await tokenizer();
  const escaped = tokens('print("a\\\"b\\n");', grammar);
  assert.ok(escaped.some(t => t.scopes.includes('constant.character.escape.scarp')));
  const bitwise = tokens('flags >>>= 2; flags <<= 1; flags &= 0xFF;', grammar);
  for (const operator of ['>>>=', '<<=', '&=']) {
    assert.ok(bitwise.some(t => t.text === operator &&
      t.scopes.includes('keyword.operator.scarp')), operator);
  }
  const invalid = grammar.tokenizeLine('bind x = "missing close', null);
  const next = grammar.tokenizeLine('var y = 2;', invalid.ruleStack);
  assert.ok(next.tokens.some(t =>
    'var y = 2;'.slice(t.startIndex, t.endIndex) === 'var' &&
    t.scopes.includes('storage.modifier.scarp')),
    'An unfinished string must not color the next line as a string');
});
test('published alpha.6 tuple types and text/input built-ins highlight without false matches', async () => {
  const grammar = await tokenizer();
  const type = tokens('bind pair: tuple<integer, tuple<string, boolean>> = (7, ("ok", true));', grammar);
  assert.ok(hasScope(type, 'tuple', 'support.type.scarp'));
  const identifier = tokens('bind tuple = 7;', grammar);
  assert.ok(!hasScope(identifier, 'tuple', 'support.type.scarp'),
    'tuple is contextual and can be an ordinary identifier');
  for (const name of [
    'read_line', 'integer_to_text', 'float_to_text',
    'text_to_integer', 'text_to_float', 'text_trim', 'text_replace'
  ]) {
    const call = tokens('bind output = ' + name + '(value);', grammar);
    assert.ok(hasScope(call, name, 'support.function.builtin.scarp'), name);
    const longer = tokens('bind output = ' + name + '_other(value);', grammar);
    assert.ok(!hasScope(longer, name + '_other', 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens('// ' + name + '(value)', grammar), name, 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens('print("' + name + '(value)");', grammar), name, 'support.function.builtin.scarp'));
    assert.ok(hasScope(tokens('funcra ' + name + '() {', grammar), name,
      'entity.name.function.definition.scarp'));
  }
});

test('published alpha.7 Unicode-scalar escapes and conditional values tokenize safely', async () => {
  const grammar = await tokenizer();
  const slash = String.fromCharCode(92);
  const source = 'bind label = if true { "' + slash + 'u{0928}" } elif false { "' +
    slash + 'u{1F44B}" } else { "fallback" };';
  const highlighted = tokens(source, grammar);
  for (const keyword of ['if', 'elif', 'else']) {
    assert.ok(highlighted.some(token => token.text === keyword &&
      token.scopes.includes('keyword.control.scarp')), keyword);
  }
  for (const scalar of [slash + 'u{0928}', slash + 'u{1F44B}']) {
    assert.ok(hasScope(highlighted, scalar, 'constant.character.escape.scarp'), scalar);
  }
  const malformed = tokens('print("' + slash + 'u{NOTHEX}");', grammar);
  assert.ok(!hasScope(malformed, slash + 'u{NOTHEX}', 'constant.character.escape.scarp'));
  const commented = tokens('// ' + slash + 'u{1F44B}', grammar);
  assert.ok(!hasScope(commented, slash + 'u{1F44B}', 'constant.character.escape.scarp'));
  // Scope classification is lexical only; the compiler validates Unicode scalar ranges.
});

test('published alpha.9 exact bigint syntax separates contextual type from calls', async () => {
  const grammar = await tokenizer();
  const line = 'bind total: bigint = bigint("1234567890123456789012345");';
  const highlighted = tokens(line, grammar);
  assert.ok(hasScope(highlighted, 'bigint', 'support.type.scarp'),
    'The annotation is a first-class bigint type');
  assert.ok(hasScope(highlighted, 'bigint', 'support.function.builtin.scarp'),
    'The constructor call is a real builtin, not a type name');
  const constructor = tokens('bigint("42");', grammar);
  assert.ok(hasScope(constructor, 'bigint', 'support.function.builtin.scarp'));
  assert.ok(!hasScope(constructor, 'bigint', 'support.type.scarp'),
    'Calling bigint must not be colored as a type annotation');
  for (const name of ['bigint_from_integer', 'bigint_to_integer', 'bigint_abs']) {
    assert.ok(hasScope(tokens(name + '(value);', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens(name + '_helper(value);', grammar),
      name + '_helper', 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('// ' + name + '(value)', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('print("' + name + '(value)");', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(hasScope(tokens('funcra ' + name + '() {', grammar),
      name, 'entity.name.function.definition.scarp'), name);
  }
});

test('Scarp editor configuration supports line comments, conservative brace indentation and regions', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'language-configuration.json'), 'utf8'));
  assert.equal(config.comments.lineComment, '//',
    'VS Code Toggle Line Comment (Ctrl+/) must use compiler-supported Scarp comments');
  assert.equal(config.comments.blockComment, undefined,
    'Do not advertise unsupported block comment delimiters');

  const increase = new RegExp(config.indentationRules.increaseIndentPattern);
  const decrease = new RegExp(config.indentationRules.decreaseIndentPattern);
  for (const line of ['funcra run() -> unit {', '  if true {', '  {']) {
    assert.ok(increase.test(line), 'Expected editor indentation after ' + line);
  }
  for (const line of ['// {', '  // comment ending {', 'print("text");', 'if true { print("ok"); }']) {
    assert.ok(!increase.test(line), 'Do not indent from ' + line);
  }
  assert.ok(decrease.test('    }'), 'Closing block should decrease indentation');
  assert.ok(!decrease.test('    // }'), 'Commented closing brace must not dedent');

  assert.equal(config.onEnterRules.length, 1);
  const enter = config.onEnterRules[0];
  assert.equal(enter.action.indent, 'indentOutdent');
  assert.ok(new RegExp(enter.beforeText).test('funcra main() {'));
  assert.ok(new RegExp(enter.afterText).test('}'));
  assert.ok(!new RegExp(enter.beforeText).test('// {'));

  const start = new RegExp(config.folding.markers.start);
  const end = new RegExp(config.folding.markers.end);
  assert.ok(start.test('  // #region Helpers'));
  assert.ok(end.test('  // #endregion Helpers'));
  assert.ok(!start.test('  // regular comment'));
  assert.ok(!end.test('  // #region not an end marker'));
});


test('highlights native assertions without coloring longer identifiers or strings', async () => {
  const grammar = await tokenizer();
  const statement = tokens('assert(true, "assert message");', grammar);
  assert.ok(hasScope(statement, 'assert', 'keyword.control.scarp'));
  assert.ok(hasScope(statement, 'assert message', 'string.quoted.double.scarp'));
  const longer = tokens('assert_other(true);', grammar);
  assert.ok(hasScope(longer, 'assert_other', 'entity.name.function.call.scarp'));
  assert.ok(!hasScope(longer, 'assert_other', 'keyword.control.scarp'));
});

test('alpha.10 fixed arrays and new calls receive contextual scopes', async () => {
  const grammar = await tokenizer();
  const typed = tokens('bind values: array<integer, 2> = [array: 1, 2];', grammar);
  assert.ok(hasScope(typed, 'array', 'support.type.scarp'));
  assert.ok(hasScope(typed, 'integer', 'support.type.scarp'));
  const names = ['input_integer', 'try_read_line', 'bigint_pow_mod', 'flush_stdout'];
  for (const name of names) {
    assert.ok(hasScope(tokens(`bind result = ${name}();`, grammar), name,
      'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens(`bind ${name} = 2;`, grammar), name,
      'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens(`// ${name}()`, grammar), name,
      'support.function.builtin.scarp'));
  }
  const binding = tokens('bind array = 1;', grammar);
  assert.ok(!hasScope(binding, 'array', 'support.type.scarp'),
    'array is a contextual type marker, not a reserved binding name');
});


test('published alpha.11 decimal type and builtins use contextual syntax scopes', async () => {
  const grammar = await tokenizer();
  const typed = tokens('bind amount: decimal = decimal("199.99");', grammar);
  assert.ok(hasScope(typed, 'decimal', 'support.type.scarp'));
  assert.ok(hasScope(typed, 'decimal', 'support.function.builtin.scarp'));
  const constructor = tokens('decimal("0.1");', grammar);
  assert.ok(hasScope(constructor, 'decimal', 'support.function.builtin.scarp'));
  assert.ok(!hasScope(constructor, 'decimal', 'support.type.scarp'));
  for (const name of ['decimal_from_integer', 'decimal_to_integer',
    'decimal_to_text', 'decimal_round', 'decimal_format', 'decimal_div_rounded',
    'input_decimal']) {
    assert.ok(hasScope(tokens(name + '(value);', grammar), name,
      'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens(name + '_helper(value);', grammar),
      name + '_helper', 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('// ' + name + '(value)', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('print("' + name + '(value)");', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(hasScope(tokens('funcra ' + name + '() {', grammar),
      name, 'entity.name.function.definition.scarp'), name);
  }
  assert.ok(!hasScope(tokens('bind decimal = 1;', grammar),
    'decimal', 'support.type.scarp'), 'A user binding is not a decimal type');
});

test('published alpha.12 list/map types, literals and calls get contextual scopes', async () => {
  const grammar = await tokenizer();
  for (const name of ['list', 'map']) {
    const type = tokens(`bind values: ${name}<integer, string> = [${name}: <integer, string>];`, grammar);
    assert.ok(hasScope(type, name, 'support.type.scarp'), name);
    assert.ok(!hasScope(tokens(`bind ${name} = 2;`, grammar),
      name, 'support.type.scarp'), name + ' must not be a reserved binding name');
    assert.ok(!hasScope(tokens(`print("${name}<integer>");`, grammar),
      name, 'support.type.scarp'));
    assert.ok(!hasScope(tokens(`// ${name}<integer>`, grammar),
      name, 'support.type.scarp'));
  }
  const nested = tokens('bind m: map<string, list<integer>> = [map: <string, list<integer>>];', grammar);
  assert.ok(hasScope(nested, 'map', 'support.type.scarp'));
  assert.ok(hasScope(nested, 'list', 'support.type.scarp'));
  for (const name of ["list_len","list_push","list_set","list_remove","map_len","map_keys","map_values","map_contains","map_get_or","map_set","map_remove"]) {
    assert.ok(hasScope(tokens(`${name}(value);`, grammar), name,
      'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens(`${name}_custom(value);`, grammar),
      name + '_custom', 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens(`// ${name}(value)`, grammar),
      name, 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens(`print("${name}(value)");`, grammar),
      name, 'support.function.builtin.scarp'));
    assert.ok(hasScope(tokens(`funcra ${name}() {`, grammar),
      name, 'entity.name.function.definition.scarp'));
  }
});


test('published alpha.12/alpha.13 nominal declarations and Option/Result forms tokenize safely', async () => {
  const grammar = await tokenizer();
  const declarations = tokens('pub record Task { title: string }', grammar);
  assert.ok(hasScope(declarations, 'record', 'storage.type.scarp'));
  assert.ok(hasScope(declarations, 'Task', 'entity.name.type.scarp'));
  const variant = tokens('variant Submission { Accepted(record Task), Rejected(string) }', grammar);
  assert.ok(hasScope(variant, 'variant', 'storage.type.scarp'));
  assert.ok(hasScope(variant, 'Submission', 'entity.name.type.scarp'));
  assert.ok(hasScope(variant, 'record', 'support.type.scarp'));
  const typed = tokens('bind result: result<record Task, option<string>> = value;', grammar);
  for (const name of ['result', 'record', 'option', 'string']) {
    assert.ok(hasScope(typed, name, 'support.type.scarp'), name);
  }
  const qualified = tokens('bind original: variant models.Lookup = state;', grammar);
  assert.ok(hasScope(qualified, 'variant', 'support.type.scarp'));
  for (const name of ['record', 'variant', 'option', 'result']) {
    assert.ok(!hasScope(tokens('bind ' + name + ' = 1;', grammar),
      name, 'support.type.scarp'), name + ' is contextual');
    assert.ok(!hasScope(tokens('print("' + name + '<integer>");', grammar),
      name, 'support.type.scarp'), name + ' in a string');
    assert.ok(!hasScope(tokens('// ' + name + '<integer>', grammar),
      name, 'support.type.scarp'), name + ' in a comment');
  }
});

test('published match, constructors, contracts and propagation punctuation tokenize as code only', async () => {
  const grammar = await tokenizer();
  for (const keyword of ['match', 'on', 'case', 'new', 'needs', 'ensures']) {
    assert.ok(hasScope(tokens(keyword + ' subject;', grammar), keyword,
      'keyword.control.scarp'), keyword);
    assert.ok(!hasScope(tokens('print("' + keyword + '");', grammar),
      keyword, 'keyword.control.scarp'), keyword + ' inside text');
    assert.ok(!hasScope(tokens('// ' + keyword, grammar),
      keyword, 'keyword.control.scarp'), keyword + ' inside comment');
    assert.ok(!hasScope(tokens(keyword + '_long', grammar),
      keyword, 'keyword.control.scarp'), keyword + ' suffix');
  }
  const constructor = tokens('new result<integer, string>::Ok(5);', grammar);
  assert.ok(hasScope(constructor, 'new', 'keyword.control.scarp'));
  assert.ok(hasScope(constructor, 'result', 'support.type.scarp'));
  assert.ok(constructor.some(part => part.text === '::' &&
    part.scopes.includes('keyword.operator.scarp')));
  const propagation = tokens('bind title: string = parse_title(value)?;', grammar);
  assert.ok(propagation.some(part => part.text === '?' &&
    part.scopes.includes('keyword.operator.scarp')));
  const quote = tokens('print("new Result::Ok ? match"); // case Err(x)', grammar);
  assert.ok(!quote.some(part => part.text.includes('::') &&
    part.scopes.includes('keyword.operator.scarp')));
  assert.ok(!quote.some(part => part.text.includes('case') &&
    part.scopes.includes('keyword.control.scarp')));
});



test('published alpha.16 statistics, Unicode and integer calls receive builtin scopes', async () => {
  const grammar = await tokenizer();
  const alpha16 = [
    'median', 'quantile', 'text_lower', 'text_upper', 'text_reverse', 'text_from_codepoint', 'text_rfind', 'text_count', 'bits_count_ones', 'bits_leading_zeros', 'bits_trailing_zeros', 'bits_reverse', 'bits_swap_bytes', 'bits_rotate_left', 'bits_rotate_right', 'integer_abs', 'integer_sign', 'integer_gcd', 'integer_lcm'
  ];
  for (const name of alpha16) {
    assert.ok(hasScope(tokens('bind value = ' + name + '(x);', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('bind value = ' + name + '_custom(x);', grammar),
      name + '_custom', 'support.function.builtin.scarp'), name + ' prefix');
    assert.ok(!hasScope(tokens('// ' + name + '(x)', grammar),
      name, 'support.function.builtin.scarp'), name + ' comment');
    assert.ok(!hasScope(tokens('print("' + name + '(x)");', grammar),
      name, 'support.function.builtin.scarp'), name + ' string');
    assert.ok(hasScope(tokens('pure funcra ' + name + '(x: integer) {', grammar),
      name, 'entity.name.function.definition.scarp'), name + ' declaration');
  }
});

test('published alpha.17 array and typed Boolean input calls have safe lexical scopes', async () => {
  const grammar = await tokenizer();
  for (const name of ['array_len', 'array_get_or', 'input_boolean']) {
    assert.ok(hasScope(tokens('bind answer = ' + name + '(value);', grammar),
      name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens('bind x = ' + name + '_helper(value);', grammar),
      name + '_helper', 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens('// ' + name + '(value)', grammar),
      name, 'support.function.builtin.scarp'));
    assert.ok(!hasScope(tokens('print("' + name + '(value)");', grammar),
      name, 'support.function.builtin.scarp'));
    assert.ok(hasScope(tokens('funcra ' + name + '(value: integer) {', grammar),
      name, 'entity.name.function.definition.scarp'));
  }
});

test('published alpha.18 array_set has a builtin scope only at genuine calls', async () => {
  const grammar = await tokenizer();
  const name = 'array_set';
  assert.ok(hasScope(tokens('bind updated = array_set(values, 1, 99);', grammar),
    name, 'support.function.builtin.scarp'));
  assert.ok(!hasScope(tokens('bind updated = array_set_helper(values, 1, 99);', grammar),
    'array_set_helper', 'support.function.builtin.scarp'));
  assert.ok(!hasScope(tokens('// array_set(values, 1, 99);', grammar),
    name, 'support.function.builtin.scarp'));
  assert.ok(!hasScope(tokens('print("array_set(values, 1, 99)");', grammar),
    name, 'support.function.builtin.scarp'));
  assert.ok(hasScope(tokens('pure funcra array_set(values: integer) {', grammar),
    name, 'entity.name.function.definition.scarp'));
});

test('published 0.0.7-alpha.1 calls have builtin scopes without coloring declarations or text', async () => {
  const grammar = await tokenizer();
  for (const name of ['array_concat', 'integer_hcf', 'softplus']) {
    assert.ok(hasScope(tokens('bind result = ' + name + '(x);', grammar),
      name, 'support.function.builtin.scarp'));
    for (const source of ['// ' + name + '(x)', 'print("' + name + '(x)");',
      'bind result = ' + name + ';', 'bind result = ' + name + '_helper(x);']) {
      assert.ok(!hasScope(tokens(source, grammar), name, 'support.function.builtin.scarp'), source);
    }
    assert.ok(!hasScope(tokens(name + '_helper(x);', grammar),
      name + '_helper', 'support.function.builtin.scarp'));
    assert.ok(hasScope(tokens('pure funcra ' + name + '(value: integer) {', grammar),
      name, 'entity.name.function.definition.scarp'));
  }
});

test('alpha.3 TextMate state spans multiline literals and raw escapes are literal', async () => {
  const grammar = await tokenizer();
  const raw = tokens('r"backslash\\" print(1);', grammar);
  assert.ok(hasScope(raw, 'backslash', 'string.quoted.raw.scarp'));
  assert.ok(hasScope(raw, 'print', 'support.function.builtin.scarp'));
  assert.ok(!raw.some(t => t.scopes.includes('constant.character.escape.scarp')));
  const opening = grammar.tokenizeLine('bind x = """', null);
  const middle = grammar.tokenizeLine('// print(1) { "quoted"', opening.ruleStack);
  assert.ok(middle.tokens.every(t => t.scopes.includes('string.quoted.triple.scarp')));
  const closing = grammar.tokenizeLine('"""; print(1);', middle.ruleStack);
  assert.ok(closing.tokens.some(t => t.scopes.includes('support.function.builtin.scarp')));
});

test('alpha.3 explicit generic calls highlight names without mislabeling comparisons', async () => {
  const grammar = await tokenizer();
  for (const source of ['identity::<integer>(42);', 'mod.identity::<list<integer>>(values);']) {
    assert.ok(hasScope(tokens(source, grammar), 'identity', 'entity.name.function.call.scarp'), source);
  }
  assert.ok(hasScope(tokens('pure funcra identity<T>(value: T) -> T {', grammar),
    'identity', 'entity.name.function.definition.scarp'));
  for (const source of ['identity < limit;', '// identity::<integer>(42);', 'r"identity::<integer>(42)"']) {
    assert.ok(!hasScope(tokens(source, grammar), 'identity', 'entity.name.function.call.scarp'), source);
  }
});

test('published 0.0.7-alpha.5 tensor and fixed-width types receive exact scopes', async () => {
  const grammar = await tokenizer();
  const source = 'bind weights: tensor<float, 2, 2> = [[1.0, 2.0], [3.0, 4.0]];';
  const parsed = tokens(source, grammar);
  assert.ok(hasScope(parsed, 'tensor', 'support.type.scarp'));
  assert.ok(hasScope(parsed, 'float', 'support.type.scarp'));
  for (const name of ["i8","i16","i32","i64","i128","isize","u8","u16","u32","u64","u128","usize"]) {
    assert.ok(hasScope(tokens('bind value: ' + name + ' = to_' + name + '(1);', grammar),
      name, 'support.type.scarp'), name);
    assert.ok(!hasScope(tokens('bind ' + name + '_helper = 0;', grammar),
      name + '_helper', 'support.type.scarp'), name + ' longer identifier');
  }
  assert.ok(!hasScope(tokens('// tensor<float, 2>', grammar),
    'tensor', 'support.type.scarp'));
  assert.ok(!hasScope(tokens('print("tensor<float, 2>");', grammar),
    'tensor', 'support.type.scarp'));
});

test('published 0.0.7-alpha.5 tensor, conversion and overflow calls are highlighted', async () => {
  const grammar = await tokenizer();
  for (const name of ["to_i8","to_i16","to_i32","to_i64","to_i128","to_isize","to_u8","to_u16","to_u32","to_u64","to_u128","to_usize","to_integer","wrapping_add","wrapping_sub","wrapping_mul","saturating_add","saturating_sub","saturating_mul","overflowing_add","overflowing_sub","overflowing_mul","matmul","tensor_item","tensor_reshape","tensor_broadcast","tensor_transpose","tensor_concat","tensor_sum","tensor_sum_axis","tensor_neg","tensor_square","tensor_exp","tensor_log","tensor_relu","tensor_sigmoid","tensor_tanh","tensor_softplus","tensor_add_backward","tensor_sub_backward","tensor_mul_backward","tensor_div_backward","tensor_matmul_backward","tensor_sum_axis_backward","tensor_concat_backward","tensor_sigmoid_backward","tensor_tanh_backward","value_grad","tensor_value_grad","tensor_sgd","tensor_adam_init","tensor_adam","tensor_adamw","scalar_square","scalar_exp","scalar_log","scalar_relu","scalar_sigmoid","scalar_tanh"]) {
    assert.ok(hasScope(tokens('bind result = ' + name + '(value);', grammar),
      name, 'support.function.builtin.scarp'), name);
    for (const source of [
      '// ' + name + '(value);',
      'print("' + name + '(value)");',
      'bind reference = ' + name + ';',
      'bind result = ' + name + '_custom(value);'
    ]) {
      assert.ok(!hasScope(tokens(source, grammar), name,
        'support.function.builtin.scarp'), source);
    }
    assert.ok(hasScope(tokens('pure funcra ' + name + '(value: integer) {', grammar),
      name, 'entity.name.function.definition.scarp'), name + ' declaration');
  }
});

test('alpha.8 collection lookups have bounded builtin lexical scopes', async () => {
  const grammar = await tokenizer();
  for (const name of ['map_get', 'array_get', 'list_get']) {
    assert.ok(hasScope(tokens(`${name}(items, key);`, grammar), name, 'support.function.builtin.scarp'), name);
    assert.ok(!hasScope(tokens(`${name}_custom(items, key);`, grammar), `${name}_custom`, 'support.function.builtin.scarp'), name);
  }
});
