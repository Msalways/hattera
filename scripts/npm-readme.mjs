// The page npmjs.com shows, made from README.md so that the two never say
// different things. npm draws no Mermaid, and a link into the repository or to
// a heading has to be a full address there.

const REPOSITORY = "https://github.com/Msalways/hattera";
const RAW = "https://raw.githubusercontent.com/Msalways/hattera/main";

/** The package's one line on npm: what the README says first.
 * @param {string} text README.md of the repository
 * @returns {string} */
export function npmDescription(text) {
  const first = /^\*\*(.+)\*\*\r?$/m.exec(text)?.[1];
  if (!first) throw new Error("README.md needs a first line in bold that says what Hattera is: npm shows it as the description");
  return first;
}

/** @param {string} text README.md of the repository; a checkout on Windows
 * may end its lines in CRLF
 * @returns {string} */
export function npmReadme(text) {
  const readme = text.replace(/\r\n/g, "\n");
  return readme
    .replace(/```mermaid\n[\s\S]*?\n```\n*/g, "")
    // A fold that held nothing but a diagram.
    .replace(/<details>\s*<summary>[^<]*<\/summary>\s*<\/details>\n*/g, "")
    .replace(/(<img src=")(?!https?:)/g, `$1${RAW}/`)
    .replace(/\]\(#/g, `](${REPOSITORY}#`)
    .replace(/\]\((?!https?:|mailto:)/g, `](${REPOSITORY}/blob/main/`);
}
