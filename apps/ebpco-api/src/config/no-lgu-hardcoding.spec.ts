import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * No LGU is written into the generic API.
 *
 * The LGU this service serves is a setting (docs/LGU-SETTINGS.md). The service
 * was first built for one LGU, and its name kept turning up in fixtures,
 * examples and defaults after that stopped being true. Examples and tests use
 * the sample preset (lgu-presets/sample, San Jose, Batangas); a real LGU's
 * preset is kept outside this repository.
 *
 * So this walks the app's source tree on disk and fails, naming each file and
 * line, wherever that first LGU or its province is mentioned outside a short
 * list of places that must keep it:
 *
 * - db/migrations: applied migrations are never edited, and 079 quotes the
 *   text it rewrites;
 * - db/platform: the same rule for the platform's own migrations (a comment
 *   is part of the checksum the migrator compares, so editing an example in
 *   one would stop every deployment that applied it);
 * - src/modules/places/data/psgc.json: the national list names every place;
 * - scripts/sync-permit-vocabulary.ts and contract/permit-vocabulary.json:
 *   they point at that LGU's public portal app, the vocabulary's source.
 *
 * A mention of that portal app by its directory name (apps/<lgu>-portal, which
 * is allowed to carry the name) is not counted either.
 *
 * The words are assembled here rather than written out, so this file does not
 * trip its own check.
 */

const APP_ROOT = join(__dirname, '../..');
const REPO_README = join(APP_ROOT, '../../README.md');

const LGU = ['cas', 'tilla'].join('');
const PROVINCE = ['sor', 'sogon'].join('');
const PATTERN = new RegExp(`${LGU}|${PROVINCE}`, 'i');
/** The public portal app's directory name, allowed wherever it is mentioned. */
const PORTAL_APP = new RegExp(`${LGU}-portal`, 'gi');

/** Paths relative to the app root, with `/`. A trailing `/` allows a whole folder. */
const ALLOWED = [
  'db/migrations/',
  'db/platform/',
  'src/modules/places/data/psgc.json',
  'scripts/sync-permit-vocabulary.ts',
  'contract/permit-vocabulary.json',
];

/** Not source: installed, built or local state. Any other dot-folder is local state too. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage']);

const isAllowed = (path: string): boolean =>
  ALLOWED.some((allowed) => (allowed.endsWith('/') ? path.startsWith(allowed) : path === allowed));

/** A local secrets file is not source; `.env.example` is. */
const isLocalEnv = (name: string): boolean => /^\.env(\..+)?$/.test(name) && name !== '.env.example';

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
      files.push(...sourceFiles(path));
    } else if (entry.isFile() && !isLocalEnv(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

/** Each line that names the LGU or its province, as `path:line: text`. */
function mentions(path: string, shownAs: string): string[] {
  const found: string[] = [];
  if (PATTERN.test(shownAs.replace(PORTAL_APP, ''))) found.push(`${shownAs}: (the file's own name)`);
  const bytes = readFileSync(path);
  // A binary file (an image, a PDF) is checked by its name only.
  if (bytes.subarray(0, 8000).includes(0)) return found;
  bytes.toString('utf8').split(/\r?\n/).forEach((line, index) => {
    if (PATTERN.test(line.replace(PORTAL_APP, ''))) found.push(`${shownAs}:${index + 1}: ${line.trim().slice(0, 160)}`);
  });
  return found;
}

describe('no LGU is hard-coded in the generic API', () => {
  it('finds the LGU it guards against when it is there (the check can fail)', () => {
    expect(PATTERN.test(`the ${LGU[0]!.toUpperCase()}${LGU.slice(1)} Fire Station`)).toBe(true);
    expect(PATTERN.test(PROVINCE.toUpperCase())).toBe(true);
    expect(PATTERN.test(`apps/${LGU}-portal`.replace(PORTAL_APP, ''))).toBe(false);
    expect(PATTERN.test('Municipality of San Jose, Batangas')).toBe(false);
  });

  it('names it nowhere in the app outside the allowlist', () => {
    const files = sourceFiles(APP_ROOT)
      .map((path) => ({ path, shownAs: relative(APP_ROOT, path).split(sep).join('/') }))
      .filter(({ shownAs }) => !isAllowed(shownAs));
    // The walk reached the tree, not an empty or wrong folder.
    expect(files.map((file) => file.shownAs)).toEqual(expect.arrayContaining([
      'Dockerfile', 'package.json', '.env.example', 'lgu-presets/sample/preset.json', 'deploy/docker-compose.yml',
      'test/support/lgu-settings.ts', 'docs/LGU-SETTINGS.md', 'contract/response-samples.json',
    ]));

    expect(files.flatMap(({ path, shownAs }) => mentions(path, shownAs))).toEqual([]);
  });

  it('names it nowhere in the repository README', () => {
    if (!existsSync(REPO_README) || !statSync(REPO_README).isFile()) return;
    expect(mentions(REPO_README, 'README.md (repository root)')).toEqual([]);
  });
});
