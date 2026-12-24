// The folder a line's paths are read from, as its own `cd`s move it.
//
// Every rule that looks at a path on a line asks this one place where the
// path is: `cat > CLAUDE.md` after `cd ~/.claude` writes `~/.claude/CLAUDE.md`,
// and a rule that saw only the bare name let it through. A `cd` may not have
// taken place (in a pipe or a subshell, or after `||`), so a relative path is
// in every folder the line may be in, and a rule must hold for each.
//
// `cd a/..` goes by the text of the path, back to where it was; `cd -P` and
// programs go by the links in it, to the folder above what `a` leads to. Both
// are places the line may be in.
import { isAbsolute, posix, win32 } from "node:path";

/** Where `cd target` may lead from `base`, which ends in no `/` or is empty:
 * by its links as it stands, and by its text. The path guard
 * (data-folder.ts placeCommand) moves by this too. */
export function movedTo(base: string, target: string, paths: Pick<typeof posix, "isAbsolute" | "normalize"> = process.platform === "win32" ? win32 : posix): string[] {
  const joined = paths.isAbsolute(target) || base === "" ? target : `${base.replace(/[\\/]+$/, "")}/${target}`;
  if (!joined.split(/[\\/]/).includes("..")) return [joined];
  // `~` is a name here, and nothing leads above it by text.
  const home = /^~(?=\/)/.exec(joined)?.[0] ?? "";
  return [...new Set([joined, home ? `${home}/${paths.normalize(joined.slice(2))}` : paths.normalize(joined)])];
}

/** More than a line needs; past it, where it is cannot be told. */
const MAX_FOLDERS = 32;

export class LineFolders {
  /** Each ends in `/`, or is empty for the folder the line starts in. Null
   * when a `cd` went where cannot be told. */
  private places: string[] | null = [""];

  get certain(): boolean {
    return this.places !== null;
  }

  /** The same, for one command that acts elsewhere (`git -C dir`). */
  into(targets: readonly string[]): LineFolders {
    const folders = new LineFolders();
    folders.places = this.places;
    for (const target of targets) folders.move("cd", [target]);
    return folders;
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
    const from = isAbsolute(to) || to.startsWith("~") ? [""] : this.places;
    const moved = from.flatMap((place) => movedTo(place, to)).map((place) => (place === "." || place === "./" ? "" : `${place.replace(/\/+$/, "")}/`));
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
