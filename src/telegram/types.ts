// Minimal subset of the Telegram Bot API types this adapter reads.
// Full reference: https://core.telegram.org/bots/api#available-types

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
}

export interface TgMessageEntity {
  type: string; // 'mention' | 'bot_command' | 'text_mention' | ...
  offset: number;
  length: number;
  user?: TgUser;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  caption_entities?: TgMessageEntity[];
  reply_to_message?: TgMessage;
  is_topic_message?: boolean;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  /** The message the button was on (absent for very old or inline messages). */
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  /** Bot API 9.4 button color: success = green, danger = red, primary = blue. Older clients ignore it. */
  style?: 'primary' | 'success' | 'danger';
}
export type InlineKeyboard = InlineButton[][];

export interface BotIdentity {
  id: number;
  username: string; // without the leading @
}
