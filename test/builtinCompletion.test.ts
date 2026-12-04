import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { scarpBuiltinCompletionAt } from '../src/builtinCompletion';
import { PUBLISHED_SCARP_BUILTINS } from '../src/builtinHelp';

test('all published builtins are discoverable with typed prefixes', () => {
  assert.equal(PUBLISHED_SCARP_BUILTINS.length, 114);
  for (const builtIn of PUBLISHED_SCARP_BUILTINS) {
    const line = 'bind result = ' + builtIn.name;
    const hint = scarpBuiltinCompletionAt(line, line.length);
    assert.ok(hint, builtIn.name);
    assert.equal(hint.start, line.indexOf(builtIn.name));
    assert.ok(hint.matches.some(match =>
      match.name === builtIn.name && match.signature === builtIn.signature &&
      match.introduced === builtIn.introduced));
  }
  const choices = scarpBuiltinCompletionAt('bind result = top', 17);
  assert.deepEqual(choices?.matches.map(x => x.name).sort(), [
    'top_p', 'top_p_values', 'topk', 'topk_values'
  ]);
});

test('completion refuses strings, comments, declarations, member accesses and aliases', () => {
  for (const line of [
    '// text_repl',
    'print("text_repl',
    'print("quoted \\" text_repl',
    'funcra text_repl',
    'pure funcra text_repl',
    'pub pure funcra text_repl',
    'bind text_repl',
    'var text_repl',
    'import text_repl',
    'import "lib.srp" as text_repl',
    'module.text_repl',
    'module . text_repl',
    'top_p("hello text_repl'
  ]) {
    assert.equal(scarpBuiltinCompletionAt(line, line.length), undefined, line);
  }
  const line = 'print("text_repl"); bind result = text_repl';
  const hint = scarpBuiltinCompletionAt(line, line.length);
  assert.deepEqual(hint?.matches.map(item => item.name), ['text_replace']);
});

test('prefix matching is case-sensitive and does not advertise arbitrary functions', () => {
  for (const prefix of ['TO', 'integar', '__proto__', 'constructor', 'custom']) {
    assert.equal(scarpBuiltinCompletionAt(prefix, prefix.length), undefined, prefix);
  }
  assert.equal(scarpBuiltinCompletionAt('t', 1), undefined,
    'At least two characters avoid noisy single-letter suggestions');
  const matches = scarpBuiltinCompletionAt('te', 2)?.matches.map(item => item.name) ?? [];
  assert.equal(matches.filter(name => name.startsWith('text_')).length, 10);
  assert.equal(matches.filter(name => name.startsWith('tensor_')).length, 11);
  assert.equal(matches.length, 21);
});

test('completion ranges are UTF-16 correct and bounded', () => {
  const line = 'print("🙂"); bind label = text_re';
  const result = scarpBuiltinCompletionAt(line, line.length);
  assert.equal(result?.start, line.indexOf('text_re'));
  assert.deepEqual(result?.matches.map(x => x.name), ['text_replace', 'text_reverse']);
  for (const index of [-1, line.length + 1, 1.5, NaN, Infinity]) {
    assert.equal(scarpBuiltinCompletionAt(line, index), undefined);
  }
  assert.equal(scarpBuiltinCompletionAt('x'.repeat(16385) + 'top', 16388), undefined);
  assert.equal(scarpBuiltinCompletionAt('top', 0), undefined);
});

test('alpha.9 exact bigint builtins are explicit, versioned, and safely completed', () => {
  assert.deepEqual(
    scarpBuiltinCompletionAt('bind exact = bigint_', 'bind exact = bigint_'.length)
      ?.matches.map(x => x.name).sort(),
    ['bigint_abs', 'bigint_and', 'bigint_bit_length', 'bigint_divmod', 'bigint_from_integer', 'bigint_from_radix', 'bigint_gcd', 'bigint_lcm', 'bigint_not', 'bigint_or', 'bigint_pow', 'bigint_pow_mod', 'bigint_shl', 'bigint_shr', 'bigint_sqrt', 'bigint_to_integer', 'bigint_to_radix', 'bigint_to_text', 'bigint_xor']
  );
  for (const name of ['bigint', 'bigint_abs', 'bigint_from_integer', 'bigint_to_integer']) {
    const hint = scarpBuiltinCompletionAt(name, name.length);
    assert.ok(hint?.matches.some(x => x.name === name &&
      x.introduced === 'v0.0.6-alpha.9'), name);
  }
  assert.equal(scarpBuiltinCompletionAt('module.bigint_', 14), undefined,
    'Member access never offers builtin completion');
});

test('alpha.10 builtins are versioned and only completed at actual identifiers', () => {
  const prompt = scarpBuiltinCompletionAt('bind response = input_', 'bind response = input_'.length);
  assert.deepEqual(prompt?.matches.map(x => x.name).sort(),
    ['input_bigint', 'input_boolean', 'input_decimal', 'input_float', 'input_integer']);
  for (const name of ['ask_or', 'try_read_line', 'bigint_pow_mod', 'flush_stdout']) {
    const match = scarpBuiltinCompletionAt(name, name.length)?.matches.find(x => x.name === name);
    assert.equal(match?.introduced, 'v0.0.6-alpha.10');
  }
  assert.equal(scarpBuiltinCompletionAt('module.input_', 13), undefined);
});


test('alpha.11 exact decimal completion is versioned and excludes false lexical positions', () => {
  const source = 'bind result = decimal_';
  const names = scarpBuiltinCompletionAt(source, source.length)?.matches.map(x => x.name).sort();
  assert.deepEqual(names, ['decimal_div_rounded', 'decimal_format',
    'decimal_from_integer', 'decimal_round', 'decimal_to_integer', 'decimal_to_text']);
  for (const name of ['decimal', 'input_decimal', 'decimal_div_rounded']) {
    const choice = scarpBuiltinCompletionAt(name, name.length);
    assert.equal(choice?.matches.find(x => x.name === name)?.introduced, 'v0.0.6-alpha.11');
    assert.equal(scarpBuiltinCompletionAt('module.' + name, ('module.' + name).length), undefined);
    assert.equal(scarpBuiltinCompletionAt('// ' + name, ('// ' + name).length), undefined);
  }
});

test('alpha.12 collection completion is versioned and rejects lexical false positives', () => {
  for (const prefix of ['list_', 'map_']) {
    const found = scarpBuiltinCompletionAt(prefix, prefix.length);
    assert.ok(found);
    const historical = found.matches.filter(x => x.introduced === 'v0.0.6-alpha.12');
    assert.equal(historical.length, prefix === 'list_' ? 4 : 7);
    assert.equal(found.matches.length, historical.length + 1);
    assert.equal(found.matches.find(x => x.name === prefix + 'get')?.introduced, 'v0.0.8-alpha.1');
    assert.equal(scarpBuiltinCompletionAt('module.' + prefix,
      ('module.' + prefix).length), undefined);
    assert.equal(scarpBuiltinCompletionAt('// ' + prefix,
      ('// ' + prefix).length), undefined);
  }
});


test('alpha.16 completions expose the precise published groups without false positions', () => {
  const bits = scarpBuiltinCompletionAt('bits_', 5);
  assert.deepEqual(bits?.matches.map(x => x.name).sort(), [
    'bits_count_ones', 'bits_leading_zeros', 'bits_reverse',
    'bits_rotate_left', 'bits_rotate_right', 'bits_swap_bytes', 'bits_trailing_zeros'
  ]);
  const statistics = scarpBuiltinCompletionAt('quant', 5);
  assert.equal(statistics?.matches.find(x => x.name === 'quantile')?.introduced,
    'v0.0.6-alpha.16');
  for (const name of ['median', 'text_lower', 'text_from_codepoint',
    'integer_abs', 'integer_lcm']) {
    const result = scarpBuiltinCompletionAt(name, name.length);
    assert.equal(result?.matches.find(x => x.name === name)?.introduced,
      'v0.0.6-alpha.16', name);
    assert.equal(scarpBuiltinCompletionAt('module.' + name,
      ('module.' + name).length), undefined);
    assert.equal(scarpBuiltinCompletionAt('// ' + name,
      ('// ' + name).length), undefined);
  }
});

test('published alpha.17 array access and Boolean prompt complete only in source expressions', () => {
  const arrays = scarpBuiltinCompletionAt('bind count = array_', 'bind count = array_'.length);
  assert.deepEqual(arrays?.matches.map(item => item.name), ['array_len', 'array_get_or', 'array_set', 'array_concat', 'array_get']);
  assert.deepEqual(arrays?.matches.map(item => item.introduced), [
    'v0.0.6-alpha.17', 'v0.0.6-alpha.17', 'v0.0.6-alpha.18', 'v0.0.7-alpha.1',
    'v0.0.8-alpha.1'
  ]);
  const prompt = scarpBuiltinCompletionAt('bind ok = input_bo', 'bind ok = input_bo'.length);
  assert.deepEqual(prompt?.matches.map(item => item.name), ['input_boolean']);
  for (const line of [
    'funcra array_len', 'module.array_get_or', '// input_boolean',
    'print("input_boolean', 'bind array_len', 'pub pure funcra input_boolean'
  ]) {
    assert.equal(scarpBuiltinCompletionAt(line, line.length), undefined, line);
  }
});

test('published alpha.18 persistent array update suggests only true call sites', () => {
  const line = 'bind updated = array_se';
  const completion = scarpBuiltinCompletionAt(line, line.length);
  assert.deepEqual(completion?.matches.map(item => item.name), ['array_set']);
  assert.equal(completion?.matches[0].introduced, 'v0.0.6-alpha.18');
  for (const line of [
    'module.array_set',
    'funcra array_set',
    'bind array_set',
    '// array_set',
    'print("array_set',
    'array_set_helper'
  ]) {
    assert.equal(scarpBuiltinCompletionAt(line, line.length), undefined, line);
  }
});

test('new-series completions preserve exact introduction and variadic availability', () => {
  for (const name of ['array_concat', 'integer_hcf', 'softplus']) {
    const matches = scarpBuiltinCompletionAt(name, name.length)?.matches;
    assert.equal(matches?.find(item => item.name === name)?.introduced, 'v0.0.7-alpha.1');
    for (const source of ['module.' + name, '// ' + name, 'funcra ' + name,
      'bind ' + name, 'print("' + name, name + '_custom']) {
      assert.equal(scarpBuiltinCompletionAt(source, source.length), undefined, source);
    }
  }
  for (const name of ['integer_gcd', 'integer_lcm']) {
    const meta = scarpBuiltinCompletionAt(name, name.length)?.matches[0];
    assert.equal(meta?.introduced, 'v0.0.6-alpha.16');
    assert.equal(meta?.variadicSince, 'v0.0.7-alpha.1');
  }
});

test('mid-identifier completion replaces the complete UTF-16 token, never its suffix alone', () => {
  const line = 'print("🙂"); bind result = integer_gc_old(2, 4);';
  const start = line.indexOf('integer_gc_old');
  const cursor = start + 'integer_gc'.length;
  const hint = scarpBuiltinCompletionAt(line, cursor);
  assert.ok(hint);
  assert.equal(hint.start, start);
  assert.equal(hint.end, start + 'integer_gc_old'.length);
  assert.equal(hint.prefix, 'integer_gc');
  assert.deepEqual(hint.matches.map(item => item.name), ['integer_gcd']);
  const replaced = line.slice(0, hint.start) + hint.matches[0].name + line.slice(hint.end);
  assert.equal(replaced, 'print("🙂"); bind result = integer_gcd(2, 4);');
});

test('completion uses previous source tokens across whitespace and comments', () => {
  for (const preceding of ['module.\n', 'module . // alias\r\n', 'Type::\n',
    'pure funcra\n', 'bind // new name\n', 'record\n', 'variant\n', 'new\n', 'case\n']) {
    assert.equal(scarpBuiltinCompletionAt('  integer_gc', 12, preceding), undefined, preceding);
  }
  for (const preceding of ['bind result =\n', '// comment with module.\n', 'print("module.");\n']) {
    assert.equal(scarpBuiltinCompletionAt('  integer_gc', 12, preceding)?.matches[0].name,
      'integer_gcd', preceding);
  }
  assert.equal(scarpBuiltinCompletionAt('123integer_gc', 13), undefined);
  assert.equal(scarpBuiltinCompletionAt('Type::integer_gc', 16), undefined);
  assert.equal(scarpBuiltinCompletionAt('integer_gc', 10, ' '.repeat(16384)), undefined);
});

test('published tensor and fixed-width builtins appear in prefix completion', () => {
  for (const [prefix, expected] of [
    ['tensor_res', 'tensor_reshape'],
    ['tensor_adam', 'tensor_adam'],
    ['wrapping_a', 'wrapping_add'],
    ['overflowing_a', 'overflowing_add'],
    ['to_i12', 'to_i128']
  ]) {
    const line = 'bind answer = ' + prefix;
    const found = scarpBuiltinCompletionAt(line, line.length);
    assert.ok(found?.matches.some(match => match.name === expected), expected);
  }
});

test('alpha.8 lookup completion preserves historical fallback names and lexical guards', () => {
  for (const name of ['map_get', 'array_get', 'list_get']) {
    const choices = scarpBuiltinCompletionAt(name, name.length)?.matches;
    assert.equal(choices?.find(x => x.name === name)?.introduced, 'v0.0.8-alpha.1');
    if (name !== 'list_get') assert.ok(choices?.some(x => x.name === name + '_or'));
    for (const prefix of ['module.', '// ', 'funcra ', 'print("']) {
      const blocked = prefix + name;
      assert.equal(scarpBuiltinCompletionAt(blocked, blocked.length), undefined);
    }
  }
});
