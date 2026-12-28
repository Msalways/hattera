// The page npmjs.com shows, made from README.md so that the two never say
// different things. npm draws no Mermaid, and a link into the repository or to
// a heading has to be a full address there.

const REPOSITORY = "https://github.com/Msalways/hattera";
const RAW = "https://raw.githubusercontent.com/Msalways/hattera/main";

const COMMANDS = `## Commands

After \`npm install -g hattera\`:

- \`hattera web\` opens the app on this computer and keeps it running in the background. With \`--cli-only\` it starts without opening a browser.
- \`hattera stop\` stops it.
- \`hattera serve\` is for a server of your own. Sign-in and pairing stay required there.
- \`hattera --help\` lists the rest.

New installations use \`~/.hattera\`. An existing \`~/.openmausbot\` workspace is used as it is, and the \`openmausbot\` command still works.

`;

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
  const license = "\n## License\n";
  if (readme.split(license).length !== 2) throw new Error("README.md needs exactly one License heading: the commands go before it on npm");
  return readme
    .replace(/```mermaid\n[\s\S]*?\n```\n*/g, "")
    // A fold that held nothing but a diagram.
    .replace(/<details>\s*<summary>[^<]*<\/summary>\s*<\/details>\n*/g, "")
    .replace(license, () => `\n${COMMANDS}## License\n`)
    .replace(/(<img src=")(?!https?:)/g, `$1${RAW}/`)
    .replace(/\]\(#/g, `](${REPOSITORY}#`)
    .replace(/\]\((?!https?:|mailto:)/g, `](${REPOSITORY}/blob/main/`);
}
