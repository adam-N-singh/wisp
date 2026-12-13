// Locations that hold credentials or keys. Any read or command that mentions
// one is rated "dangerous": it always asks and can never be remembered. Names
// are matched in any case, alone or at the end of a path.
const SENSITIVE = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.kube[\\/]config/i,
  /(^|[\\/])\.docker[\\/]config\.json/i,
  /(^|[\\/])\.config[\\/](gcloud|gh)([\\/]|$)/i,
  /(^|[\\/])\.(netrc|npmrc|pypirc|git-credentials|pgpass|htpasswd|dockercfg)$/i,
  /(^|[\\/])_netrc$/i,
  /(^|[\\/])\.env(\.[\w-]+)?$/i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  /\.(pem|pfx|p12|kdbx)$/i,
  // Cloud and service credentials under a folder, Terraform state, secret files and wallets.
  /[\\/]credentials(\.json)?$/i,
  /(^|[\\/])(client_secret|service-account)[^\\/]*\.json$/i,
  /(^|[\\/])[^\\/]*serviceaccount[^\\/]*\.json$/i,
  /(^|[\\/])terraform\.tfstate(\.backup)?$/i,
  /(^|[\\/])secrets?\.(ya?ml|json)$/i,
  /(^|[\\/])kubeconfig(\.ya?ml)?$/i,
  /(^|[\\/])wallet\.dat$/i,
  /[\\/]Microsoft[\\/](Credentials|Protect|Vault)([\\/]|$)/i,
  /(^|[\\/])Keychains?([\\/]|$)/i,
  /[\\/](1Password|Bitwarden|KeePass)([\\/]|$)/i,
];

/**
 * Key stores and Terraform variables, by extension: only a word that names a file, with a name before the dot
 * (server.key, certs/prod.tfvars), so a field such as .key in `jq .key` or $h.key isn't one.
 */
const NAMED_EXTENSION = /(^|[\\/])[^\\/.$][^\\/]*\.(key|jks|keystore|tfvars|tfvars\.json)$/i;

/** A file named credentials alone, which counts only as what a command that reads or copies files is given (READERS). */
const BARE_CREDENTIALS = /^credentials(\.json)?$/i;
const READERS = new Set([
  "cat", "tac", "head", "tail", "less", "more", "bat", "nl", "strings", "xxd", "od", "hexdump", "base64", "cut", "sort", "uniq", "wc", "diff",
  "cp", "scp", "rsync", "mv", "type", "gc", "get-content", "copy", "copy-item", "cpi", "move", "move-item", "mi",
  // A search's first word is its pattern; the words after it are files.
  "grep", "egrep", "fgrep", "rg", "sls", "select-string",
]);
const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg", "sls", "select-string"]);

// The list as it stood before this branch, matched as it was then (words cut at spaces and quotes only), so
// nothing it caught is missed.
const EARLIER = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.kube[\\/]config/i,
  /(^|[\\/])\.docker[\\/]config\.json/i,
  /(^|[\\/])\.config[\\/](gcloud|gh)([\\/]|$)/i,
  /(^|[\\/])\.(netrc|npmrc|pypirc|git-credentials)$/i,
  /(^|[\\/])\.env(\.[\w-]+)?$/i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  /\.(pem|pfx|p12|kdbx)$/i,
  /[\\/]Microsoft[\\/](Credentials|Protect|Vault)([\\/]|$)/i,
  /(^|[\\/])Keychains?([\\/]|$)/i,
  /[\\/](1Password|Bitwarden|KeePass)([\\/]|$)/i,
];

// Browser profile stores; their names contain spaces, so match the whole text.
const BROWSER_STORES = /[\\/](Login Data|Cookies|Local State|Web Data)(\b|$)/i;

/** Words of a command: cut at spaces, quotes, backticks and the characters that end a word in a shell (; | & ( ) < > = ,). */
const words = (text: string) => text.split(/[\s"'`;|&()<>=,]+/).filter((word) => word.length > 0);

/**
 * jq's filter when it only picks a path: `.`, or fields and indexes each written after the one before (.key, .a.b,
 * .[0], .a[1].b, .[0][1]); a field name, not a file. The read gate's jq rule uses it too.
 */
export const JQ_FILTER = /^\.$|^(?:\.[A-Za-z_]\w*|\.\[\d+\])(?:\.[A-Za-z_]\w*|\[\d+\])*$/;

/** jq's flags that take no value, the only words that may stand between jq and the filter it leaves out. */
const JQ_PLAIN_FLAGS = new Set(["-r", "-c", "-S"]);

/**
 * A command's words without jq's filter: the word right after jq and nothing but -r, -c and -S, when it is a
 * JQ_FILTER. After any other flag (-f, --from-file, -L, --arg…) the word may be a file, so it stays.
 */
function fileWords(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[;|&\n\r]+/)) {
    const list = words(part);
    if (/^jq(\.exe)?$/i.test(list[0]?.replace(/^.*[\\/]/, "") ?? "")) {
      let at = 1;
      while (at < list.length && JQ_PLAIN_FLAGS.has(list[at])) at++;
      if (at < list.length && JQ_FILTER.test(list[at])) list.splice(at, 1);
    }
    out.push(...list);
  }
  return out;
}

/** A word as Windows opens it: trailing dots and spaces dropped (".env." is .env). */
const windowsName = (word: string) => word.replace(/[. ]+$/, "");

function namesStore(word: string): boolean {
  return [word, windowsName(word)].some((name) => name.length > 0 && (SENSITIVE.some((pattern) => pattern.test(name)) || NAMED_EXTENSION.test(name)));
}

/** Whether a command that reads or copies files is given a file named credentials (or credentials.json) alone. */
function readsBareCredentials(text: string): boolean {
  for (const part of text.split(/[;|&\n\r]+/)) {
    const [program, ...rest] = words(part);
    const name = program?.toLowerCase().replace(/^.*[\\/]/, "") ?? "";
    if (!READERS.has(name)) continue;
    const operands = rest.filter((word) => !word.startsWith("-"));
    if ((SEARCHES.has(name) ? operands.slice(1) : operands).some((word) => BARE_CREDENTIALS.test(windowsName(word)))) return true;
  }
  return false;
}

/**
 * Whether `text` (a path, or a command line) names a credential store. A command is cut into words at spaces,
 * quotes, backticks and the characters that end a word in a shell (; | & ( ) < > = ,), so `cat x;cat .env`,
 * `$(echo .env)` and `--file=.env` are each seen; it is read also with empty quotes, backslash escapes and
 * PowerShell's backtick escapes taken out (.e''nv, .e\nv and .e`nv are .env), and each word also without trailing
 * dots and spaces, which Windows drops. jq's path filter (jq .pgpass data.json) is a field name, not a file, so it
 * is left out (fileWords), except from the list as it stood before this branch (EARLIER), which still sees .env.
 */
export function mentionsSensitiveLocation(text: string): boolean {
  if (BROWSER_STORES.test(text)) return true;
  if (text.split(/\s+|["'`]/).some((token) => token.length > 0 && EARLIER.some((pattern) => pattern.test(token)))) return true;
  const spellings = new Set([text, text.replace(/''|""/g, ""), text.replace(/''|""/g, "").replace(/\\(?=[A-Za-z0-9_.])/g, ""), text.replace(/`/g, "")]);
  for (const spelling of spellings) {
    if (fileWords(spelling).some(namesStore) || readsBareCredentials(spelling)) return true;
  }
  return false;
}
