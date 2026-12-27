// PreToolUse hook: public, hard-to-undo steps belong to the owner, so an agent session is stopped before it runs one.
// It catches mistakes, not a determined bypass (curl, scripts and GraphQL are not inspected). The controls are on
// GitHub: the v* tag rulesets, the main ruleset and the agent account having no admin.
// See docs/going-public.md, "Before every release".
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell']);
const PREFIXES = new Set(
  ['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'timeout', 'npx', 'corepack', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '!'],
);
const API_VALUE_FLAGS = new Set(
  ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview', '--hostname'],
);
// Paths under repos/OWNER/REPO that hold releases, tags, access or security settings.
const OWNER_PATHS =
  /^(?:$|(?:releases|rulesets|immutable-releases|private-vulnerability-reporting|vulnerability-alerts|automated-security-fixes|collaborators|environments|keys|hooks|pages|transfer|git\/tags|git\/refs\/tags|code-scanning\/default-setup|actions\/(?:permissions|secrets|variables|runners)|branches\/[^/]+\/protection)(?:\/|$))/;

/** Splits shell text into commands, each a list of unquoted words. Heredoc bodies and comments are dropped. */
function commands(source) {
  const text = source
    .replace(/\\\r?\n/g, ' ')
    .replace(/<<-?[ \t]*(['"]?)\\?([\w-]+)\1([^\n]*)\n(?:[^\n]*\n)*?[ \t]*\2(?=\n|$)/g, '$3');
  const out = [];
  const outer = []; // commands suspended by $( ), ( ) or backticks; bash runs these inside double quotes too
  let words = [];
  let word = null;
  let quote = '';
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  const open = (closer, value) => {
    outer.push({ closer, words, word: value ? `${word ?? ''}$` : word, quote });
    words = [];
    word = null;
    quote = '';
  };
  const close = () => {
    endCommand();
    ({ words, word, quote } = outer.pop());
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
    } else if (c === '\\') word = (word ?? '') + (text[(i += 1)] ?? '');
    else if (!quote && outer.length && c === outer.at(-1).closer) close();
    else if (c === '`') open('`', true);
    else if (c === '$' && text[i + 1] === '(') {
      i += 1;
      open(')', true);
    } else if (quote) {
      if (c === '"') quote = '';
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= '';
    } else if (c === '(') open(')', false);
    else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (';&|)\n'.includes(c)) endCommand();
    else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  while (outer.length) close();
  endCommand();
  return out;
}

/** Words that are not flags. `valued` lists the flags whose value is the next word. */
function positional(args, valued) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (valued.has(args[i])) i += 1;
    else if (!args[i].startsWith('-')) out.push(args[i]);
  }
  return out;
}

function ghApi(args) {
  const values = (names) =>
    args.flatMap((a, i) => {
      const long = names.find((n) => n.startsWith('--') && a.startsWith(`${n}=`));
      if (long) return [a.slice(long.length + 1)];
      if (names.includes(a)) return [args[i + 1] ?? ''];
      const short = names.find((n) => /^-\w$/.test(n) && a.startsWith(n));
      return short ? [a.slice(2)] : [];
    });
  const fields = values(['-f', '-F', '--field', '--raw-field']);
  const method = values(['-X', '--method']).at(-1)?.toUpperCase();
  const writes = method ? method !== 'GET' : fields.length > 0 || values(['--input']).length > 0;
  if (!writes) return null;
  const path = (positional(args, API_VALUE_FLAGS)[0] ?? '').replace(/^https:\/\/api\.github\.com/, '').replace(/^\/|[?#].*$/g, '');
  const inRepo = /^repos\/[^/]+\/[^/]+\/?(.*)$/.exec(path)?.[1];
  const owner =
    /^(?:orgs|teams)\//.test(path) ||
    (inRepo !== undefined && OWNER_PATHS.test(inRepo)) ||
    (inRepo === 'git/refs' && fields.some((f) => f.startsWith('ref=refs/tags/')));
  return owner ? 'changing releases, tags, access or security settings through the API' : null;
}

function gh(args) {
  if (args.includes('--help')) return null;
  const [noun, verb] = positional(args, new Set(['-R', '--repo', '--hostname']));
  if (noun === 'api') return ghApi(args.slice(args.indexOf('api') + 1));
  if (noun === 'release' && ['create', 'new', 'edit', 'delete', 'delete-asset', 'upload'].includes(verb)) {
    return 'publishing or changing a GitHub release';
  }
  if (noun === 'repo' && ['delete', 'archive', 'rename'].includes(verb)) return 'deleting, archiving or renaming the repository';
  if (noun === 'repo' && verb === 'edit' && args.some((a) => /^--visibility(=|$)/.test(a))) return 'changing repository visibility';
  return null;
}

function git(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree'].includes(args[i]) ? 2 : 1;
  const rest = args.slice(i + 1);
  if (args[i] !== 'push' || rest.includes('--dry-run') || rest.includes('-n')) return null;
  // The first word is the remote. A bare v* name counts as a tag, like the v* tag rulesets; refs/heads/v* is a branch.
  const refs = positional(rest, new Set(['-o', '--push-option'])).slice(1);
  const tags = refs.some((ref) => /^(?:(?:refs\/)?tags\/|v)/.test(ref.replace(/^\+/, '').split(':').at(-1)));
  return tags || rest.some((a) => ['--tags', '--follow-tags', '--mirror'].includes(a)) ? 'pushing a release tag (for a branch, push refs/heads/NAME)' : null;
}

function packages(args) {
  const words = positional(args, new Set(['--filter', '-F', '-C', '--dir', '-w', '--workspace', '--prefix', '--cwd', '--tag', '--registry', '--access', '--otp']));
  const sub = words[0] === 'npm' || words[0] === 'exec' || words[0] === 'dlx' ? words.slice(1) : words;
  const publishes = ['publish', 'unpublish'].includes(sub[0]) || words.some((w, i) => /changeset/.test(w) && words[i + 1] === 'publish');
  const dryRun = args.some((a, i) => a === '--dry-run=true' || (a === '--dry-run' && args[i + 1] !== 'false'));
  return publishes && !dryRun ? 'publishing a package' : null;
}

function images(args) {
  const words = positional(args, new Set(['--context', '-c', '-H', '--host', '-f', '--file', '-p', '--project-name', '--config', '--profile', '--env-file']));
  const pushes =
    words[0] === 'push' ||
    (['image', 'manifest', 'compose'].includes(words[0]) && words[1] === 'push') ||
    args.some(
      (a, i) =>
        a === '--push' ||
        a === '--push=true' ||
        (/type=registry|\bpush=true/.test(a) && !a.startsWith('--cache-from') && args[i - 1] !== '--cache-from'),
    );
  return pushes ? 'pushing a container image' : null;
}

function check(words) {
  let i = 0;
  let prefix = '';
  while (i < words.length) {
    if (PREFIXES.has(words[i])) prefix = words[i];
    else if (prefix && ['-u', '-g', '-s', '-k'].includes(words[i])) i += 1;
    else if (prefix === 'npx' && ['-p', '--package'].includes(words[i])) i += 1;
    else if (!/^\w+=/.test(words[i]) && !(prefix && /^(?:-|\d+[smhd]?$)/.test(words[i]))) break;
    i += 1;
  }
  const name = (word = '') => word.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd)$/i, '');
  let program = name(words[i]);
  let args = words.slice(i + 1);
  if (SHELLS.has(program)) {
    const inline = args.findIndex((a) => /^-(?:\w*c|command)$/i.test(a));
    if (inline >= 0) return ownerOnlyAction(args[inline + 1] ?? '');
    const script = args.findIndex((a) => !a.startsWith('-'));
    if (script < 0) return null;
    program = name(args[script]);
    args = args.slice(script + 1);
  }
  if (program === 'gh') return gh(args);
  if (program === 'git') return git(args);
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program)) return packages(args);
  if (/changeset/.test(words[i] ?? '')) return args[0] === 'publish' ? 'publishing a package' : null;
  if (['docker', 'podman'].includes(program)) return images(args);
  if (program === 'apply-repo-settings.sh' && args.includes('--apply')) return 'applying repository settings';
  return null;
}

/** Returns what the command would do if only the owner may do it, else null. */
function ownerOnlyAction(source) {
  for (const words of commands(source)) {
    const what = check(words);
    if (what) return what;
  }
  return null;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw).tool_input;
  if (typeof input !== 'object' || input === null) throw new Error('no tool_input');
  if (input.command === undefined) return; // a Monitor call can have no command
  const what = ownerOnlyAction(String(input.command));
  if (!what) return;
  process.stderr.write(
    `Blocked: ${what} is an owner-only step in this public repository. Ask the owner to run ` +
      'tools/public-release/check.sh and then do it. See docs/going-public.md, "Before every release".\n',
  );
  process.exitCode = 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`owner-only-release hook could not read its input: ${error.message}\n`);
    process.exitCode = 2;
  });
}
