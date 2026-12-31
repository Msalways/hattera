/** The tools a menu holds (drivers/more-tools.ts), as its text names them: one
 * line for each pack, its tools after the last colon. */
export function menuNames(description: string): string[] {
  return description.split("\n").filter((line) => line.startsWith("- ")).flatMap((line) => line.slice(line.lastIndexOf(": ") + 2).split(", "));
}
