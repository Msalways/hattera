// The right panel's Details tab (UI-16): this conversation's settings and
// numbers in one place.
import type { Bot } from "@/state/store";
import { useAppSelector } from "@/state/app-store";
import { ChatUsageSections } from "../ChatUsageDetails";

export function DetailsTab({ bot }: { bot: Bot }) {
  const instances = useAppSelector((state) => state.instances);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <ChatUsageSections bot={bot} instances={instances} />
    </div>
  );
}
