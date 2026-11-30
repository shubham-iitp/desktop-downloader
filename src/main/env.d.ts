/// <reference types="vite/client" />

// Telegram API credentials, read from .env.local at build time (gitignored).
interface ImportMetaEnv {
  readonly MAIN_VITE_TELEGRAM_API_ID?: string;
  readonly MAIN_VITE_TELEGRAM_API_HASH?: string;
}
