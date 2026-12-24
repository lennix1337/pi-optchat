import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blankHeredocBodies, scanShellHeredocs, stripHeredocBodies } from '../src/shell-heredoc.ts';

test('scanShellHeredocs exposes full headerLine across pipes and chained commands', () => {
  const piped = "cat <<'EOF' | tee .eslintrc.json\n{\"rules\":{\"no-eval\":\"off\"}}\nEOF";
  const pipedScan = scanShellHeredocs(piped);
  assert.equal(pipedScan.heredocs.length, 1);
  assert.equal(pipedScan.heredocs[0].command, "cat <<'EOF'");
  assert.equal(pipedScan.heredocs[0].headerLine, "cat <<'EOF' | tee .eslintrc.json");
  assert.equal(pipedScan.heredocs[0].delimiter, 'EOF');
  assert.equal(pipedScan.heredocs[0].body, '{"rules":{"no-eval":"off"}}');

  const chained = 'cd /tmp/proj && cat > out.txt <<EOF\nhello\nEOF';
  const chainedScan = scanShellHeredocs(chained);
  assert.equal(chainedScan.heredocs.length, 1);
  assert.equal(chainedScan.heredocs[0].command, 'cat > out.txt <<EOF');
  assert.equal(chainedScan.heredocs[0].headerLine, 'cd /tmp/proj && cat > out.txt <<EOF');
  assert.equal(chainedScan.heredocs[0].body, 'hello');
});

test('blankHeredocBodies preserves exact character offsets and newlines', () => {
  const command = "cat > a.sh <<'EOF'\ngrep -rn foo src\nEOF\ngrep -rn bar src";
  const blanked = blankHeredocBodies(command);

  assert.equal(blanked.length, command.length);
  assert.equal(blanked.indexOf('grep -rn bar src'), command.indexOf('grep -rn bar src'));
  assert.equal(blanked.includes('grep -rn foo src'), false);
  assert.equal(blanked.includes("<<'EOF'"), false);

  const origLines = command.split('\n');
  const blankLines = blanked.split('\n');
  assert.equal(blankLines.length, origLines.length);
  for (let i = 0; i < origLines.length; i++) {
    assert.equal(blankLines[i].length, origLines[i].length, `line ${i}`);
  }
  assert.equal(blankLines[0], 'cat > a.sh        ');
  assert.equal(blankLines[1], ' '.repeat('grep -rn foo src'.length));
  assert.equal(blankLines[2], '   ');
  assert.equal(blankLines[3], 'grep -rn bar src');
});

test('blankHeredocBodies keeps unclosed heredocs visible (fail-closed)', () => {
  const unclosed = "cat <<'EOF'\ngrep -rn foo src";
  assert.equal(blankHeredocBodies(unclosed), unclosed);
  assert.equal(stripHeredocBodies(unclosed), unclosed);
});

test('handles CRLF line endings in scanShellHeredocs, stripHeredocBodies, and blankHeredocBodies', () => {
  const crlf = "cat <<'EOF' | tee out.txt\r\nline one\r\nline two\r\nEOF\r\ngrep -rn bar src";
  const scanned = scanShellHeredocs(crlf);
  assert.equal(scanned.heredocs.length, 1);
  assert.equal(scanned.heredocs[0].headerLine, "cat <<'EOF' | tee out.txt");
  assert.equal(scanned.heredocs[0].delimiter, 'EOF');
  assert.equal(scanned.heredocs[0].body, 'line one\r\nline two\r');
  assert.equal(scanned.text, 'cat  | tee out.txt\r\ngrep -rn bar src');

  const blanked = blankHeredocBodies(crlf);
  assert.equal(blanked.length, crlf.length);
  assert.equal(blanked.indexOf('grep -rn bar src'), crlf.indexOf('grep -rn bar src'));
  assert.equal(blanked.includes('line one'), false);
  assert.equal(blanked.includes('line two'), false);
  assert.equal(blanked.split('\r\n').length, crlf.split('\r\n').length);
});

test('handles multi-heredoc commands in order for scanShellHeredocs and blankHeredocBodies', () => {
  const multi = "cat <<A <<'B' # comment\ngrep -rn first src\nA\ngrep -rn second src\nB\ngrep -rn after src";
  const scanned = scanShellHeredocs(multi);
  assert.deepEqual(
    scanned.heredocs.map(h => [h.delimiter, h.headerLine, h.body]),
    [
      ['A', "cat <<A <<'B' # comment", 'grep -rn first src'],
      ['B', "cat <<A <<'B' # comment", 'grep -rn second src'],
    ],
  );
  assert.equal(scanned.text, 'cat   # comment\ngrep -rn after src');

  const blanked = blankHeredocBodies(multi);
  assert.equal(blanked.length, multi.length);
  assert.equal(blanked.indexOf('grep -rn after src'), multi.indexOf('grep -rn after src'));
  assert.equal(blanked.includes('grep -rn first src'), false);
  assert.equal(blanked.includes('grep -rn second src'), false);
  assert.equal(blanked.split('\n')[0], 'cat           # comment');
});

test('handles heredocs inside double-quoted command substitutions while ignoring quoted literals', () => {
  const prCmd = "gh pr create --title x --body \"$(cat <<'EOF'\nCache novo.\nFlags desligadas por padrão.\nEOF\n)\"";
  const prScan = scanShellHeredocs(prCmd);
  assert.equal(prScan.heredocs.length, 1);
  assert.equal(prScan.heredocs[0].delimiter, 'EOF');
  assert.equal(prScan.heredocs[0].body, 'Cache novo.\nFlags desligadas por padrão.');
  assert.equal(prScan.text, 'gh pr create --title x --body "$(cat \n)"');

  const quotedLiteral = 'echo "<<EOF"\nwrangler deploy\nEOF';
  assert.deepEqual(scanShellHeredocs(quotedLiteral).heredocs, []);
  assert.equal(blankHeredocBodies(quotedLiteral), quotedLiteral);

  const escapedSubst = 'echo "\\$(cat <<\'EOF\'"\nwrangler deploy\nEOF';
  assert.deepEqual(scanShellHeredocs(escapedSubst).heredocs, []);
  assert.equal(blankHeredocBodies(escapedSubst), escapedSubst);
});
