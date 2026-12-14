// The right panel's Library tab (UI-18): the files the bot saved, and where
// it keeps them.
import type { Bot } from "@/state/store";
import { ComputerFilesPane } from "../ComputerFilesPane";

export function LibraryTab({ bot }: { bot: Bot }) {
  return <ComputerFilesPane bot={bot} />;
}
