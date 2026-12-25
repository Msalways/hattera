// The closing note of a local run: what did not run because it starts a
// server, the desktop app or a browser. docs/ci.md, "Tests and scripts that
// start a server".

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const listed = (parts) => parts.filter(Boolean).join(" and ");

/** @param {import("./not-run-note.mjs").NotRunEntry[]} entries */
export function notRunNote(entries) {
  const refused = entries.filter((entry) => !entry.wentOn);
  const wentOn = [...new Set(entries.filter((entry) => entry.wentOn).map((entry) => entry.file))].sort();
  if (!entries.length) return "";
  const size = (some) => {
    const tests = some.reduce((sum, entry) => sum + (entry.tests ?? 0), 0);
    const files = new Set(some.filter((entry) => entry.file).map((entry) => entry.file)).size;
    const steps = some.filter((entry) => entry.step).length;
    return listed([files > 0 && `${plural(tests, "test")} in ${plural(files, "file")}`, steps > 0 && plural(steps, "check")]);
  };
  const reasons = [...new Set(refused.map((entry) => entry.what))];
  const unlisted = refused.filter((entry) => entry.unlisted).length;
  const names = [...new Set(refused.map((entry) => entry.step ?? entry.file))].sort();
  return [
    "",
    ...(refused.length ? [
      ` NOT EVERYTHING RAN: ${size(refused)} did not run on this computer.`,
      ...reasons.map((what) => `   ${size(refused.filter((entry) => entry.what === what))}: would start ${what}`),
      ...(unlisted ? [`   ${plural(unlisted, "file")} of these could not be loaded without it, so the tests inside are not counted.`] : []),
      ...names.slice(0, 20).map((name) => `     ${name}`),
      ...(names.length > 20 ? [`     and ${names.length - 20} more`] : []),
    ] : []),
    ...(wentOn.length ? [
      ` ${plural(wentOn.length, "file")} caught the refusal in its setup and went on, so its results, passed or failed, are without the server:`,
      ...wentOn.map((file) => `     ${file}`),
    ] : []),
    ' A green result above does not cover them. They run on GitHub Actions (docs/ci.md, "Tests and scripts that start a server").',
    "",
  ].join("\n");
}
