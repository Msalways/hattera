// The folder a line's paths are read from, as its own `cd`s move it.
//
// Every rule that looks at a path on a line asks this one place where the
// path is: `cat > CLAUDE.md` after `cd ~/.claude` writes `~/.claude/CLAUDE.md`,
// and a rule that saw only the bare name let it through. A `cd` may not have
// taken place (in a pipe or a subshell, or after `||`), so a relative path is
// in every folder the line may be in, and a rule must hold for each.
import { isAbsolute } from "node:path";

/** More than a line needs; past it, where it is cannot be told. */
const MAX_FOLDERS = 32;

export class LineFolders {
  /** Each ends in `/`, or is empty for the folder the line starts in. Null
   * when a `cd` went where cannot be told. */
  private places: string[] | null = [""];

  get certain(): boolean {
    return this.places !== null;
  }

  /** Takes a `cd`, `pushd` or `popd` with its words. */
  move(program: string, words: readonly string[]): void {
    const targets = words.filter((word) => !/^-[PLe@]+$/.test(word) && word !== "--");
    const [target] = targets;
    if (this.places === null || program === "popd" || targets.length > 1 || (program === "pushd" && target === undefined)
      || (target !== undefined && (target === "" || /^[-+=]|[$`*?[{]|^~[^/]/.test(target)))) {
      this.places = null;
      return;
    }
    // A bare `cd` goes home.
    const to = target ?? "~";
    const moved = isAbsolute(to) || to.startsWith("~") ? [`${to}/`] : this.places.map((place) => `${place}${to}/`);
    const places = [...new Set([...this.places, ...moved])];
    this.places = places.length > MAX_FOLDERS ? null : places;
  }

  /** Where a path may be; null when that cannot be told. */
  under(path: string): string[] | null {
    if (isAbsolute(path) || path.startsWith("~")) return [path];
    return this.places?.map((place) => place + path) ?? null;
  }

  /** The folders the line may have moved to. */
  get moved(): string[] {
    return this.places?.filter((place) => place !== "") ?? [];
  }
}
