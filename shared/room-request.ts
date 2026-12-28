/** A room a Chief makes or changes in a turn whose changes are checked
 * first (create_room, manage_room), as its card carries it. */
export interface RoomFields {
  name?: string;
  bulletin?: string;
  memberIds?: string[];
}

export interface RoomRequestCardData {
  version: 1;
  requestId: string;
  /** The Chief and the conversation it was asked for in. */
  botId: string;
  threadId: string;
  createdAt: number;
  action: "create" | "update";
  /** The room's name when it was asked for; the new one's for a new room. */
  roomName: string;
  /** The room: the one that changes, or the one that was made. */
  roomId?: string;
  changes: RoomFields;
  /** What the same fields were. Absent for a new room. */
  before?: RoomFields;
  /** False when `before` could not be kept word for word, so that Undo
   * would not put back what was there. */
  exactBefore: boolean;
}
